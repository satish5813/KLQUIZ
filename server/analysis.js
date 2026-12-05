// Drill-down analysis: from the whole examination down to one candidate. Every level (exam → phase → exam date →
// time slot → state → district → centre, or any other grouping) reports the same parameters: participation,
// candidate type, scores and score bands, section-wise performance, time taken, how the exam ended, integrity
// (violations, high-risk AI flags, camera), login (codes sent, face match), AI proctoring cost and retakes.
// Question-level item analysis (difficulty, discrimination, distractors, answer-key check) for the same selection.
const { all } = require('./db');
const fx = require('./fx');
const sched = require('./schedule');
const { sectionsWithPaper, finalizeExpired } = require('./exam');

const TYPE = { list: 'Uploaded list', spot: 'Spot', crm: 'Edmission (CRM)', self: 'Self-registered' };
const blank = (v) => (v === null || v === undefined || String(v).trim() === '' ? '' : String(v).trim());

// Groupings. `key` is what a filter matches ('-' = not given), `name` what is shown.
const DIMS = {
  exam: { label: 'Exam', key: (r) => r.exam_code || '-', name: (k) => (k === '-' ? 'No exam code' : k) },
  test: { label: 'Phase / test', key: (r) => String(r.test_id), name: (k, r) => (r ? r.test_name : `Test ${k}`) },
  date: { label: 'Exam date', key: (r) => r.day || '-', name: (k) => (k === '-' ? 'No date' : sched.fmtDay(k)) },
  slot: { label: 'Time slot', key: (r) => blank(r.exam_slot) || '-', name: (k) => (k === '-' ? 'No slot given' : k) },
  state: { label: 'State', key: (r) => blank(r.state).toUpperCase() || '-', name: (k) => (k === '-' ? 'State not given' : k) },
  district: { label: 'District', key: (r) => blank(r.district).toUpperCase() || '-', name: (k) => (k === '-' ? 'District not given' : k) },
  centre: { label: 'Exam centre', key: (r) => blank(r.centre) || '-', name: (k) => (k === '-' ? 'Centre not given' : k) },
  city: { label: 'City', key: (r) => blank(r.city).toUpperCase() || '-', name: (k) => (k === '-' ? 'City not given' : k) },
  zone: { label: 'Zone', key: (r) => blank(r.zone).toUpperCase() || '-', name: (k) => (k === '-' ? 'Zone not given' : k) },
  college: { label: 'College', key: (r) => blank(r.college) || '-', name: (k) => (k === '-' ? 'College not given' : k) },
  manager: { label: 'Admissions manager', key: (r) => blank(r.manager) || '-', name: (k) => (k === '-' ? 'Manager not given' : k) },
  course: { label: 'Course', key: (r) => blank(r.course) || '-', name: (k) => (k === '-' ? 'Course not given' : k) },
  type: { label: 'Candidate type', key: (r) => r.type, name: (k) => TYPE[k] || k },
};
// The drill-down path; the other groupings are offered as "view by".
const PATH = ['exam', 'test', 'date', 'slot', 'state', 'district', 'centre'];

