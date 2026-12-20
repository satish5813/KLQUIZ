const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { all, get, run, tx } = require('../db');
const {
  fail, encrypt, decrypt, generatePasskey, cookieOpts, sign, requireAdmin, v,
} = require('../security');
const gemini = require('../gemini');
const content = require('../content');
const {
  sectionsWithPaper, finalize, finalizeExpired, rankings, bankStatus, pickQuestions,
} = require('../exam');
const { DEFAULT_INSTRUCTIONS, bankCode } = require('../seed');
const proctor = require('../proctor');
const fx = require('../fx');
const sched = require('../schedule');
const crm = require('../crm');
const mailer = require('../mailer');
const { readStudentSheet } = require('../sheet');
const { testWindowState } = require('../exam');

const router = express.Router();
const SESSION_HOURS = 8;

// ---------------- auth ----------------
const loginLimiter = rateLimit({
  windowMs: 15 * 60000, limit: 10, skipSuccessfulRequests: true,
  standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'Too many failed logins. Try again in 15 minutes.' },
});

// Constant-time-ish: always run bcrypt so response time doesn't reveal valid usernames.
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 12);

router.post('/login', loginLimiter, async (req, res) => {
  const username = v.str(req.body.username, 'Username', { max: 64 });
  const password = v.str(req.body.password, 'Password', { max: 200 });
  const admin = get('SELECT * FROM admins WHERE username = ?', username);
  const ok = await bcrypt.compare(password, admin ? admin.password_hash : DUMMY_HASH);
  if (!admin || !ok) fail(401, 'Invalid username or password');
  const token = sign({ sub: admin.id, tv: admin.token_version, role: 'admin' }, SESSION_HOURS * 3600);
  res.cookie('kl_admin', token, cookieOpts(SESSION_HOURS * 3600 * 1000));
  res.json({ ok: true, username: admin.username });
});

router.post('/logout', (req, res) => {
  res.clearCookie('kl_admin', { path: '/' });
  res.clearCookie('kl_off', { path: '/' });
  res.json({ ok: true });
});

router.use(requireAdmin);

router.get('/me', (req, res) => res.json({ username: req.admin.username, role: req.admin.role, full_name: req.admin.full_name }));

// Proctor (invigilator) accounts may only watch candidates: the Live Watch page, the proctoring report and its
// photos. Everything else (results, pass keys, settings, student lists, exports, changes) is refused.
const PROCTOR_ROUTES = [
  ['GET', /^\/watch\/exams$/], ['GET', /^\/tests\/\d+\/watch$/], ['GET', /^\/attempts\/\d+\/live\.jpg$/],
  ['GET', /^\/attempts\/\d+\/proctor$/], ['GET', /^\/proctor\/file\/\d+$/], ['GET', /^\/students\/\d+\/photo$/],
  ['POST', /^\/attempts\/\d+\/(reset|submit)$/], ['POST', /^\/password$/],
];
// Invigilators work only on the Edmission CRM exams (spot candidates write the campus exam with everyone else).
const INVIGILATED = "(t.registration_mode = 'crm')";
const invigilated = (testId) => !!(testId && get(`SELECT 1 FROM tests t WHERE t.id = ? AND ${INVIGILATED}`, testId));
function testOfPath(p) {
  let m;
  if ((m = p.match(/^\/tests\/(\d+)\//))) return Number(m[1]);
  if ((m = p.match(/^\/attempts\/(\d+)\//))) return (get('SELECT test_id FROM attempts WHERE id = ?', Number(m[1])) || {}).test_id;
  if ((m = p.match(/^\/proctor\/file\/(\d+)$/))) return (get('SELECT a.test_id FROM proctor_events e JOIN attempts a ON a.id = e.attempt_id WHERE e.id = ?', Number(m[1])) || {}).test_id;
  if ((m = p.match(/^\/students\/(\d+)\//))) return (get('SELECT test_id FROM students WHERE id = ?', Number(m[1])) || {}).test_id;
  return undefined;
}
router.use((req, res, next) => {
  if (req.admin.role !== 'proctor') return next();
  if (!PROCTOR_ROUTES.some(([m, re]) => m === req.method && re.test(req.path))) fail(403, 'Invigilator accounts can only watch candidates.');
  const tid = testOfPath(req.path);
  if (tid !== undefined && !invigilated(tid)) fail(403, 'Invigilators can watch only the Edmission online exams.');
  next();
});
const logAction = (req, action, a, detail = '') => {
  const s = get('SELECT full_name FROM students WHERE id = ?', a.student_id) || {};
  run('INSERT INTO admin_actions (at, admin, action, test_id, student_id, student_name, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
    new Date().toISOString(), req.admin.username, action, a.test_id, a.student_id, s.full_name || '', String(detail || '').slice(0, 300));
};
// A change to the exam itself (not to one candidate), kept in the same audit log.
const logTestAction = (req, action, testId, detail = '') => run(
  'INSERT INTO admin_actions (at, admin, action, test_id, student_id, student_name, detail) VALUES (?, ?, ?, ?, NULL, ?, ?)',
  new Date().toISOString(), req.admin.username, action, testId, '', String(detail || '').slice(0, 300));

router.post('/password', async (req, res) => {
  const current = v.str(req.body.current, 'Current password', { max: 200 });
  const next = v.str(req.body.next, 'New password', { min: 10, max: 200 });
  const admin = get('SELECT * FROM admins WHERE id = ?', req.admin.id);
  if (!(await bcrypt.compare(current, admin.password_hash))) fail(400, 'Current password is incorrect');
  // Bumping token_version signs out every other admin session.
  run('UPDATE admins SET password_hash = ?, token_version = token_version + 1 WHERE id = ?', await bcrypt.hash(next, 12), admin.id);
  const token = sign({ sub: admin.id, tv: admin.token_version + 1, role: 'admin' }, SESSION_HOURS * 3600);
  res.cookie('kl_admin', token, cookieOpts(SESSION_HOURS * 3600 * 1000));
  res.json({ ok: true });
});

// ---------------- offline (printed) question papers ----------------
// Full admins only: invigilator accounts are refused by the PROCTOR_ROUTES gate above.
const offline = require('../offline');
const offGen = require('../offline-gen');
const OFF = '/offline/series/:id';

// Offline papers open only with a one-time code mailed to the Controller of Examinations. The address is fixed here
// on purpose: it is not a setting, so no admin can point the code at another mailbox. A verified code opens the
// offline pages for OFF_HOURS for that admin's current login only.
const OFFLINE_OTP_TO = 'coe@kluniversity.in, ascssastry@kluniversity.in';
const OFF_HOURS = 4;
const offCodes = new Map(); // admin id -> { hash, exp, tries }
const offHash = (c) => require('crypto').createHash('sha256').update(String(c)).digest('hex');
const offOtpLimiter = rateLimit({ windowMs: 15 * 60000, limit: 5, message: { error: 'Too many code requests. Try again in 15 minutes.' } });
const offVerifyLimiter = rateLimit({ windowMs: 15 * 60000, limit: 10, message: { error: 'Too many wrong codes. Try again in 15 minutes.' } });
const { verify: verifyToken } = require('../security');
const offlineOpen = (req) => {
  const p = verifyToken(req.cookies?.kl_off);
  return !!(p && p.role === 'offline' && p.sub === req.admin.id && p.tv === req.admin.token_version);
};
router.get('/offline-access', (req, res) => res.json({ open: offlineOpen(req), sent_to: OFFLINE_OTP_TO }));
router.post('/offline-access/send', offOtpLimiter, async (req, res) => {
  if (!mailer.channels().email) fail(503, 'Email is not set up on the server, so the access code cannot be sent.');
  const code = String(require('crypto').randomInt(100000, 1000000));
  offCodes.set(req.admin.id, { hash: offHash(code), exp: Date.now() + 10 * 60000, tries: 0 });
  const when = new Date(Date.now() + 330 * 60e3).toISOString().replace('T', ' ').slice(0, 16);
  try {
    await mailer.sendEmail(OFFLINE_OTP_TO, `KL Offline Question Papers: access code ${code}`,
      `Access code for the Offline Question Papers: ${code}

Requested by admin "${req.admin.full_name || req.admin.username}" on ${when} IST.
The code is valid for 10 minutes and opens the offline papers for ${OFF_HOURS} hours on that login only.

If you did not expect this, do not share the code.`);
  } catch (e) {
    offCodes.delete(req.admin.id);
    fail(502, `The access code could not be emailed: ${e.message}`);
  }
  logTestAction(req, 'offline_otp_sent', null, `Access code mailed to ${OFFLINE_OTP_TO}`);
  res.json({ sent_to: OFFLINE_OTP_TO });
});
router.post('/offline-access/verify', offVerifyLimiter, (req, res) => {
  const c = offCodes.get(req.admin.id);
  if (!c || c.exp < Date.now()) { offCodes.delete(req.admin.id); fail(400, 'The code has expired. Send a new code.'); }
  if (c.hash !== offHash(String((req.body && req.body.code) || '').trim())) {
    if (++c.tries >= 5) offCodes.delete(req.admin.id);
    fail(400, 'Wrong code');
  }
  offCodes.delete(req.admin.id);
  res.cookie('kl_off', sign({ sub: req.admin.id, tv: req.admin.token_version, role: 'offline' }, OFF_HOURS * 3600), cookieOpts(OFF_HOURS * 3600 * 1000));
  logTestAction(req, 'offline_access', null, `Offline papers opened with the code mailed to ${OFFLINE_OTP_TO}`);
  res.json({ ok: true });
});
router.use('/offline', (req, res, next) => {
  if (!offlineOpen(req)) return res.status(423).json({ error: `Offline question papers need the access code sent to ${OFFLINE_OTP_TO}.`, locked: true });
  next();
});
const offDetail = (req, s, extra = '') => `${s.title}${extra ? ` · ${extra}` : ''}`;
router.get('/offline/sources', (req, res) => res.json(offline.sourceTests()));
router.get('/offline/series', (req, res) => res.json(offline.listSeries()));
router.post('/offline/series', (req, res) => {
  const id = offline.createSeries(req.body || {}, req.admin.username);
  logTestAction(req, 'offline_create', null, offDetail(req, offline.loadSeries(id)));
  res.json({ id });
});
router.get(OFF, (req, res) => res.json(offline.summary(offline.loadSeries(req.params.id))));
router.put(OFF, (req, res) => { offline.updateSeries(req.params.id, req.body || {}); res.json({ ok: true }); });
router.delete(OFF, (req, res) => {
  const s = offline.deleteSeries(req.params.id);
  logTestAction(req, 'offline_delete', null, offDetail(req, s));
  res.json({ ok: true });
});
router.post(`${OFF}/build-all`, (req, res) => {
  const r = offline.buildAll(req.params.id, req.admin.username);
  if (r.built.length) logTestAction(req, 'offline_build', null, offDetail(req, offline.loadSeries(req.params.id), `Phases ${r.built.join(', ')} (${r.sets} sets each), built together`));
  res.json(r);
});
router.post(`${OFF}/phases/:ph/build`, (req, res) => {
  const r = offline.buildPhase(req.params.id, req.params.ph, req.admin.username);
  logTestAction(req, 'offline_build', null, offDetail(req, offline.loadSeries(req.params.id), `Phase ${r.phase} (${r.sets} sets)`));
  res.json(r);
});
router.post(`${OFF}/phases/:ph/final`, (req, res) => {
  const s = offline.setFinal(req.params.id, req.params.ph, !!req.body.final, req.admin.username);
  logTestAction(req, 'offline_final', null, offDetail(req, s, `Phase ${req.params.ph}`));
  res.json({ ok: true });
});
router.get(`${OFF}/phases/:ph`, (req, res) => res.json(offline.phaseDoc(req.params.id, req.params.ph)));
router.get(`${OFF}/phases/:ph/images`, (req, res) => res.json(offline.missingImages(req.params.id, req.params.ph)));
router.post(`${OFF}/phases/:ph/images`, (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 200) : fail(400, 'items must be an array');
  res.json({ saved: offline.saveImages(req.params.id, req.params.ph, items) });
});
router.get(`${OFF}/phases/:ph/download`, (req, res) => {
  const kind = ['paper', 'key', 'all'].includes(req.query.kind) ? req.query.kind : fail(400, 'Choose what to download');
  const f = offline.phaseFiles(req.params.id, req.params.ph, kind, String(req.query.set || ''));
  logTestAction(req, 'offline_download', null, offDetail(req, offline.loadSeries(req.params.id), `Phase ${req.params.ph} ${kind}${req.query.set ? ` set ${req.query.set}` : ''}`));
  res.set('Cache-Control', 'no-store');
  res.attachment(f.name).type(f.type).send(f.data);
});
router.get(`${OFF}/verify`, (req, res) => res.json(offline.verify(req.params.id)));
// AI-written MCQs for a subject of this offline exam, from the syllabus of the online exam it is based on. Every
// question passes the format checks and an independent answer check; it then waits in the Question Bank for review.
const offGenLimiter = rateLimit({ windowMs: 60000, limit: 6, message: { error: 'Too many generation requests, wait a minute.' } });
// Runs in the background on the server (a long run is no longer cut off by Cloudflare's 100-second limit); the page
// asks for progress. One run can cover one subject or every subject and level a phase is short of.
router.post(`${OFF}/generate`, offGenLimiter, (req, res) => {
  const s = offline.loadSeries(req.params.id);
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [{ section: b.section, difficulty: b.difficulty, count: b.count }];
  const mode = b.mode === 'bulk' ? 'bulk' : 'fast';
  const id = offGen.start(s, items, req.admin.username, insertQuestion, mode);
  const total = items.reduce((n, x) => n + (Number(x.count) || 0), 0);
  logTestAction(req, 'offline_generate', null, offDetail(req, s, `${mode === 'bulk' ? 'low-cost bulk ' : ''}run ${id} started: ${items.length === 1 ? `${items[0].section} ${items[0].difficulty}, ` : `${items.length} subject/level parts, `}${total} questions asked`));
  res.json(offGen.job(s, id));
});
router.get(`${OFF}/generate/plan`, (req, res) => res.json(offGen.plan(offline.loadSeries(req.params.id), req.query.phases, offline.mixCounts)));
router.post(`${OFF}/generate/estimate`, (req, res) => res.json(offGen.estimate(offline.loadSeries(req.params.id), (Array.isArray(req.body.items) ? req.body.items : [])
  .map((x) => ({ section: String(x.section || ''), count: Math.max(0, Math.min(2000, Math.floor(Number(x.count) || 0))) })).filter((x) => x.count > 0))));
router.get(`${OFF}/generate/latest`, (req, res) => res.json(offGen.latest(offline.loadSeries(req.params.id))));
router.get(`${OFF}/generate/:job`, (req, res) => res.json(offGen.job(offline.loadSeries(req.params.id), req.params.job)));
router.get(`${OFF}/ai-stats`, (req, res) => res.json(offGen.stats(offline.loadSeries(req.params.id))));

// ---------------- dashboard ----------------
router.get('/stats', (req, res) => {
  finalizeExpired();
  res.json({
    templates: get('SELECT COUNT(*) c FROM exam_templates').c,
    tests: get('SELECT COUNT(*) c FROM tests').c,
    live_tests: get("SELECT COUNT(*) c FROM tests WHERE status = 'live'").c,
    questions: get('SELECT COUNT(*) c FROM questions').c,
    approved: get("SELECT COUNT(*) c FROM questions WHERE status = 'approved'").c,
    pending: get("SELECT COUNT(*) c FROM questions WHERE status = 'pending'").c,
    students: get('SELECT COUNT(*) c FROM students').c,
    in_progress: get("SELECT COUNT(*) c FROM attempts WHERE status = 'in_progress'").c,
    submitted: get("SELECT COUNT(*) c FROM attempts WHERE status = 'submitted'").c,
    recent_tests: all(`SELECT t.id, t.name, t.exam_code, t.status, t.start_at,
        (SELECT COUNT(*) FROM students s WHERE s.test_id = t.id) AS students,
        (SELECT COUNT(*) FROM attempts a WHERE a.test_id = t.id AND a.status = 'submitted') AS submitted
      FROM tests t WHERE t.hidden = 0 ORDER BY t.id DESC LIMIT 8`),
    upcoming: sched.upcoming(7),
    violation_pause: crm.setting('violation_pause') !== 'off',
  });
});
// Violation pause on / off for every exam (violations are recorded either way).
router.put('/violation-pause', (req, res) => {
  const on = !!req.body.on;
  crm.setSetting('violation_pause', on ? '' : 'off');
  run('INSERT INTO admin_actions (at, admin, action, test_id, student_id, student_name, detail) VALUES (?, ?, ?, NULL, NULL, ?, ?)',
    new Date().toISOString(), req.admin.username, 'violation_pause', '', on ? 'on' : 'off');
  res.json({ ok: true, violation_pause: on });
});

// ---------------- settings ----------------
router.get('/settings', (req, res) => {
  const { key, model } = gemini.getConfig();
  const stored = get("SELECT value FROM settings WHERE key = 'gemini_key'");
  res.json({
    gemini_configured: !!key,
    gemini_key_source: stored ? 'admin' : (process.env.GEMINI_API_KEY ? 'env' : 'none'),
    gemini_key_hint: key ? `••••${key.slice(-4)}` : '',
    gemini_model: model,
    usd_inr: proctor.usdInr(),
    fx_today: fx.today(),
  });
});

router.put('/settings', (req, res) => {
  if (req.body.gemini_key !== undefined) {
    const k = String(req.body.gemini_key).trim();
    if (k) {
      // Covers both classic "AIza…" keys and newer "AQ.…" keys (which contain dots).
      if (!/^[\w.-]{20,300}$/.test(k)) fail(400, 'That does not look like a valid Gemini API key');
      run("INSERT INTO settings (key, value) VALUES ('gemini_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", encrypt(k));
    } else {
      run("DELETE FROM settings WHERE key = 'gemini_key'");
    }
  }
  if (req.body.usd_inr !== undefined && req.body.usd_inr !== '') {
    const r = v.num(req.body.usd_inr, 'Dollar rate', { min: 1, max: 1000 });
    run("INSERT INTO settings (key, value) VALUES ('usd_inr', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(r));
  }
  if (req.body.gemini_model) {
    const m = v.str(req.body.gemini_model, 'Model', { max: 80 });
    if (!/^[\w.-]+$/.test(m)) fail(400, 'Invalid model name');
    run("INSERT INTO settings (key, value) VALUES ('gemini_model', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", m);
  }
  res.json({ ok: true });
});

router.post('/gemini/test', async (req, res) => {
  const reply = await gemini.testConnection();
  res.json({ ok: true, reply, model: gemini.getConfig().model });
});

// ---------------- exam templates ----------------
function readSections(body) {
  if (!Array.isArray(body.sections) || !body.sections.length) fail(400, 'Add at least one section');
  if (body.sections.length > 12) fail(400, 'Too many sections');
  return body.sections.map((s, i) => ({
    id: s.id ? Number(s.id) : null,
    name: v.str(s.name, `Section ${i + 1} name`, { max: 80 }),
    question_count: v.int(s.question_count, `Section ${i + 1} question count`, { min: 1, max: 300 }),
    syllabus: v.str(s.syllabus, `Section ${i + 1} syllabus`, { required: false, max: 20000 }),
  }));
}

router.get('/templates', (req, res) => {
  const ts = all('SELECT * FROM exam_templates ORDER BY id');
  ts.forEach((t) => {
    t.bank_code = bankCode(t.code);
    t.sections = all('SELECT * FROM template_sections WHERE template_id = ? ORDER BY sort, id', t.id).map((sec) => {
      const bank = { easy: 0, medium: 0, hard: 0, pending: 0 };
      all('SELECT status, difficulty, COUNT(*) c FROM questions WHERE exam_code = ? AND subject = ? GROUP BY status, difficulty', t.bank_code, sec.name)
        .forEach((r) => { if (r.status === 'approved' && r.difficulty in bank) bank[r.difficulty] += r.c; if (r.status === 'pending') bank.pending += r.c; });
      return { ...sec, bank };
    });
  });
  res.json(ts);
});

function saveTemplate(id, body) {
  const code = v.str(body.code, 'Exam code', { max: 20 }).toUpperCase();
  if (!/^[A-Z0-9_-]+$/.test(code)) fail(400, 'Exam code may contain only letters, digits, - and _');
  const name = v.str(body.name, 'Exam name', { max: 150 });
  const departments = v.str(body.departments, 'Departments', { required: false, max: 300 });
  const duration = v.int(body.duration_min, 'Duration (minutes)', { min: 5, max: 600 });
  const mode = v.str(body.mode, 'Mode', { required: false, max: 40 }) || 'ONLINE';
  const sections = readSections(body);
  const dup = get('SELECT id FROM exam_templates WHERE code = ? AND id IS NOT ?', code, id);
  if (dup) fail(409, `Exam code ${code} already exists`);
  return tx(() => {
    let tid = id;
    if (id) {
      run('UPDATE exam_templates SET code = ?, name = ?, departments = ?, duration_min = ?, mode = ? WHERE id = ?', code, name, departments, duration, mode, id);
      run('DELETE FROM template_sections WHERE template_id = ?', id);
    } else {
      tid = run('INSERT INTO exam_templates (code, name, departments, duration_min, mode) VALUES (?, ?, ?, ?, ?)', code, name, departments, duration, mode).lastInsertRowid;
    }
    sections.forEach((s, i) => run('INSERT INTO template_sections (template_id, name, question_count, syllabus, sort) VALUES (?, ?, ?, ?, ?)', tid, s.name, s.question_count, s.syllabus, i));
    return tid;
  });
}

router.post('/templates', (req, res) => res.json({ id: saveTemplate(null, req.body) }));
router.put('/templates/:id', (req, res) => {
  const id = v.int(req.params.id, 'id', { min: 1 });
  if (!get('SELECT id FROM exam_templates WHERE id = ?', id)) fail(404, 'Template not found');
  saveTemplate(id, req.body);
  res.json({ ok: true });
});
router.delete('/templates/:id', (req, res) => {
  run('DELETE FROM exam_templates WHERE id = ?', v.int(req.params.id, 'id', { min: 1 }));
  res.json({ ok: true });
});

// ---------------- tests ----------------
const loadTest = (id) => get('SELECT * FROM tests WHERE id = ?', v.int(id, 'Test id', { min: 1 })) || fail(404, 'Test not found');
const hasAttempts = (testId) => !!get('SELECT 1 FROM attempts WHERE test_id = ? LIMIT 1', testId);

function publicTest(t) {
  const { passkey_hash, passkey_enc, ...rest } = t;
  return { ...rest, has_passkey: !!passkey_hash, allowlist_count: t.app_allowlist ? t.app_allowlist.split('\n').length : 0 };
}

router.get('/tests', (req, res) => {
  const rows = all(`SELECT t.*,
      (SELECT COUNT(*) FROM students s WHERE s.test_id = t.id) AS students,
      (SELECT COUNT(*) FROM attempts a WHERE a.test_id = t.id AND a.status = 'submitted') AS submitted,
      (SELECT COUNT(*) FROM test_questions q WHERE q.test_id = t.id) AS paper_count,
      (SELECT COALESCE(SUM(question_count), 0) FROM test_sections s WHERE s.test_id = t.id) AS total_questions
    FROM tests t ORDER BY t.id DESC`);
  res.json(rows.map(publicTest));
});

// Hide a past exam from the Tests list, or show it again. Nothing is deleted.
router.put('/tests/:id/hidden', (req, res) => {
  const t = loadTest(req.params.id);
  run('UPDATE tests SET hidden = ? WHERE id = ?', req.body && req.body.hidden ? 1 : 0, t.id);
  res.json({ ok: true, hidden: !!(req.body && req.body.hidden) });
});

function checkWindow(startAt, endAt, durationMin) {
  if (startAt && endAt && endAt <= startAt) fail(400, 'Exam end must be after the exam start');
  if (startAt && endAt && Date.parse(endAt) - Date.parse(startAt) < durationMin * 60000) {
    fail(400, `The exam window must be at least the exam duration (${durationMin} minutes)`);
  }
}

router.post('/tests', (req, res) => {
  const tpl = get('SELECT * FROM exam_templates WHERE id = ?', v.int(req.body.template_id, 'Exam template', { min: 1 })) || fail(404, 'Template not found');
  const name = v.str(req.body.name, 'Test name', { max: 150 });
  const startAt = v.isoDate(req.body.start_at, 'Exam start');
  const endAt = v.isoDate(req.body.end_at, 'Exam end');
  checkWindow(startAt, endAt, tpl.duration_min);
  const id = tx(() => {
    const tid = run(`INSERT INTO tests (template_id, exam_code, name, description, duration_min, instructions, start_at, end_at, max_violations)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2)`,
    tpl.id, bankCode(tpl.code), name, `${tpl.name} — ${tpl.departments}`, tpl.duration_min, DEFAULT_INSTRUCTIONS, startAt, endAt).lastInsertRowid;
    all('SELECT * FROM template_sections WHERE template_id = ? ORDER BY sort, id', tpl.id).forEach((s, i) => {
      run('INSERT INTO test_sections (test_id, name, question_count, syllabus, sort) VALUES (?, ?, ?, ?, ?)', tid, s.name, s.question_count, s.syllabus, i);
    });
    return tid;
  });
  res.json({ id });
});

router.get('/tests/:id', (req, res) => {
  const t = loadTest(req.params.id);
  const sections = sectionsWithPaper(t.id).map((s) => ({
    ...s,
    bank_approved: get("SELECT COUNT(*) c FROM questions WHERE exam_code = ? AND subject = ? AND status = 'approved'", t.exam_code, s.name).c,
    bank_pending: get("SELECT COUNT(*) c FROM questions WHERE exam_code = ? AND subject = ? AND status = 'pending'", t.exam_code, s.name).c,
    bank: bankStatus(t, s),
  }));
  res.json({ ...publicTest(t), sections, locked: hasAttempts(t.id) });
});

router.put('/tests/:id', (req, res) => {
  const t = loadTest(req.params.id);
  const b = req.body;
  const locked = hasAttempts(t.id);
  const fields = {
    name: v.str(b.name, 'Test name', { max: 150 }),
    description: v.str(b.description, 'Description', { required: false, max: 500 }),
    duration_min: v.int(b.duration_min, 'Duration', { min: 5, max: 600 }),
    marks_correct: v.num(b.marks_correct, 'Marks per correct answer', { min: 0, max: 100 }),
    marks_wrong: v.num(b.marks_wrong, 'Negative marks', { min: 0, max: 100 }),
    start_at: v.isoDate(b.start_at, 'Start time'),
    end_at: v.isoDate(b.end_at, 'End time'),
    max_violations: v.int(b.max_violations, 'Violations before the exam closes', { min: 0, max: 50 }),
    mix_easy: v.int(b.mix_easy, 'Easy %', { min: 0, max: 100 }),
    mix_medium: v.int(b.mix_medium, 'Medium %', { min: 0, max: 100 }),
    mix_hard: v.int(b.mix_hard, 'Hard %', { min: 0, max: 100 }),
    selection_mode: b.selection_mode === 'fixed' ? 'fixed' : 'random',
    registration_mode: ['name_only', 'contact', 'application', 'hallticket', 'crm'].includes(b.registration_mode) ? b.registration_mode : 'full',
    proctor_mode: ['ai', 'browser'].includes(b.proctor_mode) ? b.proctor_mode : 'offline',
    proctor_lab: b.proctor_lab ? 1 : 0,
    camera_optional: b.camera_optional ? 1 : 0,
    shuffle_questions: b.shuffle_questions ? 1 : 0,
    shuffle_options: b.shuffle_options ? 1 : 0,
    show_result: b.show_result ? 1 : 0,
    instructions: v.str(b.instructions, 'Instructions', { required: false, max: 8000 }),
  };
  // Edmission CRM exams: the exam code the CRM uses, the CRM courses mapped to this exam, the registration cut-off.
  if (b.public_code !== undefined) {
    const code = String(b.public_code || '').trim().toUpperCase();
    if (code && !/^[A-Z0-9-]{3,40}$/.test(code)) fail(400, 'CRM exam code: 3-40 letters, digits or hyphens');
    fields.public_code = code || null;
  }
  if (b.crm_taxonomies !== undefined) {
    fields.crm_taxonomies = v.str(b.crm_taxonomies, 'CRM courses', { required: false, max: 4000 }).split('\n').map((x) => x.trim()).filter(Boolean).join('\n');
  }
  // Allowed application numbers: pasted one per line (extra columns such as the name are ignored).
  if (b.app_allowlist !== undefined) {
    const nums = String(b.app_allowlist || '').split(/\r?\n/).map((l) => l.trim().split(/[\s,;]+/)[0].toUpperCase()).filter(Boolean);
    const bad = nums.find((n) => !/^[A-Z0-9/-]{3,30}$/.test(n));
    if (bad) fail(400, `Allowed application numbers: "${bad.slice(0, 40)}" is not a valid application number`);
    if (nums.length > 200000) fail(400, 'Allowed application numbers: at most 200,000');
    fields.app_allowlist = [...new Set(nums)].join('\n');
  }
  if (b.reg_close_at !== undefined) fields.reg_close_at = v.isoDate(b.reg_close_at, 'Registration closes');
  if (b.face_match !== undefined) fields.face_match = b.face_match ? 1 : 0;
  if (b.date_gate !== undefined) fields.date_gate = b.date_gate ? 1 : 0;
  if (b.daily_from !== undefined || b.daily_to !== undefined) {
    const hm = (x, label) => { const s = String(x || '').trim(); if (s && !/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) fail(400, `${label}: use a time like 09:30`); return s || null; };
    fields.daily_from = hm(b.daily_from, 'Daily exam hours from');
    fields.daily_to = hm(b.daily_to, 'Daily exam hours to');
    if (!fields.daily_from !== !fields.daily_to) fail(400, 'Daily exam hours: give both times, or leave both empty');
    if (fields.daily_from && fields.daily_from >= fields.daily_to) fail(400, 'Daily exam hours: the closing time must be after the opening time');
  }
  if (fields.registration_mode === 'crm' && !(fields.public_code ?? t.public_code)) fail(400, 'Set the CRM exam code (e.g. KLEEE-2027-S2) for a CRM exam');
  if (fields.reg_close_at && fields.end_at && fields.reg_close_at > fields.end_at) fail(400, 'Registration must close before the exam window closes');
  if (fields.public_code && get('SELECT 1 FROM tests WHERE public_code = ? AND id <> ?', fields.public_code, t.id)) fail(409, 'That CRM exam code is already used by another test');
  checkWindow(fields.start_at, fields.end_at, fields.duration_min);
  if (fields.mix_easy + fields.mix_medium + fields.mix_hard !== 100) fail(400, 'Easy + Medium + Hard must add up to 100%');
  // One paper for everyone: a live exam must not switch to it before that paper is complete, or nobody could start.
  if (fields.selection_mode === 'fixed' && t.selection_mode !== 'fixed' && t.status === 'live'
    && sectionsWithPaper(t.id).some((s) => s.paper_count < s.question_count)) {
    fail(409, 'Build the question paper first (Question paper tab), then choose "Same question paper for all students".');
  }
  // Paper moderation (mix, random set / one paper) may change while the exam runs: every attempt keeps the paper it
  // was given, so only candidates who start afterwards are affected. The change is logged.
  const modeChanged = locked && ['mix_easy', 'mix_medium', 'mix_hard', 'selection_mode'].some((k) => fields[k] !== t[k]);
  if (locked && (fields.marks_correct !== t.marks_correct || fields.marks_wrong !== t.marks_wrong)) {
    fail(409, 'Marking scheme cannot change after candidates have started the exam');
  }
  const sections = b.sections ? readSections(b) : null;
  tx(() => {
    run(`UPDATE tests SET ${Object.keys(fields).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...Object.values(fields), t.id);
    if (!sections) return;
    const existing = all('SELECT * FROM test_sections WHERE test_id = ?', t.id);
    if (locked) {
      // Only syllabus text may change once the exam is under way.
      sections.forEach((s) => s.id && run('UPDATE test_sections SET syllabus = ? WHERE id = ? AND test_id = ?', s.syllabus, s.id, t.id));
      return;
    }
    const keep = new Set();
    sections.forEach((s, i) => {
      const cur = existing.find((e) => e.id === s.id);
      if (cur) {
        keep.add(cur.id);
        if (cur.name !== s.name || s.question_count < cur.question_count) run('DELETE FROM test_questions WHERE section_id = ?', cur.id);
        run('UPDATE test_sections SET name = ?, question_count = ?, syllabus = ?, sort = ? WHERE id = ?', s.name, s.question_count, s.syllabus, i, cur.id);
      } else {
        run('INSERT INTO test_sections (test_id, name, question_count, syllabus, sort) VALUES (?, ?, ?, ?, ?)', t.id, s.name, s.question_count, s.syllabus, i);
      }
    });
    existing.filter((e) => !keep.has(e.id)).forEach((e) => run('DELETE FROM test_sections WHERE id = ?', e.id));
  });
  if (modeChanged) {
    logTestAction(req, 'paper_mode', t.id, `${t.selection_mode} ${t.mix_easy}/${t.mix_medium}/${t.mix_hard} -> ${fields.selection_mode} ${fields.mix_easy}/${fields.mix_medium}/${fields.mix_hard}`);
  }
  res.json({ ok: true });
});

router.delete('/tests/:id', (req, res) => {
  const t = loadTest(req.params.id);
  if (t.status === 'live') fail(409, 'Close the test before deleting it');
  run('DELETE FROM tests WHERE id = ?', t.id);
  res.json({ ok: true });
});

router.post('/tests/:id/status', (req, res) => {
  const t = loadTest(req.params.id);
  const status = req.body.status;
  if (!['draft', 'live', 'closed'].includes(status)) fail(400, 'Invalid status');
  if (status === 'live') {
    if (t.registration_mode === 'crm') {
      if (!t.public_code) fail(409, 'Set the CRM exam code before going live');
    } else if (!t.passkey_hash) fail(409, 'Generate a pass key before going live');
    const secs = sectionsWithPaper(t.id);
    if (t.selection_mode === 'random') {
      const short = secs.map((s) => ({ s, b: bankStatus(t, s) })).filter((x) => !x.b.enough);
      if (short.length) fail(409, `Not enough approved questions in the bank: ${short.map((x) => `${x.s.name} ${x.b.total}/${x.s.question_count}`).join(', ')}`);
    } else {
      const short = secs.filter((s) => s.paper_count < s.question_count);
      if (short.length) fail(409, `Question paper incomplete: ${short.map((s) => `${s.name} ${s.paper_count}/${s.question_count}`).join(', ')}`);
    }
  }
  run('UPDATE tests SET status = ? WHERE id = ?', status, t.id);
  if (status === 'closed') {
    all("SELECT id FROM attempts WHERE test_id = ? AND status = 'in_progress'", t.id).forEach((a) => finalize(a.id, 'test_closed'));
  }
  res.json({ ok: true });
});

// Upload student list: the admin pastes the rows of the Excel sheet (with its header row) for an exam that does not
// get its candidates from the CRM. Each row becomes a candidate waiting to register (listed = 1, reg_ip NULL). For
// application / hall ticket exams their numbers also go on the allowed list, so only they (and spot-allowed walk-ins)
// can register; for contact / full exams only the uploaded emails can register once a list exists.
const LIST_MODES = ['hallticket', 'application', 'contact', 'full'];
const LIST_COLS = {
  application_no: /appl|app\.?\s*(no|num|id)|^app$/i,
  // "Hall Ticket No", or the short form "HT NO" / "H.T. No." / "HTNO" used in the admissions sheets.
  hall_ticket_no: /hall|^\s*h\.?\s*t\.?\s*(no|num|number)?\.?\s*$/i,
  email: /mail/i,
  mobile: /mobile|phone|cell|contact\s*no|whats/i,
  full_name: /name/i,
};
function parseStudentList(body) {
  const all = readStudentSheet(body);
  if (all.length < 2) fail(400, 'The file needs the header row and at least one student row');
  // The header is the first row that names an application number, email or name column (titles above it are skipped).
  let h = all.findIndex((r) => r.some((c) => LIST_COLS.application_no.test(c) || LIST_COLS.email.test(c)) && r.some((c) => /name/i.test(c)));
  if (h < 0) h = 0;
  const head = all[h];
  const idx = {};
  head.forEach((hd, i) => {
    if (/father|mother|parent|guardian/i.test(hd)) return;
    // Schedule / profile columns first, so "EXAM CENTER COLLEGE NAME" or "MANAGER NAME" is not taken for the name.
    if (!LIST_COLS.application_no.test(hd) && !LIST_COLS.hall_ticket_no.test(hd) && !sched.NOT_PROFILE.test(hd)) {
      const k = Object.keys(sched.PROFILE_COLS).find((x) => sched.PROFILE_COLS[x].test(hd));
      if (k) { if (idx[k] === undefined) idx[k] = i; return; }
    }
    if (/manager|college|cent(er|re)|address|empl/i.test(hd)) return;
    for (const [k, re] of Object.entries(LIST_COLS)) {
      if (idx[k] === undefined && re.test(hd) && !(k === 'full_name' && /appl|hall|mail/i.test(hd))) { idx[k] = i; break; }
    }
  });
  return { idx, head, rows: all.slice(h + 1).map((c, n) => ({ line: h + n + 2, c })) };
}
router.post('/tests/:id/students/import', (req, res) => {
  const t = loadTest(req.params.id);
  if (!LIST_MODES.includes(t.registration_mode)) {
    fail(400, t.registration_mode === 'crm' ? 'CRM exams get their students from the Edmission API, not from an upload' : 'This registration mode does not use a student list');
  }
  const { idx, rows } = parseStudentList(req.body || {});
  if (rows.length > 50000) fail(400, 'Upload at most 50,000 students at a time');
  const byNumber = ['hallticket', 'application'].includes(t.registration_mode);
  const need = byNumber ? ['application_no', 'full_name'] : ['full_name', 'email', 'mobile'];
  const label = { application_no: 'Application number', hall_ticket_no: 'Hall ticket number', email: 'Email', mobile: 'Mobile', full_name: 'Name' };
  const missing = need.filter((k) => idx[k] === undefined);
  if (missing.length) fail(400, `The header row needs a column for: ${missing.map((k) => label[k]).join(', ')}. Found columns are matched by name (e.g. "Application No", "Hall Ticket No", "Student Name", "Email", "Mobile").`);

  const skipped = [];
  let added = 0, updated = 0;
  const seen = new Set();
  const allowed = [];
  const val = (r, k) => (idx[k] === undefined ? '' : String(r.c[idx[k]] || '').trim());
  tx(() => {
    for (const r of rows) {
      try {
        const name = val(r, 'full_name').replace(/\s+/g, ' ');
        if (name.length < 2 || name.length > 120) fail(400, 'Name is missing');
        const appNo = val(r, 'application_no').replace(/\s+/g, '').toUpperCase();
        const hallNo = val(r, 'hall_ticket_no').replace(/\s+/g, '').toUpperCase();
        if (byNumber && !APP_NO_RE.test(appNo)) fail(400, `Application number "${appNo.slice(0, 30)}" is not valid`);
        if (hallNo && !APP_NO_RE.test(hallNo)) fail(400, `Hall ticket number "${hallNo.slice(0, 30)}" is not valid`);
        const em = val(r, 'email') ? v.email(val(r, 'email')) : '';
        const mob = val(r, 'mobile') ? v.mobile(val(r, 'mobile'), 'Mobile') : '';
        if (!byNumber && (!em || !mob)) fail(400, 'Email and mobile are needed');
        const key = byNumber ? appNo : em;
        if (seen.has(key)) fail(400, `${key} appears twice in the list`);
        seen.add(key);

        const cur = t.registration_mode === 'hallticket' ? get('SELECT * FROM students WHERE test_id = ? AND application_no = ?', t.id, appNo)
          : t.registration_mode === 'application' ? get('SELECT * FROM students WHERE test_id = ? AND email = ?', t.id, `app:${appNo}`)
            : get('SELECT * FROM students WHERE test_id = ? AND email = ?', t.id, em);
        // Email / hall ticket numbers must stay unique within the exam (registration matches on them).
        const emailKey = t.registration_mode === 'application' ? `app:${appNo}` : em || `list:${appNo}`;
        if (get('SELECT 1 FROM students WHERE test_id = ? AND email = ? AND id IS NOT ?', t.id, emailKey, cur ? cur.id : null)) fail(409, `Email ${emailKey} is already used by another student of this exam`);
        if (hallNo && get('SELECT 1 FROM students WHERE test_id = ? AND hall_ticket_no = ? AND id IS NOT ?', t.id, hallNo, cur ? cur.id : null)) fail(409, `Hall ticket ${hallNo} is already used by another student of this exam`);
        if (byNumber) allowed.push(appNo);
        // Schedule and profile (empty when the sheet has no such column).
        const examDate = idx.exam_date === undefined ? '' : sched.parseExamDate(val(r, 'exam_date'));
        if (idx.exam_date !== undefined && val(r, 'exam_date') && !examDate) fail(400, `Exam date "${val(r, 'exam_date').slice(0, 20)}" could not be read (use DD-MM-YYYY)`);
        const prof = {
          exam_date: examDate || null, exam_slot: sched.cleanSlot(val(r, 'exam_slot')) || null,
          ...Object.fromEntries(['centre', 'state', 'district', 'city', 'zone', 'college', 'manager', 'course', 'pincode'].map((k) => [k, sched.clean(val(r, k)) || null])),
        };
        const pk = Object.keys(prof);
        if (cur) {
          if (!cur.listed || cur.reg_ip) {
            // Already registered: keep the candidate, but take the schedule from the new list.
            run(`UPDATE students SET ${pk.map((k) => `${k} = COALESCE(?, ${k})`).join(', ')} WHERE id = ?`, ...pk.map((k) => prof[k]), cur.id);
            skipped.push({ line: r.line, key, reason: 'already registered (kept as it is; schedule updated)' });
            continue;
          }
          run(`UPDATE students SET full_name = ?, email = ?, mobile = ?, hall_ticket_no = ?, ${pk.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
            name, emailKey, mob, hallNo || null, ...pk.map((k) => prof[k]), cur.id);
          updated++;
        } else {
          run(`INSERT INTO students (test_id, full_name, address, email, mobile, parent_mobile, application_no, hall_ticket_no, reg_ip, listed, ${pk.join(', ')})
               VALUES (?, ?, '', ?, ?, '', ?, ?, NULL, 1, ${pk.map(() => '?').join(', ')})`, t.id, name, emailKey, mob, appNo || null, hallNo || null, ...pk.map((k) => prof[k]));
          added++;
        }
      } catch (e) {
        skipped.push({ line: r.line, key: val(r, byNumber ? 'application_no' : 'email') || val(r, 'full_name'), reason: e.message });
      }
    }
    if (allowed.length) {
      const list = t.app_allowlist ? t.app_allowlist.split('\n') : [];
      const have = new Set(list);
      run('UPDATE tests SET app_allowlist = ? WHERE id = ?', [...list, ...allowed.filter((n) => !have.has(n) && have.add(n))].join('\n'), t.id);
    }
  });
  const fresh = get('SELECT app_allowlist FROM tests WHERE id = ?', t.id).app_allowlist;
  res.json({ added, updated, skipped: skipped.slice(0, 200), skipped_count: skipped.length, rows: rows.length,
    allowed: fresh ? fresh.split('\n').length : 0, allowlist: fresh,
    listed: get('SELECT COUNT(*) c FROM students WHERE test_id = ? AND listed = 1', t.id).c,
    columns: Object.keys(sched.PROFILE_COLS).filter((k) => idx[k] !== undefined),
    schedule: sched.scheduleOf(t.id).map((x) => ({ day: x.day, label: x.label, slot: x.slot, centre: x.centre, listed: x.listed })) });
});
// Removes the uploaded candidates who have not registered yet (to upload a corrected list).
router.delete('/tests/:id/students/listed', (req, res) => {
  const t = loadTest(req.params.id);
  const gone = all('SELECT application_no FROM students WHERE test_id = ? AND listed = 1 AND reg_ip IS NULL', t.id).map((r) => r.application_no).filter(Boolean);
  const r = run('DELETE FROM students WHERE test_id = ? AND listed = 1 AND reg_ip IS NULL AND id NOT IN (SELECT student_id FROM attempts)', t.id);
  if (gone.length && t.app_allowlist) {
    const drop = new Set(gone);
    const keep = t.app_allowlist.split('\n').filter((n) => !drop.has(n));
    // Never empty the list by accident: an empty list lets every application number in.
    if (keep.length) run('UPDATE tests SET app_allowlist = ? WHERE id = ?', keep.join('\n'), t.id);
  }
  res.json({ removed: Number(r.changes) });
});

// Spot allow: on the exam day, add a walk-in candidate's application number to the allowed list without editing
// the whole exam. Only for exams that use an allowed list (an empty list already lets every number in).
const APP_NO_RE = /^[A-Z0-9/-]{3,30}$/;
router.post('/tests/:id/allow', (req, res) => {
  const t = loadTest(req.params.id);
  if (!['application', 'hallticket'].includes(t.registration_mode)) fail(400, 'This exam does not register by application number');
  const nums = [...new Set(String(req.body.numbers || '').split(/[\r\n,;\s]+/).map((x) => x.trim().toUpperCase()).filter(Boolean))];
  if (!nums.length) fail(400, 'Enter an application number');
  if (nums.length > 500) fail(400, 'At most 500 numbers at a time');
  const bad = nums.find((n) => !APP_NO_RE.test(n));
  if (bad) fail(400, `"${bad.slice(0, 40)}" is not a valid application number`);
  const list = t.app_allowlist ? t.app_allowlist.split('\n') : [];
  if (!list.length) fail(409, 'The allowed list for this exam is empty, so every application number can already register. Nothing to add.');
  const have = new Set(list);
  const added = nums.filter((n) => !have.has(n));
  if (added.length) run('UPDATE tests SET app_allowlist = ? WHERE id = ?', [...list, ...added].join('\n'), t.id);
  res.json({ added, already: nums.filter((n) => have.has(n)), count: list.length + added.length });
});
// Walk-in candidate with no application number: issue new ones (SP-<test id>-0001, -0002, ...) and allow them.
router.post('/tests/:id/allow/generate', (req, res) => {
  const t = loadTest(req.params.id);
  if (!['application', 'hallticket'].includes(t.registration_mode)) fail(400, 'This exam does not register by application number');
  const count = v.int(req.body.count ?? 1, 'How many', { min: 1, max: 200 });
  const prefix = `SP-${t.id}-`;
  const list = t.app_allowlist ? t.app_allowlist.split('\n') : [];
  const used = new Set([...list, ...all('SELECT application_no FROM students WHERE test_id = ? AND application_no IS NOT NULL', t.id).map((r) => r.application_no),
    ...all("SELECT substr(email, 5) AS n FROM students WHERE test_id = ? AND email LIKE 'app:%'", t.id).map((r) => r.n)]);
  let seq = Math.max(0, ...[...used].filter((n) => n.startsWith(prefix)).map((n) => Number(n.slice(prefix.length)) || 0));
  const numbers = [];
  while (numbers.length < count) {
    const n = `${prefix}${String(++seq).padStart(4, '0')}`;
    if (!used.has(n)) numbers.push(n);
  }
  if (list.length) run('UPDATE tests SET app_allowlist = ? WHERE id = ?', [...list, ...numbers].join('\n'), t.id);
  res.json({ numbers, count: list.length ? list.length + numbers.length : 0 });
});
router.delete('/tests/:id/allow/:no', (req, res) => {
  const t = loadTest(req.params.id);
  const no = String(req.params.no).trim().toUpperCase();
  const list = t.app_allowlist ? t.app_allowlist.split('\n') : [];
  if (!list.includes(no)) fail(404, `${no} is not on the allowed list`);
  if (list.length === 1) fail(409, 'This is the last number on the list; removing it would let every application number in. Edit the exam instead.');
  run('UPDATE tests SET app_allowlist = ? WHERE id = ?', list.filter((x) => x !== no).join('\n'), t.id);
  res.json({ ok: true, count: list.length - 1 });
});

router.post('/tests/:id/passkey', async (req, res) => {
  const t = loadTest(req.params.id);
  let key = req.body.passkey ? String(req.body.passkey).trim() : generatePasskey(8);
  if (!/^[A-Za-z0-9@#$%&*!_-]{6,32}$/.test(key)) fail(400, 'Pass key must be 6-32 characters (letters, digits, @#$%&*!_-)');
  run('UPDATE tests SET passkey_hash = ?, passkey_enc = ? WHERE id = ?', await bcrypt.hash(key, 10), encrypt(key), t.id);
  res.json({ passkey: key });
});

router.get('/tests/:id/passkey', (req, res) => {
  const t = loadTest(req.params.id);
  res.json({ passkey: t.passkey_enc ? decrypt(t.passkey_enc) : null });
});

router.post('/tests/:id/sections/:sid/syllabus', async (req, res) => {
  const t = loadTest(req.params.id);
  const s = get('SELECT * FROM test_sections WHERE id = ? AND test_id = ?', v.int(req.params.sid, 'Section', { min: 1 }), t.id) || fail(404, 'Section not found');
  const tpl = get('SELECT * FROM exam_templates WHERE id = ?', t.template_id);
  const syllabus = await gemini.suggestSyllabus({
    examName: tpl ? `${tpl.code} (${tpl.name})` : t.name, departments: tpl?.departments, subject: s.name, questionCount: s.question_count, examCode: t.exam_code,
  });
  res.json({ syllabus });
});

// ---------------- question bank ----------------
function readQuestion(b) {
  const options = Array.isArray(b.options) ? b.options.map((o, i) => v.str(o, `Option ${i + 1}`, { max: 1000 })) : [];
  if (options.length !== 4) fail(400, 'Exactly 4 options are required');
  const optionsFormat = b.options_format === 'smiles' ? 'smiles' : 'text';
  const q = {
    subject: v.str(b.subject, 'Subject', { max: 80 }),
    exam_code: v.str(b.exam_code, 'Exam code', { required: false, max: 20 }).toUpperCase(),
    topic: v.str(b.topic, 'Topic', { required: false, max: 120 }),
    difficulty: ['easy', 'medium', 'hard'].includes(b.difficulty) ? b.difficulty : 'medium',
    text: v.str(b.text, 'Question', { min: 5, max: 4000 }),
    options: JSON.stringify(options),
    correct_index: v.int(b.correct_index, 'Correct option', { min: 0, max: 3 }),
    explanation: v.str(b.explanation, 'Explanation', { required: false, max: 2000 }),
    status: ['pending', 'approved', 'rejected'].includes(b.status) ? b.status : 'approved',
    options_format: optionsFormat,
    diagram: null,
  };
  const mathErr = content.checkMath(q.text) || content.checkMath(q.explanation)
    || (optionsFormat === 'text' ? options.map(content.checkMath).find(Boolean) : null);
  if (mathErr) fail(400, mathErr);
  if (optionsFormat === 'smiles' && !options.every(content.isSmiles)) fail(400, 'Every option must be a valid SMILES string');
  try {
    const d = content.cleanDiagram(b.diagram || {});
    q.diagram = d ? JSON.stringify(d) : null;
  } catch (e) {
    fail(400, e.message);
  }
  return q;
}

const parseQ = (q) => ({ ...q, options: JSON.parse(q.options), diagram: q.diagram ? JSON.parse(q.diagram) : null });

const Q_FIELDS = ['subject', 'exam_code', 'topic', 'difficulty', 'text', 'options', 'correct_index', 'explanation', 'status', 'diagram', 'options_format'];
const insertQuestion = (q, source) => run(`INSERT INTO questions (${Q_FIELDS.join(', ')}, source) VALUES (${Q_FIELDS.map(() => '?').join(', ')}, ?)`,
  ...Q_FIELDS.map((f) => q[f]), source).lastInsertRowid;

// Low-cost bulk runs that Google was still working on when the server restarted carry on.
setImmediate(() => offGen.init(insertQuestion, offline.loadSeries));

router.get('/questions', (req, res) => {
  const where = [];
  const p = [];
  if (req.query.exam_code) { where.push('exam_code = ?'); p.push(String(req.query.exam_code)); }
  if (req.query.subject) { where.push('subject = ?'); p.push(String(req.query.subject)); }
  if (req.query.status) { where.push('status = ?'); p.push(String(req.query.status)); }
  if (req.query.difficulty) { where.push('difficulty = ?'); p.push(String(req.query.difficulty)); }
  if (req.query.q) { where.push('(text LIKE ? OR topic LIKE ?)'); p.push(`%${req.query.q}%`, `%${req.query.q}%`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const total = get(`SELECT COUNT(*) c FROM questions ${w}`, ...p).c;
  const rows = all(`SELECT q.*, (SELECT COUNT(*) FROM test_questions tq WHERE tq.question_id = q.id) AS used_in
                    FROM questions q ${w} ORDER BY id DESC LIMIT ? OFFSET ?`, ...p, limit, (page - 1) * limit);
  res.json({ total, page, limit, items: rows.map(parseQ) });
});

router.get('/questions/subjects', (req, res) => {
  res.json(all(`SELECT exam_code, subject,
      SUM(status = 'approved') AS approved, SUM(status = 'pending') AS pending, SUM(status = 'rejected') AS rejected, COUNT(*) AS total
    FROM questions GROUP BY exam_code, subject ORDER BY exam_code, subject`));
});

router.post('/questions', (req, res) => {
  const q = readQuestion(req.body);
  res.json({ id: insertQuestion(q, 'manual') });
});

router.put('/questions/:id', (req, res) => {
  const id = v.int(req.params.id, 'id', { min: 1 });
  const cur = get('SELECT * FROM questions WHERE id = ?', id) || fail(404, 'Question not found');
  const q = readQuestion({ ...parseQ(cur), ...req.body });
  const inLiveAttempt = get('SELECT 1 FROM attempt_questions WHERE question_id = ? LIMIT 1', id)
    || get('SELECT 1 FROM test_questions tq JOIN attempts a ON a.test_id = tq.test_id WHERE tq.question_id = ? LIMIT 1', id);
  if (inLiveAttempt && q.correct_index !== cur.correct_index) fail(409, 'This question has already been answered by candidates; its correct option cannot change.');
  run(`UPDATE questions SET ${Q_FIELDS.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`, ...Q_FIELDS.map((f) => q[f]), id);
  res.json({ ok: true });
});

function deleteQuestions(ids) {
  const used = ids.filter((id) => get('SELECT 1 FROM test_questions WHERE question_id = ? UNION ALL SELECT 1 FROM attempt_questions WHERE question_id = ? UNION ALL SELECT 1 FROM offline_paper_questions WHERE question_id = ?', id, id, id));
  tx(() => ids.filter((id) => !used.includes(id)).forEach((id) => run('DELETE FROM questions WHERE id = ?', id)));
  return used.length;
}

router.delete('/questions/:id', (req, res) => {
  if (deleteQuestions([v.int(req.params.id, 'id', { min: 1 })])) fail(409, 'Question is part of a test paper. Remove it from the paper first.');
  res.json({ ok: true });
});

router.post('/questions/bulk', (req, res) => {
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map((x) => v.int(x, 'id', { min: 1 })).slice(0, 2000);
  const action = req.body.action;
  if (!ids.length) fail(400, 'Select at least one question');
  if (action === 'delete') {
    const skipped = deleteQuestions(ids);
    return res.json({ ok: true, skipped });
  }
  const status = { approve: 'approved', reject: 'rejected', pending: 'pending' }[action] || fail(400, 'Invalid action');
  tx(() => ids.forEach((id) => run('UPDATE questions SET status = ? WHERE id = ?', status, id)));
  res.json({ ok: true });
});

router.post('/questions/classify', async (req, res) => {
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map((x) => v.int(x, 'id', { min: 1 })).slice(0, 300);
  if (!ids.length) fail(400, 'Select at least one question');
  const qs = all(`SELECT id, subject, exam_code, text, options FROM questions WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids).map(parseQ);
  const labels = await gemini.classifyDifficulty(qs, qs[0]?.exam_code || 'KL entrance exam', qs[0]?.exam_code || '');
  tx(() => labels.forEach((l) => run('UPDATE questions SET difficulty = ? WHERE id = ?', l.difficulty, l.id)));
  const count = (d) => labels.filter((l) => l.difficulty === d).length;
  res.json({ updated: labels.length, easy: count('easy'), medium: count('medium'), hard: count('hard') });
});

router.post('/questions/import', (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : fail(400, 'items must be an array');
  if (items.length > 2000) fail(400, 'Import at most 2000 questions at a time');
  const parsed = items.map((it, i) => {
    try { return readQuestion({ ...it, text: it.text || it.question }); } catch (e) { fail(400, `Item ${i + 1}: ${e.message}`); }
  });
  tx(() => parsed.forEach((q) => insertQuestion(q, 'import')));
  res.json({ imported: parsed.length });
});

// Gemini generation for one section of a test, using that section's syllabus.
const genLimiter = rateLimit({ windowMs: 60000, limit: 10, message: { error: 'Too many generation requests, wait a minute.' } });
// Resolves where to generate for: a section of a test, or a section of an exam pattern
// (so a bank can be built before any test exists). Both map to the same shared bank code.
function generationTarget(b) {
  const sid = v.int(b.section_id, 'Section', { min: 1 });
  if (b.template_id) {
    const tpl = get('SELECT * FROM exam_templates WHERE id = ?', v.int(b.template_id, 'Exam pattern', { min: 1 })) || fail(404, 'Exam pattern not found');
    const sec = get('SELECT * FROM template_sections WHERE id = ? AND template_id = ?', sid, tpl.id) || fail(404, 'Section not found');
    return { tpl, sec, examCode: bankCode(tpl.code) };
  }
  const t = loadTest(b.test_id);
  const sec = get('SELECT * FROM test_sections WHERE id = ? AND test_id = ?', sid, t.id) || fail(404, 'Section not found');
  return { tpl: get('SELECT * FROM exam_templates WHERE id = ?', t.template_id), sec, examCode: t.exam_code, testName: t.name };
}

router.post('/questions/generate', genLimiter, async (req, res) => {
  const { tpl, sec: s, examCode, testName } = generationTarget(req.body);
  const count = v.int(req.body.count, 'Number of questions', { min: 1, max: 100 });
  const difficulty = ['easy', 'medium', 'hard', 'mixed'].includes(req.body.difficulty) ? req.body.difficulty : 'medium';
  const focus = v.str(req.body.focus, 'Focus topics', { required: false, max: 500 });
  const autoApprove = !!req.body.auto_approve;
  const existing = all('SELECT text FROM questions WHERE exam_code = ? AND subject = ? ORDER BY id DESC LIMIT 300', examCode, s.name).map((r) => r.text);

  const { questions: qs, rejected } = await gemini.generateQuestions({
    examName: tpl ? `${tpl.code} — ${tpl.name} (${tpl.departments})` : testName,
    subject: s.name,
    syllabus: s.syllabus,
    count,
    difficulty: difficulty === 'mixed' ? 'a mix of easy (30%), medium (50%) and hard (20%)' : difficulty,
    focus,
    existing,
    examCode,
  });
  const ids = tx(() => qs.map((q) => insertQuestion({
    ...q,
    subject: s.name,
    exam_code: examCode,
    difficulty: difficulty === 'mixed' ? q.difficulty : difficulty,
    options: JSON.stringify(q.options),
    diagram: q.diagram ? JSON.stringify(q.diagram) : null,
    status: autoApprove ? 'approved' : 'pending',
  }, 'gemini')));
  // The meter rows of this request carry the number of questions it added (on the last row of the run).
  const last = get("SELECT id FROM ai_gen_usage WHERE kind = 'question_generation' AND exam_code = ? AND subject = ? ORDER BY id DESC LIMIT 1", examCode, s.name);
  if (last && ids.length) run('UPDATE ai_gen_usage SET questions = questions + ? WHERE id = ?', ids.length, last.id);
  res.json({ requested: count, generated: ids.length, rejected: rejected.length, ids });
});

// ---------------- question paper ----------------
router.get('/tests/:id/paper', (req, res) => {
  const t = loadTest(req.params.id);
  const sections = sectionsWithPaper(t.id).map((s) => ({
    ...s,
    questions: all(`SELECT q.* FROM test_questions tq JOIN questions q ON q.id = tq.question_id
                    WHERE tq.section_id = ? ORDER BY tq.sort`, s.id).map(parseQ),
  }));
  res.json({ test: publicTest(t), sections });
});

// Pull approved questions from the bank into the paper. Questions not yet used in any other
// paper are preferred so repeated sittings get fresh questions.
// Allowed after candidates have started (the exam section re-pulls and sets the paper): each attempt keeps its own
// copy of the questions, so only candidates who start after the re-pull get the new paper.
router.post('/tests/:id/paper/build', (req, res) => {
  const t = loadTest(req.params.id);
  const onlySection = req.body.section_id ? Number(req.body.section_id) : null;
  const report = tx(() => sectionsWithPaper(t.id).filter((s) => !onlySection || s.id === onlySection).map((s) => {
    run('DELETE FROM test_questions WHERE section_id = ?', s.id);
    const { qids } = pickQuestions(t, s, { preferUnused: true });
    // A live one-paper exam must never be left with a short section (nobody could start): keep the old paper instead.
    if (qids.length < s.question_count && t.selection_mode === 'fixed' && t.status === 'live') {
      fail(409, `Not enough approved questions in ${s.name} (${qids.length}/${s.question_count}). The current paper is kept.`);
    }
    qids.forEach((qid, i) => run('INSERT INTO test_questions (test_id, section_id, question_id, sort) VALUES (?, ?, ?, ?)', t.id, s.id, qid, i));
    return { section: s.name, required: s.question_count, pulled: qids.length };
  }));
  if (hasAttempts(t.id)) {
    logTestAction(req, 'paper_repull', t.id, onlySection ? `Re-pulled section ${report.map((r) => r.section).join(', ')}` : 'Rebuilt the entire paper');
  }
  res.json({ report });
});

router.delete('/tests/:id/paper/:qid', (req, res) => {
  const t = loadTest(req.params.id);
  if (hasAttempts(t.id)) fail(409, 'The paper is locked.');
  run('DELETE FROM test_questions WHERE test_id = ? AND question_id = ?', t.id, v.int(req.params.qid, 'id', { min: 1 }));
  res.json({ ok: true });
});

// ---------------- students & results ----------------
// Students of one exam. ?spot=0|1 keeps only the original list / the spot hall tickets. With ?page=N the answer is one
// page ({ rows, total, page, per, counts }) so an exam of 20,000+ candidates opens quickly; ?q= searches application
// no., hall ticket no., name, mobile and email (an exact application number comes first). Without ?page: every row.
const STUDENT_COLS = `s.id, s.full_name, s.address, s.email, s.mobile, s.parent_mobile, s.created_at, s.reg_ip, s.listed,
      s.crm_id, s.application_no, s.hall_ticket_no, s.spot, s.taxonomy, s.payment_at, s.revoked, s.face_status, s.face_tries, s.photo_file IS NOT NULL AS has_photo, s.face_file IS NOT NULL AS has_face_photo,
      s.exam_date, s.exam_slot, s.centre, s.state, s.district,
      a.id AS attempt_id, a.status AS attempt_status, a.started_at, a.submitted_at, a.score, a.violations, a.camera,
      (SELECT COUNT(*) FROM admin_actions x WHERE x.student_id = s.id AND x.action = 'retake') AS retakes`;
router.get('/tests/:id/students', (req, res) => {
  const t = loadTest(req.params.id);
  finalizeExpired(t.id);
  const base = ['s.test_id = ?'], args = [t.id];
  if (req.query.spot === '0' || req.query.spot === '1') { base.push('s.spot = ?'); args.push(Number(req.query.spot)); }
  if (req.query.page === undefined) {
    return res.json(all(`SELECT ${STUDENT_COLS} FROM students s LEFT JOIN attempts a ON a.student_id = s.id WHERE ${base.join(' AND ')} ORDER BY s.id DESC`, ...args));
  }
  const per = Math.min(200, Math.max(10, Number(req.query.per) || 50));
  const q = String(req.query.q || '').trim().slice(0, 60);
  const conds = [...base], qargs = [...args];
  let order = 's.id DESC';
  const firstArgs = [];
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const noSpace = q.replace(/\s+/g, '').toUpperCase();
    conds.push(`(s.application_no LIKE ? ESCAPE '\\' OR s.hall_ticket_no LIKE ? ESCAPE '\\' OR s.full_name LIKE ? ESCAPE '\\' OR s.mobile LIKE ? ESCAPE '\\' OR s.email LIKE ? ESCAPE '\\')`);
    qargs.push(`%${noSpace.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, `%${noSpace.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, like, like, like);
    order = '(s.application_no = ? OR s.hall_ticket_no = ?) DESC, s.id DESC';
    firstArgs.push(noSpace, noSpace);
  }
  const where = conds.join(' AND ');
  const total = get(`SELECT COUNT(*) n FROM students s WHERE ${where}`, ...qargs).n;
  const pages = Math.max(1, Math.ceil(total / per));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(req.query.page)) || 1));
  const rows = all(`SELECT ${STUDENT_COLS} FROM students s LEFT JOIN attempts a ON a.student_id = s.id WHERE ${where}
    ORDER BY ${order} LIMIT ? OFFSET ?`, ...qargs, ...firstArgs, per, (page - 1) * per);
  const c = get(`SELECT COUNT(*) total, COALESCE(SUM(s.listed), 0) listed, COALESCE(SUM(s.listed = 1 AND s.reg_ip IS NULL), 0) waiting
    FROM students s WHERE ${base.join(' AND ')}`, ...args);
  const spot = get('SELECT COUNT(*) n FROM students WHERE test_id = ? AND spot = 1', t.id).n;
  res.json({ rows, total, page, pages, per, q, counts: { ...c, spot } });
});

// Schedule of one exam (dates / slots / centres from the uploaded list) and what happened each day.
router.get('/tests/:id/schedule', (req, res) => {
  const t = loadTest(req.params.id);
  finalizeExpired(t.id);
  const daily = reportRows().filter((r) => r.test_id === t.id).sort((x, y) => (x.day < y.day ? 1 : -1))
    .map((r) => ({ ...r, avg_score: r.avg_score === null ? null : r2(r.avg_score), ai_per_student_inr: r.ai_students ? r2(r.ai_inr / r.ai_students) : 0 }));
  res.json({ today: sched.istToday(), date_gate: !!t.date_gate, has_schedule: sched.hasSchedule(t.id), schedule: sched.scheduleOf(t.id), daily });
});

// Candidates of one schedule cell (date, slot, centre); '-' = not given. Excel with ?format=xlsx.
router.get('/tests/:id/schedule/candidates', (req, res) => {
  const t = loadTest(req.params.id);
  const q = (k) => String(req.query[k] ?? '');
  const conds = ['s.test_id = ?', 's.revoked = 0'];
  const args = [t.id];
  for (const [k, col] of [['day', 's.exam_date'], ['slot', "COALESCE(NULLIF(s.exam_slot, ''), '')"], ['centre', "COALESCE(NULLIF(s.centre, ''), '')"]]) {
    if (req.query[k] === undefined) continue;
    if (k === 'day' && (q(k) === '' || q(k) === '-')) { conds.push('s.exam_date IS NULL'); continue; }
    if (k === 'day') isDay(q(k));
    conds.push(`${col} = ?`); args.push(q(k) === '-' ? '' : q(k).slice(0, 200));
  }
  const now = new Date().toISOString();
  const rows = all(`SELECT s.id, s.full_name, s.application_no, s.hall_ticket_no, s.email, s.mobile, s.spot, s.reg_ip IS NOT NULL registered, s.exam_date, s.exam_slot,
      s.centre, s.state, s.district, s.city, s.college, s.manager, a.status, a.started_at, a.submitted_at, a.score, a.correct, a.wrong, a.unanswered, a.violations,
      a.submit_reason, a.camera, a.deadline_at FROM students s LEFT JOIN attempts a ON a.student_id = s.id
    WHERE ${conds.join(' AND ')} ORDER BY a.score DESC, s.full_name`, ...args)
    .map((r) => ({ ...r, email: shownEmail(r.email).startsWith('list:') ? '' : shownEmail(r.email),
      state_now: r.status === 'submitted' ? 'Submitted' : r.status === 'in_progress' ? (r.deadline_at > now ? 'Writing' : 'Time over') : r.registered ? 'Registered, not started'
        : r.exam_date && r.exam_date < sched.istToday() ? 'Absent' : 'Not registered yet' }));
  if (req.query.format === 'xlsx') {
    return sendCsv(res, `${t.exam_code}_${t.name}_${q('day') || 'all'}_candidates.csv`,
      ['Name', 'Application No', 'Hall Ticket No', 'Type', 'Exam date', 'Slot', 'Centre', 'State', 'District', 'City', 'College', 'Manager', 'Status', 'Score', 'Correct', 'Wrong', 'Unanswered', 'Violations', 'Submitted by', 'Camera', 'Started (IST)', 'Submitted (IST)'],
      rows.map((r) => [r.full_name, r.application_no || '', r.hall_ticket_no || '', r.spot ? 'Spot' : 'List', r.exam_date || '', r.exam_slot || '', r.centre || '', r.state || '', r.district || '', r.city || '',
        r.college || '', r.manager || '', r.state_now, r.score, r.correct, r.wrong, r.unanswered, r.violations, r.submit_reason || '', r.status ? (r.camera === 'none' ? 'no camera' : r.camera === 'lost' ? 'camera lost' : 'camera') : '',
        istTime(r.started_at), istTime(r.submitted_at)]));
  }
  res.json({ rows });
});

// Live counts for the test's Dashboard tab: on the list, registered, started, writing now, submitted, with / without
// the camera, retakes given, and the spot hall tickets (issued, used, still free). Each uploaded list is counted on its own.
const SPOT_NAME = 'Spot candidate';
router.get('/tests/:id/dashboard', (req, res) => {
  const t = loadTest(req.params.id);
  finalizeExpired(t.id);
  const now = new Date().toISOString();
  const counts = (spot) => {
    const r = get(`SELECT COUNT(*) total, COALESCE(SUM(s.listed = 1), 0) on_list, COALESCE(SUM(s.reg_ip IS NOT NULL), 0) registered,
        COALESCE(SUM(a.id IS NOT NULL), 0) started, COALESCE(SUM(a.status = 'in_progress' AND a.deadline_at > ?), 0) writing,
        COALESCE(SUM(a.status = 'submitted'), 0) submitted,
        COALESCE(SUM(a.id IS NOT NULL AND a.camera IS NULL), 0) cam_on, COALESCE(SUM(a.camera = 'none'), 0) cam_none, COALESCE(SUM(a.camera = 'lost'), 0) cam_lost,
        COALESCE(SUM(a.status = 'in_progress' AND a.deadline_at > ? AND a.camera IS NULL), 0) writing_cam_on,
        COALESCE(SUM(a.status = 'in_progress' AND a.deadline_at > ? AND a.camera IS NOT NULL), 0) writing_cam_off
      FROM students s LEFT JOIN attempts a ON a.student_id = s.id WHERE s.test_id = ? AND s.revoked = 0 AND s.spot = ?`, now, now, now, t.id, spot ? 1 : 0);
    return { ...r, not_registered: r.total - r.registered, registered_not_started: r.registered - r.started };
  };
  // Uploaded lists: rows of one upload share (nearly) the same created_at; uploads more than 10 minutes apart are separate.
  const batches = [];
  for (const g of all(`SELECT substr(s.created_at, 1, 16) m, COUNT(*) n, COALESCE(SUM(s.reg_ip IS NOT NULL), 0) registered,
      COALESCE(SUM(a.id IS NOT NULL), 0) started, COALESCE(SUM(a.status = 'in_progress' AND a.deadline_at > ?), 0) writing,
      COALESCE(SUM(a.status = 'submitted'), 0) submitted
    FROM students s LEFT JOIN attempts a ON a.student_id = s.id WHERE s.test_id = ? AND s.listed = 1 AND s.spot = 0 AND s.revoked = 0
    GROUP BY m ORDER BY m`, now, t.id)) {
    const at = `${g.m.replace(' ', 'T')}:00.000Z`;
    const last = batches[batches.length - 1];
    if (last && Date.parse(at) - Date.parse(last.last_at) <= 10 * 60000) {
      for (const k of ['n', 'registered', 'started', 'writing', 'submitted']) last[k] += g[k];
      last.last_at = at;
    } else batches.push({ uploaded_at: at, last_at: at, n: g.n, registered: g.registered, started: g.started, writing: g.writing, submitted: g.submitted });
  }
  const direct = get(`SELECT COUNT(*) n, COALESCE(SUM(a.id IS NOT NULL), 0) started, COALESCE(SUM(a.status = 'submitted'), 0) submitted
    FROM students s LEFT JOIN attempts a ON a.student_id = s.id WHERE s.test_id = ? AND s.listed = 0 AND s.spot = 0 AND s.revoked = 0`, t.id);
  const actions = all('SELECT at, admin, action, student_name, detail FROM admin_actions WHERE test_id = ? ORDER BY id DESC LIMIT 100', t.id);
  res.json({
    now, test: { id: t.id, name: t.name, status: t.status, start_at: t.start_at, end_at: t.end_at, proctor_mode: t.proctor_mode, registration_mode: t.registration_mode },
    window: testWindowState(t),
    students: counts(false), spot: counts(true),
    spot_free: get('SELECT COUNT(*) n FROM students WHERE test_id = ? AND spot = 1 AND revoked = 0 AND reg_ip IS NULL', t.id).n,
    revoked: get('SELECT COUNT(*) n FROM students WHERE test_id = ? AND revoked = 1', t.id).n,
    batches, direct,
    retakes: get("SELECT COUNT(*) n FROM admin_actions WHERE test_id = ? AND action = 'retake'", t.id).n,
    ended_by_staff: get("SELECT COUNT(*) n FROM admin_actions WHERE test_id = ? AND action = 'end_exam'", t.id).n,
    actions,
  });
});

// Spot hall tickets come from the admissions office as an Excel sheet (APPL NO, HT NO; other columns are ignored).
// Each becomes a listed candidate named "Spot candidate" (spot = 1) who takes the name typed at registration, and the
// application number goes on the allowed list. Numbers already in this exam are skipped, so uploading again is safe.
router.post('/tests/:id/spot/import', (req, res) => {
  const t = loadTest(req.params.id);
  if (t.registration_mode !== 'hallticket') fail(400, 'Spot hall tickets are for exams that register with application + hall ticket numbers');
  const { idx, rows } = parseStudentList(req.body || {});
  if (idx.application_no === undefined || idx.hall_ticket_no === undefined) fail(400, 'The header row needs an application number column (e.g. "APPL NO") and a hall ticket column (e.g. "HT NO")');
  if (rows.length > 20000) fail(400, 'Upload at most 20,000 spot hall tickets at a time');
  const cell = (r, k) => String(r.c[idx[k]] ?? '').replace(/\s+/g, '').toUpperCase();
  let added = 0;
  const skipped = [];
  tx(() => {
    const cur = get('SELECT app_allowlist FROM tests WHERE id = ?', t.id).app_allowlist;
    const list = cur ? cur.split('\n') : [];
    const have = new Set(list);
    const seen = new Set();
    for (const r of rows) {
      const app = cell(r, 'application_no');
      const ht = cell(r, 'hall_ticket_no');
      if (!app && !ht) continue; // blank line
      const why = !APP_NO_RE.test(app) ? `application number "${app.slice(0, 30)}" is not valid`
        : !APP_NO_RE.test(ht) ? `hall ticket number "${ht.slice(0, 30)}" is not valid`
          : seen.has(app) ? 'appears twice in the file'
            : get('SELECT 1 FROM students WHERE test_id = ? AND application_no = ?', t.id, app) ? 'already in this exam'
              : get('SELECT 1 FROM students WHERE test_id = ? AND hall_ticket_no = ?', t.id, ht) ? `hall ticket ${ht} is already used in this exam` : null;
      seen.add(app);
      if (why) { skipped.push({ line: r.line, key: app, reason: why }); continue; }
      run(`INSERT INTO students (test_id, full_name, address, email, mobile, parent_mobile, application_no, hall_ticket_no, reg_ip, listed, spot)
           VALUES (?, ?, '', ?, '', '', ?, ?, NULL, 1, 1)`, t.id, SPOT_NAME, `list:${app}`, app, ht);
      // An empty allowed list lets every number in, so it is only extended when the exam already uses one.
      if (list.length && !have.has(app)) { list.push(app); have.add(app); }
      added++;
    }
    if (added && list.length) run('UPDATE tests SET app_allowlist = ? WHERE id = ?', list.join('\n'), t.id);
  });
  res.json({ added, skipped: skipped.slice(0, 200), skipped_count: skipped.length, rows: rows.length,
    free: get('SELECT COUNT(*) n FROM students WHERE test_id = ? AND spot = 1 AND revoked = 0 AND reg_ip IS NULL', t.id).n });
});

// Spot hall tickets for printing: ?free=1 lists only those not used yet.
router.get('/tests/:id/spot.csv', (req, res) => {
  const t = loadTest(req.params.id);
  const free = req.query.free === '1';
  const rows = all(`SELECT s.*, a.status AS attempt_status, a.camera FROM students s LEFT JOIN attempts a ON a.student_id = s.id
      WHERE s.test_id = ? AND s.spot = 1${free ? ' AND s.reg_ip IS NULL' : ''} ORDER BY s.application_no`, t.id)
    .map((s, i) => [i + 1, s.application_no || '', s.hall_ticket_no || '', s.reg_ip ? s.full_name : '', s.reg_ip ? shownEmail(s.email) : '', s.reg_ip ? s.mobile : '',
      !s.reg_ip ? 'not used' : s.attempt_status || 'registered, not started', s.attempt_status ? (s.camera === 'none' ? 'no camera' : s.camera === 'lost' ? 'camera lost' : 'camera') : '']);
  sendCsv(res, `${t.exam_code}_${t.name}_spot${free ? '_free' : ''}.csv`, ['S.No', 'Application No', 'Hall Ticket No', 'Name', 'Email', 'Mobile', 'Status', 'Camera'], rows);
});

router.delete('/students/:id', (req, res) => {
  run('DELETE FROM students WHERE id = ?', v.int(req.params.id, 'id', { min: 1 }));
  res.json({ ok: true });
});

// Lets a candidate retake (e.g. after a genuine technical failure). Previous answers are discarded.
router.post('/attempts/:id/reset', (req, res) => {
  const a = get('SELECT * FROM attempts WHERE id = ?', v.int(req.params.id, 'id', { min: 1 })) || fail(404, 'Attempt not found');
  logAction(req, 'retake', a, `was ${a.status}${a.submit_reason ? ` (${a.submit_reason})` : ''}${req.body && req.body.reason ? `: ${req.body.reason}` : ''}`);
  run('DELETE FROM attempts WHERE id = ?', a.id);
  run('UPDATE students SET session_id = NULL WHERE id = ?', a.student_id);
  res.json({ ok: true });
});

router.post('/attempts/:id/submit', (req, res) => {
  const a = get('SELECT * FROM attempts WHERE id = ?', v.int(req.params.id, 'id', { min: 1 })) || fail(404, 'Attempt not found');
  if (a.status !== 'submitted') logAction(req, 'end_exam', a, req.body && req.body.reason);
  finalize(a.id, 'admin_forced');
  res.json({ ok: true });
});

// ---------------- Edmission CRM ----------------
router.get('/crm', (req, res) => {
  const c = crm.partnerConfig();
  const smtp = mailer.smtpConfig();
  const count = (w) => get(`SELECT COUNT(*) c FROM crm_outbox WHERE ${w}`).c;
  res.json({
    configured: !!c.keyHash, key_hint: c.keyHint, key_created: c.createdAt, ips: c.ips.join('\n'), webhook: c.webhook,
    base_url: crm.baseUrl(req) + '/api/v1/partner',
    smtp: { host: smtp.host, port: smtp.port, user: smtp.user, from: smtp.from, pass_set: !!smtp.pass },
    sms_set: !!mailer.smsConfig().url,
    channels: mailer.channels(),
    outbox: { pending: count('sent_at IS NULL AND failed = 0'), sent: count('sent_at IS NOT NULL'), failed: count('failed = 1') },
    failures: all('SELECT id, event, crm_id, tries, last_error, created_at FROM crm_outbox WHERE failed = 1 OR (sent_at IS NULL AND tries > 0) ORDER BY id DESC LIMIT 20'),
    log: all('SELECT at, method, path, status, ip, error FROM crm_log ORDER BY id DESC LIMIT 50'),
  });
});

router.put('/crm', (req, res) => {
  const b = req.body;
  if (b.ips !== undefined) {
    const ips = String(b.ips || '').split(/[\s,]+/).filter(Boolean);
    if (ips.some((ip) => !/^[0-9a-f:.]{3,45}$/i.test(ip))) fail(400, 'Allowed IPs: one IP address per line');
    crm.setSetting('partner_ips', ips.join(','));
  }
  if (b.webhook !== undefined) {
    const u = String(b.webhook || '').trim();
    if (u && !/^https:\/\/[^\s]+$/i.test(u) && !(process.env.NODE_ENV !== 'production' && /^http:\/\/[^\s]+$/i.test(u))) fail(400, 'Webhook URL must start with https://');
    crm.setSetting('partner_webhook', u ? encrypt(u) : '');
  }
  if (b.smtp) {
    const m = b.smtp;
    crm.setSetting('smtp_host', v.str(m.host, 'SMTP host', { required: false, max: 200 }));
    crm.setSetting('smtp_port', m.port ? String(v.int(m.port, 'SMTP port', { min: 1, max: 65535 })) : '');
    crm.setSetting('smtp_user', v.str(m.user, 'SMTP user', { required: false, max: 200 }));
    crm.setSetting('smtp_from', v.str(m.from, 'From address', { required: false, max: 200 }));
    if (m.pass) crm.setSetting('smtp_pass', encrypt(String(m.pass)));
  }
  if (b.sms_url !== undefined) {
    const u = String(b.sms_url || '').trim();
    if (u && (!/^https?:\/\/\S+$/i.test(u) || !u.includes('{mobile}'))) fail(400, 'SMS gateway URL must be http(s) and contain {mobile} and {message} or {otp}');
    crm.setSetting('sms_url', u ? encrypt(u) : '');
  }
  res.json({ ok: true });
});

// New API key + signing secret (shown once). The old key stops working at once.
router.post('/crm/credentials', (req, res) => res.json(crm.rotateCredentials()));

router.post('/crm/webhook-test', async (req, res) => {
  try { await crm.testWebhook(); } catch (e) { fail(422, `Webhook test failed: ${e.message}`); }
  res.json({ ok: true });
});

router.post('/crm/email-test', async (req, res) => {
  const to = v.email(req.body.to);
  if (!mailer.channels().email) fail(400, 'Save the SMTP settings first');
  try { await mailer.sendEmail(to, 'KL exam portal: test email', 'This is a test of the login-code email for CRM candidates.'); } catch (e) { fail(422, `Email failed: ${e.message}`); }
  res.json({ ok: true });
});

router.post('/crm/outbox/retry', (req, res) => {
  const r = run("UPDATE crm_outbox SET failed = 0, next_at = ? WHERE sent_at IS NULL", new Date().toISOString());
  crm.flushOutbox().catch(() => {});
  res.json({ ok: true, requeued: Number(r.changes) });
});

router.get('/tests/:id/crm', (req, res) => {
  const t = loadTest(req.params.id);
  const count = (w) => get(`SELECT COUNT(*) c FROM crm_outbox WHERE test_id = ? AND ${w}`, t.id).c;
  const st = (w) => get(`SELECT COUNT(*) c FROM students WHERE test_id = ? AND crm_id IS NOT NULL AND ${w}`, t.id).c;
  res.json({
    published_at: t.results_published_at,
    candidates: st('1'), revoked: st('revoked = 1'), face: { passed: st("face_status = 'passed'"), review: st("face_status = 'review'"), failed: st("face_status = 'failed'") },
    outbox: { pending: count('sent_at IS NULL AND failed = 0'), sent: count('sent_at IS NOT NULL'), failed: count('failed = 1') },
  });
});

// Sends every CRM candidate's marks (or 'absent') to the CRM webhook. Allowed once the exam window is over or the
// test is closed; publishing again re-sends the marks (e.g. after a correction).
router.post('/tests/:id/crm/publish', (req, res) => {
  const t = loadTest(req.params.id);
  if (t.registration_mode !== 'crm') fail(400, 'This is not a CRM exam');
  const over = t.status === 'closed' || testWindowState(t) === 'ended';
  if (!over) fail(409, 'Close the test (or wait for the exam window to end) before publishing results');
  finalizeExpired(t.id);
  const n = crm.publishResults(t);
  crm.flushOutbox().catch(() => {});
  res.json({ ok: true, queued: n });
});

router.get('/students/:id/photo', (req, res) => {
  const st = get('SELECT photo_file, face_file FROM students WHERE id = ?', v.int(req.params.id, 'id', { min: 1 })) || fail(404, 'Student not found');
  const abs = req.query.live ? st.face_file && proctor.fileFor(st.face_file) : crm.photoPath(st.photo_file);
  if (!abs) fail(404, 'No photo');
  res.set('Cache-Control', 'private, max-age=600');
  res.sendFile(abs);
});

// ---------------- AI proctoring report ----------------
// Rupees at the dollar rate of the IST day the money was spent (server/fx.js).
const inr = (usd, day) => fx.inrOn(usd, day || fx.istDay());
const proctorSummary = (a) => ({
  flags: a.proctor_flags, high: a.proctor_high, risk: proctor.risk(a),
  ai_calls: a.ai_calls, tokens_in: a.ai_tokens_in, tokens_out: a.ai_tokens_out, cost_usd: a.ai_cost_usd, cost_inr: inr(a.ai_cost_usd, fx.dayOf(a.started_at)),
});

router.get('/tests/:id/proctoring', (req, res) => {
  const t = loadTest(req.params.id);
  const rows = all(`SELECT a.*, s.full_name, s.email, s.mobile FROM attempts a JOIN students s ON s.id = a.student_id
    WHERE a.test_id = ? ORDER BY a.proctor_high DESC, a.proctor_flags DESC, a.id`, t.id).map((a) => ({
    attempt_id: a.id, student_id: a.student_id, full_name: a.full_name, contact: shownEmail(a.email) || a.mobile, status: a.status,
    started_at: a.started_at, submitted_at: a.submitted_at, camera: a.camera, ...proctorSummary(a),
  }));
  const usd = rows.reduce((m, r) => m + r.cost_usd, 0);
  const rupees = Math.round(rows.reduce((m, r) => m + r.cost_inr, 0) * 100) / 100;
  res.json({
    proctor_mode: t.proctor_mode, model: proctor.MODEL, usd_inr: fx.today().usd_inr, ai: proctor.status(),
    totals: {
      candidates: rows.length, high: rows.filter((r) => r.risk === 'high').length, medium: rows.filter((r) => r.risk === 'medium').length,
      ai_calls: rows.reduce((m, r) => m + r.ai_calls, 0), cost_usd: usd, cost_inr: rupees,
      tokens_in: rows.reduce((m, r) => m + r.tokens_in, 0), tokens_out: rows.reduce((m, r) => m + r.tokens_out, 0),
      per_candidate_inr: rows.length ? Math.round((rupees / rows.length) * 100) / 100 : 0,
    },
    rows,
  });
});

// AI usage ledger: everything spent on Gemini proctoring, per exam and per day (IST).
// Exam-portal traffic per candidate (for the live monitor's bandwidth view).
router.get('/traffic', (req, res) => res.json(require('../traffic').report()));

router.get('/ai-usage', (req, res) => {
  const r2 = (n) => Math.round(n * 100) / 100;
  // Rupees per exam = each day's spend at that day's rate.
  const testInr = new Map();
  for (const x of all(`SELECT test_id, date(datetime(at), '+330 minutes') day, SUM(cost_usd) usd FROM ai_usage GROUP BY test_id, day`)) {
    testInr.set(x.test_id, (testInr.get(x.test_id) || 0) + inr(x.usd, x.day));
  }
  const perTest = all(`SELECT u.test_id, t.name, t.exam_code, COUNT(DISTINCT u.attempt_id) students, COUNT(*) calls,
      SUM(u.tokens_in) tokens_in, SUM(u.tokens_out) tokens_out, SUM(u.cost_usd) cost_usd, MIN(u.at) first_at, MAX(u.at) last_at
    FROM ai_usage u LEFT JOIN tests t ON t.id = u.test_id GROUP BY u.test_id ORDER BY MAX(u.at) DESC`)
    .map((r) => {
      const rupees = r2(testInr.get(r.test_id) || 0);
      return { ...r, cost_inr: rupees, per_student_inr: r.students ? r2(rupees / r.students) : 0,
        per_call_tokens: r.calls ? Math.round((r.tokens_in + r.tokens_out) / r.calls) : 0 };
    });
  const perDay = all(`SELECT date(datetime(u.at), '+330 minutes') day, COUNT(DISTINCT u.attempt_id) students, COUNT(*) calls,
      SUM(u.tokens_in) tokens_in, SUM(u.tokens_out) tokens_out, SUM(u.cost_usd) cost_usd FROM ai_usage u GROUP BY day ORDER BY day DESC`)
    .map((r) => ({ ...r, usd_inr: fx.rateOn(r.day), cost_inr: inr(r.cost_usd, r.day), per_student_inr: r.students ? r2(inr(r.cost_usd, r.day) / r.students) : 0 }));
  const tot = get('SELECT COUNT(*) calls, COALESCE(SUM(tokens_in), 0) tokens_in, COALESCE(SUM(tokens_out), 0) tokens_out, COALESCE(SUM(cost_usd), 0) cost_usd FROM ai_usage');
  const fxNow = fx.today();
  // Question bank and other Gemini work (not proctoring), from the generation meter.
  const KIND = { question_generation: 'Question generation', difficulty_labels: 'Difficulty labels', syllabus: 'Syllabus drafts', connection_test: 'Connection test' };
  const genRows = all(`SELECT date(datetime(at), '+330 minutes') day, kind, exam_code, subject, model, COUNT(*) calls, SUM(tokens_in) tokens_in, SUM(tokens_out) tokens_out,
      SUM(cost_usd) cost_usd, SUM(questions) questions FROM ai_gen_usage GROUP BY day, kind, exam_code, subject, model ORDER BY day DESC, kind, exam_code, subject`)
    .map((x) => ({ ...x, kind_label: KIND[x.kind] || x.kind, cost_inr: inr(x.cost_usd, x.day), per_question_inr: x.questions ? r2(inr(x.cost_usd, x.day) / x.questions) : null }));
  const genTot = genRows.reduce((m, x) => ({ calls: m.calls + x.calls, tokens_in: m.tokens_in + x.tokens_in, tokens_out: m.tokens_out + x.tokens_out,
    cost_inr: r2(m.cost_inr + x.cost_inr), questions: m.questions + x.questions }), { calls: 0, tokens_in: 0, tokens_out: 0, cost_inr: 0, questions: 0 });
  const [pin, pout] = gemini.pricePerM(gemini.getConfig().model);
  res.json({ model: proctor.MODEL, usd_inr: fxNow.usd_inr, fx: fxNow,
    totals: { ...tot, cost_inr: r2(perDay.reduce((m, d) => m + d.cost_inr, 0)) }, per_test: perTest, per_day: perDay,
    generation: { model: gemini.getConfig().model, price_in: pin, price_out: pout, totals: genTot, rows: genRows } });
});

// Per-student ledger for one exam (CSV), including students whose attempt was later reset.
router.get('/tests/:id/ai-usage.csv', (req, res) => {
  const t = loadTest(req.params.id);
  const rows = all(`SELECT attempt_id, student_name, COUNT(*) calls, SUM(tokens_in) tin, SUM(tokens_out) tout, SUM(cost_usd) usd,
      MIN(at) first_at, MAX(at) last_at FROM ai_usage WHERE test_id = ? GROUP BY attempt_id ORDER BY attempt_id`, t.id)
    .map((r) => [r.attempt_id, r.student_name, r.calls, r.tin, r.tout, r.tin + r.tout, r.usd.toFixed(6), inr(r.usd, fx.dayOf(r.first_at)), r.first_at, r.last_at]);
  sendCsv(res, `${t.exam_code}_${t.name}_ai_usage.csv`,
    ['Attempt', 'Student', 'AI checks', 'Input tokens', 'Output tokens', 'Total tokens', 'Cost (USD)', 'Cost (INR)', 'First check', 'Last check'], rows);
});

router.get('/attempts/:id/proctor', (req, res) => {
  const a = get('SELECT * FROM attempts WHERE id = ?', v.int(req.params.id, 'id', { min: 1 })) || fail(404, 'Attempt not found');
  const s = get('SELECT full_name, email, mobile FROM students WHERE id = ?', a.student_id);
  const t = get('SELECT name, exam_code FROM tests WHERE id = ?', a.test_id);
  const events = all('SELECT id, at, source, kind, severity, detail, file FROM proctor_events WHERE attempt_id = ? ORDER BY id', a.id)
    .map((e) => ({ ...e, label: (proctor.KINDS[e.kind] || [1, e.kind])[1], file: e.file ? (/\.(webm|m4a)$/.test(e.file) ? 'audio' : 'image') : null }));
  res.json({
    student: { full_name: s.full_name, contact: shownEmail(s.email) || s.mobile },
    test: t,
    attempt: { id: a.id, status: a.status, started_at: a.started_at, submitted_at: a.submitted_at, submit_reason: a.submit_reason, violations: a.violations, violation_log: JSON.parse(a.violation_log),
      away_total_sec: Math.round((a.away_total_ms || 0) / 1000), away_max_sec: Math.round((a.away_max_ms || 0) / 1000) },
    summary: proctorSummary(a),
    events,
  });
});

// Evidence files are only reachable through the admin session (never public URLs).
router.get('/proctor/file/:eventId', (req, res) => {
  const e = get('SELECT file FROM proctor_events WHERE id = ?', v.int(req.params.eventId, 'id', { min: 1 }));
  const abs = e && e.file && proctor.fileFor(e.file);
  if (!abs) fail(404, 'File not found');
  res.set('Cache-Control', 'private, max-age=3600');
  res.sendFile(abs);
});

// ---------------- Live Watch (invigilators) ----------------
// Live online-proctored exams that are not hidden, with how many candidates are writing now.
router.get('/watch/exams', (req, res) => {
  finalizeExpired();
  const now = new Date().toISOString();
  res.json(all(`SELECT t.id, t.name, t.exam_code, t.start_at, t.end_at, t.proctor_mode,
      (SELECT COUNT(*) FROM attempts a WHERE a.test_id = t.id AND a.status = 'in_progress' AND a.deadline_at > ?) AS writing,
      (SELECT COUNT(*) FROM attempts a WHERE a.test_id = t.id AND a.status = 'submitted') AS submitted
    FROM tests t WHERE t.status = 'live' AND t.hidden = 0 AND t.proctor_mode IN ('ai', 'browser')${req.admin.role === 'proctor' ? ` AND ${INVIGILATED}` : ''}
    ORDER BY t.exam_code, t.id`, now)
    .filter((t) => testWindowState(t) !== 'ended'));
});
// Candidates writing one exam now, newest camera frame time, findings so far.
router.get('/tests/:id/watch', (req, res) => {
  const t = loadTest(req.params.id);
  finalizeExpired(t.id);
  // Writing now, plus those who finished in the last hour (so an invigilator can still give a retake).
  const rows = all(`SELECT a.*, s.full_name, s.email, s.mobile, s.application_no, s.hall_ticket_no, s.spot FROM attempts a JOIN students s ON s.id = a.student_id
    WHERE a.test_id = ? AND ((a.status = 'in_progress' AND a.deadline_at > ?) OR (a.status = 'submitted' AND a.submitted_at > ?))
    ORDER BY a.proctor_high DESC, a.proctor_flags DESC, s.full_name`, t.id, new Date().toISOString(), new Date(Date.now() - 3600e3).toISOString())
    .map((a) => {
      const f = proctor.latest(a.id);
      return {
        attempt_id: a.id, student_id: a.student_id, full_name: a.full_name, contact: shownEmail(a.email) || a.mobile,
        application_no: a.application_no || (String(a.email).startsWith('app:') ? a.email.slice(4) : null), hall_ticket_no: a.hall_ticket_no,
        started_at: a.started_at, deadline_at: a.deadline_at, camera: a.camera, violations: a.violations, spot: !!a.spot,
        status: a.status, submitted_at: a.submitted_at, submit_reason: a.submit_reason,
        flags: a.proctor_flags, high: a.proctor_high, risk: proctor.risk(a), frame_at: f ? new Date(f.at).toISOString() : null,
      };
    });
  res.json({ test: { id: t.id, name: t.name, exam_code: t.exam_code, proctor_mode: t.proctor_mode }, now: new Date().toISOString(), rows });
});
// Newest camera frame of a candidate (from memory; after a server restart, the last photo on file).
router.get('/attempts/:id/live.jpg', (req, res) => {
  const id = v.int(req.params.id, 'id', { min: 1 });
  res.set('Cache-Control', 'private, no-store');
  const f = proctor.latest(id);
  if (f) {
    res.set('X-Frame-At', new Date(f.at).toISOString());
    return res.type('jpeg').send(f.jpeg);
  }
  const e = get("SELECT file FROM proctor_events WHERE attempt_id = ? AND file LIKE '%.jpg' ORDER BY id DESC LIMIT 1", id);
  const abs = e && proctor.fileFor(e.file);
  if (!abs) fail(404, 'No photo yet');
  res.sendFile(abs);
});

router.get('/tests/:id/results', (req, res) => {
  const t = loadTest(req.params.id);
  finalizeExpired(t.id);
  const rows = rankings(t.id).map((r) => ({
    attempt_id: r.id, rank: r.rank, full_name: r.full_name, email: r.email, mobile: r.mobile, parent_mobile: r.parent_mobile,
    score: r.score, correct: r.correct, wrong: r.wrong, unanswered: r.unanswered, violations: r.violations,
    time_taken_sec: r.time_taken_sec, submitted_at: r.submitted_at, submit_reason: r.submit_reason,
    sections: JSON.parse(r.section_scores || '[]'),
  }));
  const max = sectionsWithPaper(t.id).reduce((m, s) => m + s.question_count, 0) * t.marks_correct;
  res.json({ test: publicTest(t), max_score: max, results: rows });
});

router.get('/attempts/:id', (req, res) => {
  const a = get('SELECT * FROM attempts WHERE id = ?', v.int(req.params.id, 'id', { min: 1 })) || fail(404, 'Attempt not found');
  const s = get('SELECT * FROM students WHERE id = ?', a.student_id);
  const order = JSON.parse(a.question_order);
  const answers = JSON.parse(a.answers);
  const qids = order.flatMap((x) => x.qids);
  const qmap = new Map(qids.length ? all(`SELECT * FROM questions WHERE id IN (${qids.map(() => '?').join(',')})`, ...qids).map((q) => [q.id, parseQ(q)]) : []);
  res.json({
    student: s,
    attempt: { ...a, question_order: undefined, answers: undefined, option_maps: undefined, violation_log: JSON.parse(a.violation_log), section_scores: JSON.parse(a.section_scores || '[]') },
    sections: order.map((sec) => ({
      name: sec.name,
      questions: sec.qids.map((id) => {
        const q = qmap.get(id) || {};
        return {
          id, text: q.text, options: q.options, correct_index: q.correct_index, answer: answers[id] ?? null,
          diagram: q.diagram, options_format: q.options_format,
        };
      }),
    })),
  });
});

// Name-only (trial) registrations store a placeholder email (exports show it blank); application-number
// registrations store 'app:<number>'.
const shownEmail = (e) => (String(e).startsWith('name-only:') ? '' : String(e).startsWith('app:') ? `Application No ${String(e).slice(4)}` : e);
const appNoOf = (e) => (String(e).startsWith('app:') ? String(e).slice(4) : '');

// CSV exports (Excel-friendly, with formula-injection protection).
const csvCell = (val) => {
  let s = val === null || val === undefined ? '' : String(val);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
// Every export is also available as a formatted Excel workbook: add ?format=xlsx to its URL.
const xlsx = require('../xlsx');
const generatedNote = () => `KL Admissions Entrance Examinations 2027 · generated ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })} IST`;
const sendCsv = (res, name, header, rows) => {
  if (res.req && res.req.query && res.req.query.format === 'xlsx') {
    const title = String(name).replace(/\.csv$/i, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    return xlsx.send(res, name, [{ name: 'Report', title, note: generatedNote(), header, rows }]);
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '_')}"`);
  res.send(`﻿${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}`);
};

// ---------------- date-wise reports ----------------
// Per IST day (and per exam on a chosen day): registrations (spot ones too), Edmission pushes, exams started and
// submitted, scores, AI proctoring cost at that day's dollar rate, and login codes sent.
const IST = (col) => `date(datetime(${col}), '+330 minutes')`;
const isDay = (d) => (/^\d{4}-\d\d-\d\d$/.test(String(d || '')) ? String(d) : fail(400, 'Date must be YYYY-MM-DD'));
const istTime = (ts) => (ts ? new Date(Date.parse(/Z$|[+-]\d\d:\d\d$/.test(ts) ? ts : `${String(ts).replace(' ', 'T')}Z`) + 330 * 60e3).toISOString().slice(0, 16).replace('T', ' ') : '');
const r2 = (n) => Math.round((n || 0) * 100) / 100;

function reportRows(day) {
  const where = (col) => (day ? `AND ${IST(col)} = '${isDay(day)}'` : '');
  const parts = [
    all(`SELECT ${IST('registered_at')} day, test_id, COUNT(*) registered, COALESCE(SUM(spot = 1), 0) spot
      FROM students WHERE registered_at IS NOT NULL AND crm_id IS NULL ${where('registered_at')} GROUP BY day, test_id`),
    all(`SELECT ${IST('created_at')} day, test_id, COUNT(*) pushed FROM students
      WHERE crm_id IS NOT NULL AND revoked = 0 ${where('created_at')} GROUP BY day, test_id`),
    all(`SELECT ${IST('started_at')} day, test_id, COUNT(*) started FROM attempts WHERE 1 = 1 ${where('started_at')} GROUP BY day, test_id`),
    all(`SELECT ${IST('submitted_at')} day, test_id, COUNT(*) submitted, COALESCE(SUM(submit_reason LIKE '%violation%'), 0) auto_submitted,
        AVG(score) avg_score, MAX(score) top_score FROM attempts WHERE status = 'submitted' AND submitted_at IS NOT NULL ${where('submitted_at')} GROUP BY day, test_id`),
    all(`SELECT ${IST('at')} day, test_id, COUNT(DISTINCT attempt_id) ai_students, COUNT(*) ai_checks, SUM(cost_usd) ai_usd
      FROM ai_usage WHERE 1 = 1 ${where('at')} GROUP BY day, test_id`),
    all(`SELECT ${IST('at')} day, test_id, COALESCE(SUM(outcome = 'sent'), 0) otp_sent, COALESCE(SUM(outcome = 'failed'), 0) otp_failed,
        COALESCE(SUM(outcome = 'too_soon'), 0) otp_too_soon FROM otp_log WHERE 1 = 1 ${where('at')} GROUP BY day, test_id`),
  ];
  const m = new Map();
  const zero = { registered: 0, spot: 0, pushed: 0, started: 0, submitted: 0, auto_submitted: 0, avg_score: null, top_score: null,
    ai_students: 0, ai_checks: 0, ai_usd: 0, otp_sent: 0, otp_failed: 0, otp_too_soon: 0 };
  for (const p of parts) for (const r of p) {
    if (!r.day) continue;
    const k = `${r.day}|${r.test_id}`;
    if (!m.has(k)) m.set(k, { day: r.day, test_id: r.test_id, ...zero });
    Object.assign(m.get(k), r);
  }
  return [...m.values()].map((r) => ({ ...r, ai_inr: fx.inrOn(r.ai_usd, r.day) }));
}
const sumUp = (rows) => {
  const t = { registered: 0, spot: 0, pushed: 0, started: 0, submitted: 0, auto_submitted: 0, ai_students: 0, ai_checks: 0, ai_usd: 0, ai_inr: 0, otp_sent: 0, otp_failed: 0, otp_too_soon: 0 };
  for (const r of rows) for (const k of Object.keys(t)) t[k] += r[k] || 0;
  t.ai_inr = r2(t.ai_inr);
  t.ai_per_student_inr = t.ai_students ? r2(t.ai_inr / t.ai_students) : 0;
  return t;
};

function dailySummary() {
  const byDay = new Map();
  for (const r of reportRows()) {
    if (!byDay.has(r.day)) byDay.set(r.day, []);
    byDay.get(r.day).push(r);
  }
  return [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([day, rows]) => ({ day, exams: new Set(rows.filter((r) => r.started || r.submitted).map((r) => r.test_id)).size, ...sumUp(rows), usd_inr: fx.rateOn(day) }));
}

router.get('/reports/daily', (req, res) => {
  finalizeExpired();
  res.json({ fx: fx.today(), days: dailySummary() });
});

router.get('/reports/day', (req, res) => {
  finalizeExpired();
  const day = isDay(req.query.date);
  const tests = new Map(all(`SELECT t.id, t.name, t.exam_code, t.public_code, t.registration_mode, t.marks_correct,
      (SELECT COALESCE(SUM(question_count), 0) FROM test_sections s WHERE s.test_id = t.id) questions FROM tests t`).map((t) => [t.id, t]));
  const exams = reportRows(day).map((r) => {
    const t = tests.get(r.test_id) || { name: `Exam #${r.test_id}`, exam_code: '' };
    return { ...r, name: t.name, exam_code: t.public_code || t.exam_code, edmission: t.registration_mode === 'crm',
      max_score: t.questions ? t.questions * t.marks_correct : null, avg_score: r.avg_score === null ? null : r2(r.avg_score),
      ai_per_student_inr: r.ai_students ? r2(r.ai_inr / r.ai_students) : 0 };
  }).sort((a, b) => b.started - a.started || b.registered - a.registered || a.test_id - b.test_id);
  const rate = get('SELECT usd_inr, source FROM fx_rates WHERE day = ?', day);
  res.json({ day, usd_inr: fx.rateOn(day), fx_source: rate ? rate.source : 'nearest earlier day', totals: sumUp(exams), exams });
});

router.get('/reports/daily.csv', (req, res) => {
  const rows = dailySummary().map((d) => [d.day, d.exams, d.registered, d.spot, d.pushed, d.started, d.submitted, d.auto_submitted,
    d.ai_students, d.ai_checks, d.ai_usd.toFixed(4), d.usd_inr, d.ai_inr, d.ai_per_student_inr, d.otp_sent, d.otp_failed]);
  sendCsv(res, 'date_wise_summary.csv', ['Date (IST)', 'Exams written', 'Registered', 'of which Spot', 'Edmission pushed', 'Started', 'Submitted',
    'Auto-submitted (violations)', 'AI students', 'AI checks', 'AI cost (USD)', 'USD to INR', 'AI cost (INR)', 'AI cost per student (INR)',
    'Login codes sent', 'Login codes failed'], rows);
});

// Results of one day: every exam submitted that day (optionally one exam), best score first within each exam.
router.get('/reports/day.csv', (req, res) => {
  finalizeExpired();
  const day = isDay(req.query.date);
  const tid = req.query.test_id ? v.int(req.query.test_id, 'Exam', { min: 1 }) : null;
  const rows = all(`SELECT a.*, s.full_name, s.email, s.mobile, s.application_no, s.hall_ticket_no, s.spot, s.crm_id, t.name test_name,
      COALESCE(t.public_code, t.exam_code) code, t.marks_correct, (SELECT COALESCE(SUM(question_count), 0) FROM test_sections x WHERE x.test_id = t.id) questions
    FROM attempts a JOIN students s ON s.id = a.student_id JOIN tests t ON t.id = a.test_id
    WHERE a.status = 'submitted' AND ${IST('a.submitted_at')} = ? ${tid ? 'AND a.test_id = ?' : ''}
    ORDER BY t.id, a.score DESC, a.submitted_at`, ...(tid ? [day, tid] : [day]))
    .map((a) => [day, a.test_name, a.code, a.full_name, a.application_no || appNoOf(a.email), a.hall_ticket_no || '', a.spot ? 'Spot' : a.crm_id ? 'Edmission' : 'List / walk-in',
      shownEmail(a.email), a.mobile, a.score, a.questions * a.marks_correct, a.correct, a.wrong, a.unanswered,
      Math.round((Date.parse(a.submitted_at) - Date.parse(a.started_at)) / 60000), a.violations, a.submit_reason,
      a.camera === 'none' ? 'no camera' : a.camera === 'lost' ? 'camera lost' : 'camera', istTime(a.started_at), istTime(a.submitted_at)]);
  sendCsv(res, `results_${day}${tid ? `_exam${tid}` : ''}.csv`, ['Date (IST)', 'Exam', 'Exam code', 'Name', 'Application No', 'Hall Ticket No', 'Type',
    'Email', 'Mobile', 'Score', 'Max score', 'Correct', 'Wrong', 'Unanswered', 'Time (min)', 'Violations', 'Submitted by', 'Camera',
    'Started (IST)', 'Submitted (IST)'], rows);
});

// Login-code history (Edmission exams) for one day, or for one candidate (application no, email or mobile).
router.get('/reports/otp', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 80);
  const day = q ? null : isDay(req.query.date);
  const rows = all(`SELECT o.at, o.outcome, o.channel, o.error, o.test_id, COALESCE(t.public_code, t.exam_code) code, s.full_name, s.application_no, s.email, s.mobile,
      (SELECT a.status FROM attempts a WHERE a.student_id = s.id) attempt
    FROM otp_log o LEFT JOIN students s ON s.id = o.student_id LEFT JOIN tests t ON t.id = o.test_id
    WHERE ${q ? '(lower(s.application_no) = ? OR lower(s.email) = ? OR s.mobile = ?)' : `${IST('o.at')} = ?`}
    ORDER BY o.id DESC LIMIT 300`, ...(q ? [q, q, q.replace(/\D/g, '').slice(-10) || '-'] : [day]))
    .map((r) => ({ ...r, email: crm.maskEmail(r.email || ''), mobile: crm.maskPhone(r.mobile || ''), at_ist: istTime(r.at) }));
  res.json({ rows });
});

// ---------------- final ranking across phases ----------------
// One merit list for an exam conducted in several phases (tests). Scores are compared as a percentage of each
// phase's maximum, so phases with a different number of questions rank fairly. A candidate who wrote more than one
// phase (same application number, hall ticket, email or mobile) is listed once, with their best result.
// Order: percentage, then fewer wrong answers, then less time taken.
// ---------------- drill-down analysis ----------------
// Filters: exam, test, date, slot, state, district, centre, city, zone, college, manager, course, type ('-' = not given);
// by = grouping of the next level; hidden=1 includes hidden (trial / past) exams.
const analysis = require('../analysis');
router.get('/analysis', (req, res) => res.json(analysis.analysis(req.query)));
router.get('/analysis/questions', (req, res) => res.json(analysis.questions(req.query)));
router.get('/analysis.xlsx', (req, res) => {
  const w = analysis.workbook(req.query);
  xlsx.send(res, w.file, w.sheets);
});

router.get('/final-ranking/exams', (req, res) => {
  res.json(all(`SELECT t.id, t.exam_code, t.name, t.status, t.hidden, t.start_at, t.end_at, t.registration_mode,
      (SELECT COUNT(*) FROM attempts a WHERE a.test_id = t.id AND a.status = 'submitted') AS submitted,
      (SELECT COUNT(*) FROM attempts a WHERE a.test_id = t.id AND a.status = 'in_progress') AS writing
    FROM tests t ORDER BY t.exam_code, t.start_at IS NULL, t.start_at, t.id`));
});

function finalRanking(q) {
  const ids = [...new Set(String(q.tests || '').split(',').map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))];
  if (!ids.length) fail(400, 'Choose at least one exam phase');
  if (ids.length > 100) fail(400, 'Too many exam phases');
  const tests = ids.map((id) => get('SELECT * FROM tests WHERE id = ?', id) || fail(404, `Exam ${id} not found`));
  tests.forEach((t) => finalizeExpired(t.id));
  const phases = tests.map((t) => {
    const secs = sectionsWithPaper(t.id);
    return { id: t.id, name: t.name, exam_code: t.exam_code, start_at: t.start_at,
      max: secs.reduce((m, s) => m + s.question_count, 0) * t.marks_correct, sections: secs.map((s) => ({ id: s.id, name: s.name })) };
  });
  const byId = new Map(phases.map((p) => [p.id, p]));
  const appNoOfRow = (r) => r.application_no || appNoOf(r.email);
  const key = (r) => {
    const app = appNoOfRow(r);
    if (app) return `app:${String(app).trim().toUpperCase()}`;
    if (r.hall_ticket_no) return `ht:${String(r.hall_ticket_no).trim().toUpperCase()}`;
    if (r.email && !/^(name-only|app):/.test(r.email)) return `em:${String(r.email).trim().toLowerCase()}`;
    if (r.mobile) return `mo:${String(r.mobile).replace(/\D/g, '').slice(-10)}`;
    return `st:${r.student_id}`;
  };
  const rows = all(`SELECT a.id, a.test_id, a.student_id, a.score, a.correct, a.wrong, a.unanswered, a.violations, a.submit_reason,
      a.submitted_at, a.section_scores, ROUND((julianday(a.submitted_at) - julianday(a.started_at)) * 86400) AS time_taken_sec,
      s.full_name, s.email, s.mobile, s.parent_mobile, s.application_no, s.hall_ticket_no, a.started_at,
      s.exam_date, s.exam_slot, s.state, s.district, s.centre, s.college, s.spot, s.crm_id, s.listed
    FROM attempts a JOIN students s ON s.id = a.student_id
    WHERE a.status = 'submitted' AND a.test_id IN (${ids.map(() => '?').join(',')})`, ...ids).map((r) => {
    const p = byId.get(r.test_id);
    const ss = JSON.parse(r.section_scores || '[]');
    return { ...r, max: p.max, pct: p.max ? Math.round((r.score / p.max) * 10000) / 100 : 0, phase: p.name,
      day: r.exam_date || fx.dayOf(r.started_at), type: r.spot ? 'Spot' : r.crm_id ? 'Edmission' : r.listed ? 'List' : 'Self-registered',
      sections: Object.fromEntries(p.sections.map((s) => [s.name, ss.find((x) => x.section_id === s.id)?.score ?? null])) };
  });
  const better = (a, b) => b.pct - a.pct || a.wrong - b.wrong || a.time_taken_sec - b.time_taken_sec || a.id - b.id;
  const groups = new Map();
  for (const r of rows) { const k = key(r); (groups.get(k) || groups.set(k, []).get(k)).push(r); }
  const list = [...groups.values()].map((g) => { g.sort(better); return { ...g[0], phases_written: g.length }; }).sort(better);
  let rank = 0;
  list.forEach((r, i) => {
    const prev = list[i - 1];
    rank = prev && prev.pct === r.pct && prev.wrong === r.wrong && prev.time_taken_sec === r.time_taken_sec ? rank : i + 1;
    r.rank = rank;
  });
  // Percentile: share of ranked candidates scoring the same percentage or less.
  let firstSame = 0;
  list.forEach((r, i) => {
    if (i === 0 || list[i - 1].pct !== r.pct) firstSame = i;
    r.percentile = Math.round(((list.length - firstSame) / list.length) * 10000) / 100;
  });
  const sectionNames = [...new Set(phases.flatMap((p) => p.sections.map((s) => s.name)))];
  return { phases, sectionNames, attempts: rows.length, candidates: list.length, repeat_candidates: list.filter((r) => r.phases_written > 1).length,
    still_writing: get(`SELECT COUNT(*) c FROM attempts WHERE status = 'in_progress' AND test_id IN (${ids.map(() => '?').join(',')})`, ...ids).c, list,
    summary: rankingSummary(list, sectionNames) };
}
// Overview of a merit list: score spread and bands, per phase / exam date / state / candidate type, and section toppers.
function rankingSummary(list, sectionNames) {
  const p = list.map((r) => r.pct);
  const med = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const avgOf = (xs) => (xs.length ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const bandsDef = [[90, '90–100%'], [75, '75–90%'], [60, '60–75%'], [40, '40–60%'], [25, '25–40%'], [-Infinity, 'Below 25%']];
  const bands = bandsDef.map(([min, label], i) => ({ label, n: p.filter((x) => x >= min && (i === 0 || x < bandsDef[i - 1][0])).length }));
  const group = (keyOf) => {
    const m = new Map();
    for (const r of list) { const k = keyOf(r) || '—'; (m.get(k) || m.set(k, []).get(k)).push(r); }
    return [...m.entries()].map(([key, rs]) => ({ key, candidates: rs.length, avg_pct: avgOf(rs.map((r) => r.pct)), median_pct: r2(med(rs.map((r) => r.pct))),
      top_pct: Math.max(...rs.map((r) => r.pct)), best_rank: Math.min(...rs.map((r) => r.rank)), in_top_100: rs.filter((r) => r.rank <= 100).length,
      topper: rs.reduce((b, r) => (r.rank < b.rank ? r : b)).full_name }));
  };
  const toppers = sectionNames.map((name) => {
    const have = list.filter((r) => r.sections[name] !== null && r.sections[name] !== undefined);
    if (!have.length) return { section: name, top: null, avg: null, count: 0, names: [] };
    const top = Math.max(...have.map((r) => r.sections[name]));
    const who = have.filter((r) => r.sections[name] === top);
    return { section: name, top, avg: avgOf(have.map((r) => r.sections[name])), count: who.length, names: who.slice(0, 5).map((r) => r.full_name) };
  });
  return { avg_pct: avgOf(p), median_pct: r2(med(p)), top_pct: p.length ? Math.max(...p) : null, bands,
    by_phase: group((r) => r.phase), by_date: group((r) => r.day).sort((a, b) => (a.key < b.key ? -1 : 1)),
    by_state: group((r) => (r.state || '').trim().toUpperCase()).sort((a, b) => b.candidates - a.candidates),
    by_type: group((r) => r.type).sort((a, b) => b.candidates - a.candidates), toppers };
}

router.get('/final-ranking', (req, res) => {
  const r = finalRanking(req.query);
  res.json({ ...r, list: r.list.map((x) => ({
    rank: x.rank, attempt_id: x.id, full_name: x.full_name, application_no: x.application_no || appNoOf(x.email), hall_ticket_no: x.hall_ticket_no || '',
    email: shownEmail(x.email), mobile: x.mobile, phase: x.phase, test_id: x.test_id, score: x.score, max: x.max, pct: x.pct,
    correct: x.correct, wrong: x.wrong, unanswered: x.unanswered, time_taken_sec: x.time_taken_sec, violations: x.violations,
    submit_reason: x.submit_reason, phases_written: x.phases_written, sections: x.sections, percentile: x.percentile,
    day: x.day, slot: x.exam_slot || '', state: x.state || '', district: x.district || '', centre: x.centre || '', type: x.type,
  })) });
});

router.get('/final-ranking.csv', (req, res) => {
  const r = finalRanking(req.query);
  const code = [...new Set(r.phases.map((p) => p.exam_code))].join('-');
  const header = ['Rank', 'Name', 'Application No', 'Hall Ticket No', 'Email', 'Mobile', 'Parent Mobile', 'Phase', 'Exam date', 'Slot', 'State', 'District', 'Centre', 'Type',
    'Score', 'Max', '%', 'Percentile', 'Correct', 'Wrong', 'Unanswered', ...r.sectionNames, 'Time (min)', 'Violations', 'Submitted By', 'Phases written', 'Submitted At (IST)'];
  const rows = r.list.map((x) => [x.rank, x.full_name, x.application_no || appNoOf(x.email), x.hall_ticket_no || '', shownEmail(x.email), x.mobile, x.parent_mobile, x.phase,
    x.day || '', x.exam_slot || '', x.state || '', x.district || '', x.centre || '', x.type,
    x.score, x.max, x.pct, x.percentile, x.correct, x.wrong, x.unanswered, ...r.sectionNames.map((n) => x.sections[n] ?? ''),
    Math.round(x.time_taken_sec / 60), x.violations, x.submit_reason, x.phases_written, istTime(x.submitted_at)]);
  if (req.query.format !== 'xlsx') return sendCsv(res, `${code}_final_ranking.csv`, header, rows);
  const s = r.summary;
  const note = generatedNote();
  const grp = (label, g) => ({ name: `By ${label}`, title: `${code} final ranking — ${label}-wise`, note,
    header: [label, 'Candidates', 'Average %', 'Median %', 'Top %', 'Best rank', 'In top 100', 'Topper'],
    rows: g.map((x) => [x.key, x.candidates, x.avg_pct, x.median_pct, x.top_pct, x.best_rank, x.in_top_100, x.topper]), totals: true, sum: [1, 6] });
  return xlsx.send(res, `${code}_final_ranking`, [
    { name: 'Merit list', title: `${code} — Final merit list (${r.candidates} candidates, ${r.phases.length} phase${r.phases.length > 1 ? 's' : ''})`,
      note: `${note} · ranked by % of the phase maximum, then fewer wrong, then less time · best of the phases written`, header, rows },
    { name: 'Summary', title: `${code} final ranking — summary`, note, header: ['Parameter', 'Value'], kinds: ['text', 'dec'],
      rows: [['Candidates ranked', r.candidates], ['Exams submitted', r.attempts], ['Wrote more than one phase', r.repeat_candidates], ['Average %', s.avg_pct],
        ['Median %', s.median_pct], ['Top %', s.top_pct], ...s.bands.map((b) => [`Scored ${b.label}`, b.n])] },
    grp('Phase', s.by_phase), grp('Exam date', s.by_date), grp('State', s.by_state), grp('Candidate type', s.by_type),
    { name: 'Section toppers', title: `${code} — section toppers`, note, header: ['Section', 'Top score', 'Average', 'Candidates with top score', 'Names'],
      rows: s.toppers.map((t) => [t.section, t.top ?? '', t.avg ?? '', t.count || 0, t.names.join(', ')]) },
  ]);
});

router.get('/tests/:id/results.csv', (req, res) => {
  const t = loadTest(req.params.id);
  finalizeExpired(t.id);
  const secs = sectionsWithPaper(t.id);
  const rows = rankings(t.id).map((r) => {
    const ss = JSON.parse(r.section_scores || '[]');
    return [r.rank, r.full_name, r.application_no || appNoOf(r.email), r.hall_ticket_no || '', shownEmail(r.email), r.mobile, r.parent_mobile, r.address, r.score, r.correct, r.wrong, r.unanswered,
      ...secs.map((s) => ss.find((x) => x.section_id === s.id)?.score ?? ''),
      Math.round(r.time_taken_sec / 60), r.violations, r.submit_reason, r.submitted_at];
  });
  sendCsv(res, `${t.exam_code}_${t.name}_results.csv`,
    ['Rank', 'Name', 'Application No', 'Hall Ticket No', 'Email', 'Mobile', 'Parent Mobile', 'Address', 'Score', 'Correct', 'Wrong', 'Unanswered', ...secs.map((s) => s.name), 'Time (min)', 'Violations', 'Submitted By', 'Submitted At'],
    rows);
});

router.get('/tests/:id/proctoring.csv', (req, res) => {
  const t = loadTest(req.params.id);
  const rows = all(`SELECT a.*, s.full_name, s.email, s.mobile FROM attempts a JOIN students s ON s.id = a.student_id WHERE a.test_id = ? ORDER BY a.id`, t.id)
    .map((a) => {
      const p = proctorSummary(a);
      const kinds = all('SELECT kind, COUNT(*) c FROM proctor_events WHERE attempt_id = ? AND severity > 0 GROUP BY kind', a.id)
        .map((k) => `${(proctor.KINDS[k.kind] || [1, k.kind])[1]} ×${k.c}`).join('; ');
      return [a.id, a.full_name, shownEmail(a.email) || a.mobile, a.status, p.risk.toUpperCase(), p.flags, p.high, kinds, a.violations, p.ai_calls, p.cost_inr];
    });
  sendCsv(res, `${t.exam_code}_${t.name}_proctoring.csv`,
    ['Attempt', 'Name', 'Contact', 'Status', 'Risk', 'Flags', 'Serious flags', 'Findings', 'Tab/screen violations', 'AI checks', 'AI cost (INR)'], rows);
});

router.get('/tests/:id/students.csv', (req, res) => {
  const t = loadTest(req.params.id);
  const rows = all(`SELECT s.*, a.status AS attempt_status FROM students s LEFT JOIN attempts a ON a.student_id = s.id WHERE s.test_id = ? ORDER BY s.id`, t.id)
    .map((s) => [s.id, s.full_name, s.application_no || appNoOf(s.email), s.hall_ticket_no || '', shownEmail(s.email), s.mobile, s.parent_mobile, s.address, s.attempt_status || 'not started', s.created_at]);
  sendCsv(res, `${t.exam_code}_${t.name}_students.csv`, ['ID', 'Name', 'Application No', 'Hall Ticket No', 'Email', 'Mobile', 'Parent Mobile', 'Address', 'Status', 'Registered At'], rows);
});

module.exports = router;