const r1 = (n) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);
const r2 = (n) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const pctOf = (a, b) => (b ? r1((a / b) * 100) : null);
const avg = (xs) => (xs.length ? xs.reduce((m, x) => m + x, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const sd = (xs) => {
  if (xs.length < 2) return null;
  const m = avg(xs);
  return Math.sqrt(xs.reduce((t, x) => t + (x - m) ** 2, 0) / (xs.length - 1));
};
const BANDS = [[90, '90–100%'], [75, '75–90%'], [60, '60–75%'], [40, '40–60%'], [25, '25–40%'], [-Infinity, 'Below 25%']];

// Every candidate of the selected tests, one row each, with what they did.
function loadRows(q) {
  const tests = all(`SELECT id, exam_code, name, hidden, status, marks_correct, marks_wrong, registration_mode, start_at, end_at FROM tests
    WHERE ${q.hidden ? '1 = 1' : 'hidden = 0'} ORDER BY exam_code, start_at IS NULL, start_at, id`);
  const testMap = new Map();
  for (const t of tests) {
    const secs = sectionsWithPaper(t.id);
    testMap.set(t.id, { ...t, max: secs.reduce((m, s) => m + s.question_count, 0) * t.marks_correct, sections: secs.map((s) => ({ id: s.id, name: s.name, n: s.question_count })) });
  }
  if (!testMap.size) return { rows: [], tests: testMap, unusedSpot: 0 };
  const ids = [...testMap.keys()];
  const now = new Date().toISOString();
  ids.forEach((id) => { if (testMap.get(id).status === 'live') finalizeExpired(id); });
  const otp = new Map(all(`SELECT student_id, COALESCE(SUM(outcome = 'sent'), 0) sent, COALESCE(SUM(outcome = 'failed'), 0) failed FROM otp_log GROUP BY student_id`)
    .map((r) => [r.student_id, r]));
  const retakes = new Map(all("SELECT student_id, COUNT(*) n FROM admin_actions WHERE action = 'retake' AND student_id IS NOT NULL GROUP BY student_id").map((r) => [r.student_id, r.n]));
  const today = sched.istToday();
  let unusedSpot = 0;
  const rows = [];
  for (const s of all(`SELECT s.id, s.test_id, s.full_name, s.application_no, s.hall_ticket_no, s.email, s.mobile, s.spot, s.crm_id, s.listed, s.reg_ip,
      s.registered_at, s.created_at, s.exam_date, s.exam_slot, s.centre, s.state, s.district, s.city, s.zone, s.college, s.manager, s.course, s.face_status,
      a.id aid, a.status, a.started_at, a.submitted_at, a.deadline_at, a.score, a.correct, a.wrong, a.unanswered, a.section_scores, a.violations,
      a.submit_reason, a.camera, a.ai_calls, a.ai_cost_usd, a.proctor_flags, a.proctor_high
    FROM students s LEFT JOIN attempts a ON a.student_id = s.id
    WHERE s.revoked = 0 AND s.test_id IN (${ids.map(() => '?').join(',')})`, ...ids)) {
    const t = testMap.get(s.test_id);
    // Spot hall tickets printed in advance are stock, not candidates, until someone registers with one.
    if (s.spot && !s.reg_ip && !s.aid) { unusedSpot++; continue; }
    const day = s.exam_date || (s.started_at ? fx.dayOf(s.started_at) : s.registered_at ? fx.dayOf(s.registered_at) : s.reg_ip || s.crm_id ? fx.dayOf(s.created_at) : null);
    const submitted = s.status === 'submitted';
    const r = {
      ...s, exam_code: t.exam_code, test_name: t.name, max: t.max, day,
      type: s.spot ? 'spot' : s.crm_id ? 'crm' : s.listed ? 'list' : 'self',
      registered: !!(s.reg_ip || s.aid), started: !!s.aid, submitted, writing: s.status === 'in_progress' && s.deadline_at > now,
      pct: submitted && t.max ? (s.score / t.max) * 100 : null,
      time_min: submitted && s.started_at && s.submitted_at ? (Date.parse(s.submitted_at) - Date.parse(s.started_at)) / 60000 : null,
      sections: submitted ? JSON.parse(s.section_scores || '[]') : [],
      ai_inr: s.ai_cost_usd ? fx.inrOn(s.ai_cost_usd, fx.dayOf(s.started_at)) : 0,
      otp_sent: otp.get(s.id)?.sent || 0, otp_failed: otp.get(s.id)?.failed || 0, retakes: retakes.get(s.id) || 0,
    };
    r.absent = !r.started && !!day && day < today && (!t.end_at || t.end_at < now || !!s.exam_date);
    r.state_now = submitted ? 'Submitted' : r.writing ? 'Writing' : s.aid ? 'Time over' : r.absent ? 'Absent' : r.registered ? 'Registered, not started' : 'Not registered yet';
    rows.push(r);
  }
  return { rows, tests: testMap, unusedSpot };
}

// All parameters for a set of candidates.
function metrics(rows) {
  const n = rows.length;
  const S = rows.filter((r) => r.submitted);
  const pcts = S.map((r) => r.pct).filter((x) => x !== null);
  const times = S.map((r) => r.time_min).filter((x) => x !== null && x >= 0);
  const count = (f) => rows.reduce((m, r) => m + (f(r) ? 1 : 0), 0);
  const sCount = (f) => S.reduce((m, r) => m + (f(r) ? 1 : 0), 0);
  const correct = S.reduce((m, r) => m + (r.correct || 0), 0), wrong = S.reduce((m, r) => m + (r.wrong || 0), 0), unans = S.reduce((m, r) => m + (r.unanswered || 0), 0);
  const started = count((r) => r.started), registered = count((r) => r.registered), absent = count((r) => r.absent);
  const aiRows = rows.filter((r) => r.ai_calls > 0);
  const aiInr = rows.reduce((m, r) => m + (r.ai_inr || 0), 0);
  const bands = BANDS.map(([min, label], i) => ({ label, n: pcts.filter((p) => p >= min && (i === 0 || p < BANDS[i - 1][0])).length }));
  // Sections by name (Physics, Chemistry …): the same subject across phases is put together.
  const secMap = new Map();
  for (const r of S) for (const s of r.sections) {
    if (!secMap.has(s.name)) secMap.set(s.name, { name: s.name, students: 0, questions: 0, correct: 0, wrong: 0, unanswered: 0, scores: [], pcts: [] });
    const m = secMap.get(s.name);
    m.students++; m.questions += s.total; m.correct += s.correct; m.wrong += s.wrong; m.unanswered += s.unanswered; m.scores.push(s.score);
    if (s.total) m.pcts.push((s.correct / s.total) * 100);
  }
  const sections = [...secMap.values()].map((m) => ({
    name: m.name, students: m.students, avg_score: r2(avg(m.scores)), top_score: m.scores.length ? Math.max(...m.scores) : null, min_score: m.scores.length ? Math.min(...m.scores) : null,
    avg_correct: r1(m.correct / m.students), avg_wrong: r1(m.wrong / m.students), avg_unanswered: r1(m.unanswered / m.students),
    accuracy_pct: pctOf(m.correct, m.correct + m.wrong), attempt_pct: pctOf(m.correct + m.wrong, m.questions), correct_pct: r1(avg(m.pcts)),
    zero_or_less: m.scores.filter((x) => x <= 0).length,
  }));
  const camera = { on: 0, none: 0, lost: 0 };
  for (const r of rows) if (r.started) camera[r.camera === 'none' ? 'none' : r.camera === 'lost' ? 'lost' : 'on']++;
  const face = {};
  for (const r of rows) if (r.type === 'crm') face[r.face_status || 'pending'] = (face[r.face_status || 'pending'] || 0) + 1;
  return {
    candidates: n, registered, registered_pct: pctOf(registered, n), started, started_pct: pctOf(started, n), writing: count((r) => r.writing),
    submitted: S.length, submitted_pct: pctOf(S.length, n), not_started: n - started, absent, absent_pct: pctOf(absent, n), not_registered: n - registered,
    types: Object.fromEntries(Object.keys(TYPE).map((k) => [k, count((r) => r.type === k)])),
    avg_score: r2(avg(S.map((r) => r.score || 0))), avg_pct: r1(avg(pcts)), median_pct: r1(median(pcts)), top_pct: pcts.length ? r1(Math.max(...pcts)) : null,
    min_pct: pcts.length ? r1(Math.min(...pcts)) : null, sd_pct: r1(sd(pcts)), top_score: S.length ? Math.max(...S.map((r) => r.score || 0)) : null,
    zero_or_less: sCount((r) => (r.score || 0) <= 0), bands,
    avg_correct: S.length ? r1(correct / S.length) : null, avg_wrong: S.length ? r1(wrong / S.length) : null, avg_unanswered: S.length ? r1(unans / S.length) : null,
    accuracy_pct: pctOf(correct, correct + wrong), attempt_pct: pctOf(correct + wrong, correct + wrong + unans),
    avg_time_min: r1(avg(times)), median_time_min: r1(median(times)),
    ended_by_candidate: sCount((r) => r.submit_reason === 'candidate'), ended_time_over: sCount((r) => r.submit_reason === 'time_expired'),
    ended_violations: sCount((r) => r.submit_reason === 'violations' || r.submit_reason === 'away'), ended_by_admin: sCount((r) => r.submit_reason === 'admin_forced' || r.submit_reason === 'test_closed'),
    with_violations: count((r) => r.started && r.violations > 0), avg_violations: started ? r2(rows.reduce((m, r) => m + (r.started ? r.violations || 0 : 0), 0) / started) : null,
    ai_flags: rows.reduce((m, r) => m + (r.proctor_flags || 0), 0), high_risk: count((r) => r.proctor_high > 0), high_risk_pct: pctOf(count((r) => r.proctor_high > 0), started),
    camera, face, otp_sent: rows.reduce((m, r) => m + r.otp_sent, 0), otp_failed: rows.reduce((m, r) => m + r.otp_failed, 0), retakes: rows.reduce((m, r) => m + r.retakes, 0),
    ai_students: aiRows.length, ai_checks: rows.reduce((m, r) => m + (r.ai_calls || 0), 0), ai_inr: r2(aiInr), ai_per_student_inr: aiRows.length ? r2(aiInr / aiRows.length) : null,
    sections,
  };
}

// Candidates in merit order (percentage, fewer wrong, less time); those who did not submit follow, by status.
function rankRows(rows) {
  const order = { Submitted: 0, Writing: 1, 'Time over': 2, 'Registered, not started': 3, Absent: 4, 'Not registered yet': 5 };
  const list = [...rows].sort((a, b) => (a.submitted && b.submitted
    ? b.pct - a.pct || (a.wrong || 0) - (b.wrong || 0) || (a.time_min || 0) - (b.time_min || 0) || a.id - b.id
    : order[a.state_now] - order[b.state_now] || String(a.full_name).localeCompare(String(b.full_name))));
  let rank = 0;
  list.forEach((r, i) => {
    if (!r.submitted) { r.rank = null; return; }
    const p = list[i - 1];
    rank = p && p.submitted && r2(p.pct) === r2(r.pct) && p.wrong === r.wrong && r1(p.time_min) === r1(r.time_min) ? rank : i + 1;
    r.rank = rank;
  });
  return list;
}

const FILTER_DIMS = Object.keys(DIMS);
function select(q) {
  const data = loadRows(q);
  const filters = FILTER_DIMS.filter((d) => q[d] !== undefined && q[d] !== '').map((d) => ({ dim: d, value: String(q[d]) }));
  let rows = data.rows;
  const crumbs = [];
  for (const f of filters) {
    const sample = rows.find((r) => DIMS[f.dim].key(r) === f.value);
    rows = rows.filter((r) => DIMS[f.dim].key(r) === f.value);
    crumbs.push({ dim: f.dim, label: DIMS[f.dim].label, value: f.value, name: DIMS[f.dim].name(f.value, sample) });
  }
  return { ...data, rows, filters, crumbs };
}
// Groups of the selection by one dimension, each with its parameters.
function groupBy(rows, dim) {
  const g = new Map();
  for (const r of rows) {
    const k = DIMS[dim].key(r);
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(r);
  }
  const out = [...g.entries()].map(([key, rs]) => ({ key, name: DIMS[dim].name(key, rs[0]), ...metrics(rs) }));
  const blankLast = (a, b) => (a.key === '-') - (b.key === '-');
  if (dim === 'date' || dim === 'slot') out.sort((a, b) => blankLast(a, b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  else if (dim === 'test') out.sort((a, b) => Number(a.key) - Number(b.key));
  else out.sort((a, b) => blankLast(a, b) || b.candidates - a.candidates || String(a.name).localeCompare(String(b.name)));
  return out;
}
// The next level to drill into: the first grouping on the path not chosen yet that splits the selection.
function nextDim(sel) {
  const used = new Set(sel.filters.map((f) => f.dim));
  for (const d of PATH) if (!used.has(d) && new Set(sel.rows.map((r) => DIMS[d].key(r))).size > 1) return d;
  return null;
}

function analysis(q) {
  const sel = select(q);
  const by = q.by && DIMS[q.by] ? q.by : nextDim(sel);
  const used = new Set(sel.filters.map((f) => f.dim));
  const dims = FILTER_DIMS.filter((d) => !used.has(d)).map((d) => ({ dim: d, label: DIMS[d].label, groups: new Set(sel.rows.map((r) => DIMS[d].key(r))).size }));
  const ranked = rankRows(sel.rows);
  return {
    crumbs: sel.crumbs, by, by_label: by ? DIMS[by].label : null, dims, unused_spot: sel.unusedSpot,
    summary: metrics(sel.rows), children: by ? groupBy(sel.rows, by) : [],
    candidates_total: ranked.length, candidates: ranked.slice(0, Number(q.limit) > 0 ? Math.min(Number(q.limit), 5000) : 300).map(candidateOut),
  };
}
const candidateOut = (r) => ({
  rank: r.rank, student_id: r.id, attempt_id: r.aid, full_name: r.full_name, application_no: r.application_no || (String(r.email).startsWith('app:') ? String(r.email).slice(4) : ''),
  hall_ticket_no: r.hall_ticket_no || '', type: TYPE[r.type], exam_code: r.exam_code, test_id: r.test_id, phase: r.test_name, day: r.day, slot: r.exam_slot || '',
  state: r.state || '', district: r.district || '', centre: r.centre || '', college: r.college || '', status: r.state_now,
  score: r.submitted ? r.score : null, max: r.max, pct: r2(r.pct), correct: r.correct, wrong: r.wrong, unanswered: r.unanswered,
  sections: Object.fromEntries(r.sections.map((s) => [s.name, s.score])), time_min: r1(r.time_min), violations: r.started ? r.violations : null,
  high_risk: r.proctor_high > 0, camera: r.started ? r.camera || 'on' : '', ended: r.submit_reason || '', retakes: r.retakes, ai_inr: r.ai_inr,
});

// Item analysis of the questions the selected candidates answered.
function questions(q) {
  const sel = select(q);
  const S = sel.rows.filter((r) => r.submitted && r.aid);
  if (!S.length) return { questions: [], topics: [], difficulty: [], submitted: 0 };
  const att = new Map();
  for (let i = 0; i < S.length; i += 500) {
    const part = S.slice(i, i + 500);
    for (const a of all(`SELECT id, answers, question_order FROM attempts WHERE id IN (${part.map(() => '?').join(',')})`, ...part.map((r) => r.aid))) att.set(a.id, a);
  }
  // Upper and lower 27% of candidates by percentage, for the discrimination index.
  const byPct = [...S].sort((a, b) => b.pct - a.pct);
  const k = Math.max(1, Math.round(S.length * 0.27));
  const upper = new Set(byPct.slice(0, k).map((r) => r.aid)), lower = new Set(byPct.slice(-k).map((r) => r.aid));
  const stats = new Map();
  for (const r of S) {
    const a = att.get(r.aid);
    if (!a) continue;
    const ans = JSON.parse(a.answers || '{}');
    for (const sec of JSON.parse(a.question_order || '[]')) for (const qid of sec.qids) {
      if (!stats.has(qid)) stats.set(qid, { qid, section: sec.name, served: 0, answered: 0, picks: {}, up: 0, upN: 0, lo: 0, loN: 0, answersOf: [] });
      const s = stats.get(qid);
      s.served++;
      const v = ans[qid];
      if (v !== undefined && v !== null) { s.answered++; s.picks[v] = (s.picks[v] || 0) + 1; }
      s.answersOf.push([r.aid, v]);
    }
  }
  const qids = [...stats.keys()];
  const qrows = new Map();
  for (let i = 0; i < qids.length; i += 500) {
    const part = qids.slice(i, i + 500);
    for (const x of all(`SELECT id, subject, topic, difficulty, text, options, correct_index FROM questions WHERE id IN (${part.map(() => '?').join(',')})`, ...part)) qrows.set(x.id, x);
  }
  const L = 'ABCDEFGH';
  const out = [];
  for (const s of stats.values()) {
    const qq = qrows.get(s.qid);
    if (!qq) continue;
    let correct = 0;
    for (const [aid, v] of s.answersOf) {
      const ok = v === qq.correct_index;
      if (ok) correct++;
      if (upper.has(aid)) { s.upN++; if (ok) s.up++; }
      if (lower.has(aid)) { s.loN++; if (ok) s.lo++; }
    }
    const nOpts = (() => { try { return JSON.parse(qq.options).length; } catch { return 4; } })();
    const dist = Array.from({ length: nOpts }, (_, i) => s.picks[i] || 0);
    let topWrong = -1;
    dist.forEach((c, i) => { if (i !== qq.correct_index && c > 0 && (topWrong < 0 || c > dist[topWrong])) topWrong = i; });
    const p = s.served ? (correct / s.served) * 100 : 0;
    const D = s.upN && s.loN ? s.up / s.upN - s.lo / s.loN : null;
    const flags = [];
    if (s.served >= 10) {
      if (p < 20) flags.push('Very hard');
      if (p > 90) flags.push('Very easy');
      if (topWrong >= 0 && dist[topWrong] > correct) flags.push('Check answer key');
      if (D !== null && D < 0) flags.push('Weak students did better');
      else if (D !== null && D < 0.1) flags.push('Does not separate');
      if ((s.served - s.answered) / s.served > 0.5) flags.push('Mostly skipped');
    }
    out.push({
      qid: s.qid, section: s.section, subject: qq.subject, topic: qq.topic || '', tagged: qq.difficulty, text: String(qq.text).replace(/\s+/g, ' ').slice(0, 220),
      key: L[qq.correct_index] || '?', served: s.served, answered: s.answered, correct, wrong: s.answered - correct, skipped: s.served - s.answered,
      correct_pct: r1(p), skipped_pct: pctOf(s.served - s.answered, s.served), accuracy_pct: pctOf(correct, s.answered),
      discrimination: D === null ? null : r2(D), dist: dist.map((c, i) => ({ opt: L[i], n: c, pct: pctOf(c, s.served) })),
      top_wrong: topWrong >= 0 ? `${L[topWrong]} (${pctOf(dist[topWrong], s.served)}%)` : '', level: p >= 70 ? 'Easy' : p >= 40 ? 'Medium' : 'Hard', flags,
    });
  }
  out.sort((a, b) => String(a.section).localeCompare(String(b.section)) || a.correct_pct - b.correct_pct);
  const agg = (keyOf) => {
    const m = new Map();
    for (const x of out) {
      const kk = keyOf(x);
      if (!m.has(kk)) m.set(kk, { questions: 0, served: 0, correct: 0, answered: 0, flagged: 0 });
      const g = m.get(kk);
      g.questions++; g.served += x.served; g.correct += x.correct; g.answered += x.answered; if (x.flags.length) g.flagged++;
    }
    return [...m.entries()].map(([kk, g]) => ({ key: kk, ...g, correct_pct: pctOf(g.correct, g.served), accuracy_pct: pctOf(g.correct, g.answered), skipped_pct: pctOf(g.served - g.answered, g.served) }));
  };
  const topics = agg((x) => `${x.section}|${x.topic || 'General'}`).map((t) => ({ ...t, section: t.key.split('|')[0], topic: t.key.split('|')[1] }))
    .sort((a, b) => a.section.localeCompare(b.section) || a.correct_pct - b.correct_pct);
  const difficulty = agg((x) => `${x.section}|${x.tagged}`).map((t) => ({ ...t, section: t.key.split('|')[0], tagged: t.key.split('|')[1] }))
    .sort((a, b) => a.section.localeCompare(b.section) || ['easy', 'medium', 'hard'].indexOf(a.tagged) - ['easy', 'medium', 'hard'].indexOf(b.tagged));
  return { submitted: S.length, questions: out, topics, difficulty };
}

// ---- Excel workbook of one selection ----
const PARAMS = [
  ['Participation', 'Candidates', 'candidates'], ['Participation', 'Registered', 'registered'], ['Participation', 'Registered %', 'registered_pct'],
  ['Participation', 'Started the exam', 'started'], ['Participation', 'Started %', 'started_pct'], ['Participation', 'Submitted', 'submitted'],
  ['Participation', 'Submitted %', 'submitted_pct'], ['Participation', 'Writing now', 'writing'], ['Participation', 'Not registered yet', 'not_registered'],
  ['Participation', 'Absent (date passed, not started)', 'absent'], ['Participation', 'Absent %', 'absent_pct'],
  ['Candidate type', TYPE.list, (m) => m.types.list], ['Candidate type', TYPE.spot, (m) => m.types.spot], ['Candidate type', TYPE.crm, (m) => m.types.crm], ['Candidate type', TYPE.self, (m) => m.types.self],
  ['Scores', 'Average score', 'avg_score'], ['Scores', 'Top score', 'top_score'], ['Scores', 'Average %', 'avg_pct'], ['Scores', 'Median %', 'median_pct'],
  ['Scores', 'Top %', 'top_pct'], ['Scores', 'Lowest %', 'min_pct'], ['Scores', 'Spread (standard deviation, % points)', 'sd_pct'], ['Scores', 'Zero or negative score', 'zero_or_less'],
  ...BANDS.map(([, label], i) => ['Score bands', label, (m) => m.bands[i].n]),
  ['Answers', 'Average correct', 'avg_correct'], ['Answers', 'Average wrong', 'avg_wrong'], ['Answers', 'Average unanswered', 'avg_unanswered'],
  ['Answers', 'Accuracy % (correct of attempted)', 'accuracy_pct'], ['Answers', 'Attempt % (attempted of questions)', 'attempt_pct'],
  ['Time', 'Average time (min)', 'avg_time_min'], ['Time', 'Median time (min)', 'median_time_min'],
  ['How the exam ended', 'Submitted by the candidate', 'ended_by_candidate'], ['How the exam ended', 'Time over (auto-submitted)', 'ended_time_over'],
  ['How the exam ended', 'Too many violations (auto-submitted)', 'ended_violations'], ['How the exam ended', 'Ended by admin / exam closed', 'ended_by_admin'],
  ['Integrity', 'Candidates with violations', 'with_violations'], ['Integrity', 'Average violations', 'avg_violations'], ['Integrity', 'AI flags raised', 'ai_flags'],
  ['Integrity', 'High-risk candidates (AI)', 'high_risk'], ['Integrity', 'High-risk %', 'high_risk_pct'],
  ['Integrity', 'Camera on', (m) => m.camera.on], ['Integrity', 'Wrote without camera', (m) => m.camera.none], ['Integrity', 'Camera lost during exam', (m) => m.camera.lost],
  ['Integrity', 'Retakes allowed', 'retakes'],
  ['Login', 'Login codes sent', 'otp_sent'], ['Login', 'Login codes failed', 'otp_failed'],
  ['AI proctoring', 'Candidates checked by AI', 'ai_students'], ['AI proctoring', 'AI checks', 'ai_checks'], ['AI proctoring', 'AI cost (₹, daily dollar rate)', 'ai_inr'],
  ['AI proctoring', 'AI cost per candidate (₹)', 'ai_per_student_inr'],
];
const val = (m, k) => { const v = typeof k === 'function' ? k(m) : m[k]; return v === null || v === undefined ? '' : v; };
const BREAK_COLS = [['Candidates', 'candidates'], ['Registered', 'registered'], ['Started', 'started'], ['Submitted', 'submitted'], ['Submitted %', 'submitted_pct'],
  ['Absent', 'absent'], ['Spot', (m) => m.types.spot], ['Average score', 'avg_score'], ['Average %', 'avg_pct'], ['Median %', 'median_pct'], ['Top %', 'top_pct'],
  ['Accuracy %', 'accuracy_pct'], ['Attempt %', 'attempt_pct'], ['Avg time (min)', 'avg_time_min'], ['Time over', 'ended_time_over'], ['Auto-submitted (violations)', 'ended_violations'],
  ['With violations', 'with_violations'], ['High-risk (AI)', 'high_risk'], ['No camera', (m) => m.camera.none], ['AI cost (₹)', 'ai_inr'], ['Retakes', 'retakes']];

function workbook(q) {
  const a = analysis({ ...q, limit: 5000 });
  const sel = select(q);
  const ranked = rankRows(sel.rows).map(candidateOut);
  const where = a.crumbs.length ? a.crumbs.map((c) => `${c.label}: ${c.name}`).join(' › ') : 'All exams';
  const note = `${where} · generated ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })} IST`;
  const m = a.summary;
  const sheets = [{ name: 'Summary', title: `Analysis — ${where}`, note, header: ['Area', 'Parameter', 'Value'], rows: PARAMS.map(([area, label, k]) => [area, label, val(m, k)]), kinds: ['text', 'text', 'dec'] }];
  const secNames = [...new Set(ranked.flatMap((r) => Object.keys(r.sections)))];
  // One breakdown sheet per grouping that splits the selection, so the whole drill-down is in one file.
  for (const d of [...PATH, 'type', 'city', 'zone', 'college', 'manager', 'course']) {
    if (a.crumbs.some((c) => c.dim === d)) continue;
    const groups = groupBy(sel.rows, d);
    if (groups.length < 2 || (groups.length === 1 && groups[0].key === '-')) continue;
    if (sheets.length >= 12) break;
    sheets.push({ name: `By ${DIMS[d].label}`.slice(0, 31).replace(/[\\/?*[\]:]/g, '-'), title: `${DIMS[d].label}-wise — ${where}`, note,
      header: [DIMS[d].label, ...BREAK_COLS.map((c) => c[0]), ...secNames.map((s) => `${s} avg`)],
      rows: groups.map((g) => [g.name, ...BREAK_COLS.map((c) => val(g, c[1])), ...secNames.map((s) => val(g.sections.find((x) => x.name === s) || {}, 'avg_score'))]),
      totals: ['Total', ...BREAK_COLS.map((c) => val(m, c[1])), ...secNames.map((s) => val(m.sections.find((x) => x.name === s) || {}, 'avg_score'))] });
  }
  sheets.push({ name: 'Sections', title: `Section-wise — ${where}`, note,
    header: ['Section', 'Candidates', 'Average score', 'Top score', 'Lowest score', 'Avg correct', 'Avg wrong', 'Avg unanswered', 'Accuracy %', 'Attempt %', 'Correct %', 'Zero or negative'],
    rows: m.sections.map((s) => [s.name, s.students, s.avg_score, s.top_score, s.min_score, s.avg_correct, s.avg_wrong, s.avg_unanswered, s.accuracy_pct, s.attempt_pct, s.correct_pct, s.zero_or_less]) });
  sheets.push({ name: 'Candidates', title: `Candidates in merit order — ${where}`, note,
    header: ['Rank', 'Name', 'Application No', 'Hall Ticket No', 'Type', 'Exam', 'Phase', 'Exam date', 'Slot', 'State', 'District', 'Centre', 'College', 'Status',
      'Score', 'Max', '%', 'Correct', 'Wrong', 'Unanswered', ...secNames, 'Time (min)', 'Violations', 'High-risk (AI)', 'Camera', 'Ended by', 'Retakes', 'AI cost (₹)'],
    rows: ranked.map((r) => [r.rank ?? '', r.full_name, r.application_no, r.hall_ticket_no, r.type, r.exam_code, r.phase, r.day || '', r.slot, r.state, r.district, r.centre, r.college, r.status,
      r.score ?? '', r.max, r.pct ?? '', r.correct ?? '', r.wrong ?? '', r.unanswered ?? '', ...secNames.map((s) => r.sections[s] ?? ''),
      r.time_min ?? '', r.violations ?? '', r.high_risk ? 'Yes' : '', r.camera, r.ended, r.retakes || '', r.ai_inr || '']) });
  const qa = questions(q);
  if (qa.questions.length) {
    sheets.push({ name: 'Questions', title: `Question analysis — ${where} (${qa.submitted} answer sheets)`, note: 'Correct % = difficulty (low = hard). Discrimination = top 27% minus bottom 27% correct (0.3+ good, below 0 = check).',
      header: ['Q id', 'Section', 'Topic', 'Tagged level', 'Found level', 'Question', 'Key', 'Served', 'Correct', 'Wrong', 'Skipped', 'Correct %', 'Accuracy %', 'Skipped %',
        'Discrimination', 'Most chosen wrong', ...['A', 'B', 'C', 'D'].map((o) => `Chose ${o} %`), 'Flags'],
      rows: qa.questions.map((x) => [x.qid, x.section, x.topic, x.tagged, x.level, x.text, x.key, x.served, x.correct, x.wrong, x.skipped, x.correct_pct, x.accuracy_pct, x.skipped_pct,
        x.discrimination ?? '', x.top_wrong, ...[0, 1, 2, 3].map((i) => (x.dist[i] ? x.dist[i].pct : '')), x.flags.join(', ')]),
      kinds: ['int', 'text', 'text', 'text', 'text', 'text', 'text', 'int', 'int', 'int', 'int', 'pct', 'pct', 'pct', 'dec', 'text', 'pct', 'pct', 'pct', 'pct', 'text'] });
    sheets.push({ name: 'Topics', title: `Topic-wise — ${where}`, note,
      header: ['Section', 'Topic', 'Questions', 'Responses', 'Correct %', 'Accuracy %', 'Skipped %', 'Flagged questions'],
      rows: qa.topics.map((t) => [t.section, t.topic, t.questions, t.served, t.correct_pct, t.accuracy_pct, t.skipped_pct, t.flagged]) });
    sheets.push({ name: 'Difficulty check', title: `Tagged difficulty vs how candidates found it — ${where}`, note: 'Easy questions should have a high correct %, hard ones a low one.',
      header: ['Section', 'Tagged level', 'Questions', 'Responses', 'Correct %', 'Accuracy %', 'Skipped %', 'Flagged questions'],
      rows: qa.difficulty.map((t) => [t.section, t.tagged, t.questions, t.served, t.correct_pct, t.accuracy_pct, t.skipped_pct, t.flagged]) });
  }
  const file = `analysis_${a.crumbs.map((c) => c.name).join('_') || 'all_exams'}.xlsx`.replace(/[^\w.-]+/g, '_').slice(0, 120);
  return { file, sheets };
}

module.exports = { DIMS, PATH, TYPE, analysis, questions, workbook, metrics, loadRows, rankRows, select, groupBy };
