// Offline (pen-and-paper) question papers. A series is one exam pattern (KLEEE, KLGBS, KLNEET, KLBSAT, KLECET …)
// held offline in several phases, each phase with several sets (A, B, C, D). Every question appears in at most one
// paper of the series: no two sets of a phase share a question, and no phase repeats a question of another phase.
// The rule is enforced by the database itself (UNIQUE (series_id, question_id)), not only by the generator.
const { db, all, get, run, tx } = require('./db');
const { fail } = require('./security');

db.exec(`
CREATE TABLE IF NOT EXISTS offline_series (
  id INTEGER PRIMARY KEY,
  template_id INTEGER REFERENCES exam_templates(id) ON DELETE SET NULL,
  source_test_id INTEGER REFERENCES tests(id) ON DELETE SET NULL,
  exam_code TEXT NOT NULL,
  display_code TEXT NOT NULL DEFAULT '',
  exam_name TEXT NOT NULL,
  departments TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  year TEXT NOT NULL DEFAULT '2027',
  phases INTEGER NOT NULL,
  sets_per_phase INTEGER NOT NULL,
  duration_min INTEGER NOT NULL,
  marks_correct REAL NOT NULL DEFAULT 1,
  marks_wrong REAL NOT NULL DEFAULT 0,
  mix_easy INTEGER NOT NULL DEFAULT 30,
  mix_medium INTEGER NOT NULL DEFAULT 50,
  mix_hard INTEGER NOT NULL DEFAULT 20,
  sections TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS offline_papers (
  id INTEGER PRIMARY KEY,
  series_id INTEGER NOT NULL REFERENCES offline_series(id) ON DELETE CASCADE,
  phase INTEGER NOT NULL,
  set_code TEXT NOT NULL,
  built_at TEXT NOT NULL,
  built_by TEXT NOT NULL DEFAULT '',
  final_at TEXT,
  final_by TEXT,
  snapshot TEXT,
  UNIQUE (series_id, phase, set_code)
);
CREATE TABLE IF NOT EXISTS offline_paper_questions (
  paper_id INTEGER NOT NULL REFERENCES offline_papers(id) ON DELETE CASCADE,
  series_id INTEGER NOT NULL REFERENCES offline_series(id) ON DELETE CASCADE,
  section TEXT NOT NULL,
  sort INTEGER NOT NULL,
  question_id INTEGER NOT NULL REFERENCES questions(id),
  option_map TEXT NOT NULL DEFAULT '[0,1,2,3]',
  PRIMARY KEY (paper_id, question_id),
  UNIQUE (series_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_opq_question ON offline_paper_questions(question_id);
-- Pictures for the Word papers (diagrams, chemical-structure options), drawn by the admin's browser from the
-- question's SVG / SMILES code and kept per question; src_hash says which version of the code they show.
CREATE TABLE IF NOT EXISTS offline_images (
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  part TEXT NOT NULL,
  src_hash TEXT NOT NULL,
  png BLOB NOT NULL,
  dw INTEGER NOT NULL,
  dh INTEGER NOT NULL,
  PRIMARY KEY (question_id, part)
);
`);
const crypto = require('crypto');
const docx = require('./docx-paper');

const SET_CODES = 'ABCDEFGH'.split('');
const LEVELS = ['easy', 'medium', 'hard'];
const DEFAULT_INSTRUCTIONS = [
  'Write your Hall Ticket number and name in the boxes above before you begin.',
  'This booklet contains {total} multiple-choice questions. Each question has four options (A), (B), (C) and (D); only one is correct.',
  'Mark your answer on the OMR answer sheet only, by darkening the circle completely with a blue or black ball-point pen.',
  'Marking: {marks}.',
  'Mobile phones, calculators, smart watches and any electronic devices are not allowed in the examination hall.',
  'Rough work may be done only in the space provided in this booklet. Do not tear any page.',
  'Hand over the OMR answer sheet to the invigilator before leaving the hall. You may take this question booklet with you only if the invigilator permits.',
].join('\n');

const shuffle = (a) => {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};
const parseSeries = (s) => s && ({ ...s, sections: JSON.parse(s.sections) });
const loadSeries = (id) => parseSeries(get('SELECT * FROM offline_series WHERE id = ?', Number(id))) || fail(404, 'Offline exam not found');
const totalQuestions = (s) => s.sections.reduce((n, x) => n + x.question_count, 0);

function mixCounts(n, s) {
  const easy = Math.round((n * s.mix_easy) / 100);
  const hard = Math.round((n * s.mix_hard) / 100);
  return { easy, medium: Math.max(0, n - easy - hard), hard };
}

// Approved questions of each subject: in the bank, already used by this series, still free.
function capacity(s) {
  return s.sections.map((sec) => {
    const r = get(`SELECT COUNT(*) approved,
        COALESCE(SUM(EXISTS (SELECT 1 FROM offline_paper_questions o WHERE o.series_id = ? AND o.question_id = q.id)), 0) used
      FROM questions q WHERE q.exam_code = ? AND q.subject = ? AND q.status = 'approved'`, s.id, s.exam_code, sec.name);
    const free = r.approved - r.used;
    const perPhase = sec.question_count * s.sets_per_phase;
    return { section: sec.name, per_paper: sec.question_count, per_phase: perPhase, approved: r.approved, used: r.used,
      free, phases_possible: perPhase ? Math.floor(free / perPhase) : 0, needed_all: perPhase * s.phases };
  });
}

function summary(s) {
  const papers = all(`SELECT p.id, p.phase, p.set_code, p.built_at, p.built_by, p.final_at, p.final_by,
      (SELECT COUNT(*) FROM offline_paper_questions o WHERE o.paper_id = p.id) questions
    FROM offline_papers p WHERE p.series_id = ? ORDER BY p.phase, p.set_code`, s.id);
  const phases = [];
  for (let ph = 1; ph <= s.phases; ph++) {
    const sets = papers.filter((p) => p.phase === ph);
    phases.push({ phase: ph, sets, built: sets.length === s.sets_per_phase, final: sets.length > 0 && sets.every((p) => p.final_at) });
  }
  const cap = capacity(s);
  const built = phases.filter((p) => p.built).length;
  return { ...s, total_questions: totalQuestions(s), phase_list: phases, capacity: cap,
    phases_built: built, phases_more_possible: Math.min(...cap.map((c) => c.phases_possible)) };
}

function listSeries() {
  return all('SELECT * FROM offline_series ORDER BY id DESC').map(parseSeries).map((s) => {
    const r = get(`SELECT COUNT(DISTINCT phase) phases, SUM(final_at IS NOT NULL) final, COUNT(*) papers FROM offline_papers WHERE series_id = ?`, s.id);
    return { id: s.id, exam_code: s.exam_code, exam_name: s.exam_name, title: s.title, phases: s.phases, sets_per_phase: s.sets_per_phase,
      total_questions: totalQuestions(s), duration_min: s.duration_min, papers: r.papers, final_papers: r.final || 0, phases_started: r.phases };
  });
}

// Online exams an offline exam can be based on: their subjects, syllabus, duration, marks and difficulty mix are
// copied (e.g. "KLEEE 2027 — Online (Edmission)").
// The exams of the KL Admissions table (KLEEE, KLGBS, KLNEET, KLBSAT, KLECET by branch), each with the one online
// exam whose pattern and syllabus offline papers use: its "Online (Edmission)" exam, else its newest visible online
// exam. Phase/trial/sample exams and older sessions are not offered.
const EXAM_ORDER = ['KLEEE', 'KLGBS', 'KLNEET', 'KLBSAT', 'KLECET'];
function sourceTests() {
  const rows = all(`SELECT t.id, t.name, t.exam_code, t.duration_min, t.hidden, tp.id template_id, tp.code template_code, tp.name template_name,
      tp.departments, tp.mode,
      (SELECT group_concat(s.name || ' ' || s.question_count, ', ') FROM test_sections s WHERE s.test_id = t.id) pattern,
      (SELECT SUM(s.question_count) FROM test_sections s WHERE s.test_id = t.id) total
    FROM tests t JOIN exam_templates tp ON tp.id = t.template_id
    WHERE EXISTS (SELECT 1 FROM test_sections s WHERE s.test_id = t.id)`);
  const rank = (t) => (/Online \(Edmission\)/i.test(t.name) ? 0 : /Online/i.test(t.name) ? 1 : 2) * 10 + (t.hidden ? 5 : 0);
  const best = new Map();
  for (const t of rows) {
    if (/sample|trial|test\b|dummy|spot/i.test(t.name)) continue;
    const cur = best.get(t.template_id);
    if (!cur || rank(t) < rank(cur) || (rank(t) === rank(cur) && t.id > cur.id)) best.set(t.template_id, t);
  }
  return [...best.values()].map((t) => {
    const family = String(t.template_code).split('-')[0];
    const branch = t.template_code.includes('-') ? t.template_code.slice(family.length + 1) : '';
    return { id: t.id, name: t.name, exam: family, branch, template_code: t.template_code, exam_name: t.template_name.replace(/\s+—.*$/, ''),
      departments: branch ? String(t.departments).replace(/\s*\(.*\)$/, '') : t.departments, branch_name: branch ? (/\(([^)]+)\)/.exec(t.departments) || [])[1] || branch : '',
      mode: t.mode || 'ONLINE', duration_min: t.duration_min, pattern: t.pattern, total: t.total };
  }).filter((t) => EXAM_ORDER.includes(t.exam))
    .sort((a, b) => EXAM_ORDER.indexOf(a.exam) - EXAM_ORDER.indexOf(b.exam) || a.branch.localeCompare(b.branch));
}

function createSeries(body, admin) {
  const t = get('SELECT * FROM tests WHERE id = ?', Number(body.source_test_id)) || fail(400, 'Choose the online exam whose syllabus to use');
  const tpl = get('SELECT * FROM exam_templates WHERE id = ?', t.template_id) || {};
  const sections = all('SELECT id, name, question_count, syllabus FROM test_sections WHERE test_id = ? ORDER BY sort, id', t.id)
    .map((x) => ({ test_section_id: x.id, name: x.name, question_count: x.question_count, syllabus: x.syllabus || '' }));
  if (!sections.length) fail(400, 'That exam has no subjects');
  const int = (x, name, min, max, def) => {
    const n = x === undefined || x === '' || x === null ? def : Number(x);
    if (!Number.isInteger(n) || n < min || n > max) fail(400, `${name} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const phases = int(body.phases, 'Phases', 1, 20, 8);
  const sets = int(body.sets_per_phase, 'Sets per phase', 1, SET_CODES.length, 4);
  const code = tpl.code || t.exam_code;
  const year = String(body.year || '2027').trim().slice(0, 9);
  const label = code.includes('-') ? `${code.split('-')[0]} (${code.split('-').slice(1).join('-')})` : code;
  const title = String(body.title || `${label} ${year} — Offline`).trim().slice(0, 120);
  const id = run(`INSERT INTO offline_series (template_id, source_test_id, exam_code, display_code, exam_name, departments, title, year, phases, sets_per_phase,
      duration_min, marks_correct, marks_wrong, mix_easy, mix_medium, mix_hard, sections, instructions, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  tpl.id || null, t.id, t.exam_code, code, tpl.name ? `${tpl.name} (${code})` : t.name, tpl.departments || '', title, year, phases, sets,
  int(body.duration_min, 'Duration', 10, 600, t.duration_min), t.marks_correct, t.marks_wrong, t.mix_easy, t.mix_medium, t.mix_hard,
  JSON.stringify(sections), String(body.instructions || DEFAULT_INSTRUCTIONS).slice(0, 4000), admin).lastInsertRowid;
  return Number(id);
}

function updateSeries(id, body) {
  const s = loadSeries(id);
  const title = body.title !== undefined ? String(body.title).trim().slice(0, 120) || s.title : s.title;
  const instructions = body.instructions !== undefined ? String(body.instructions).slice(0, 4000) : s.instructions;
  let phases = s.phases;
  if (body.phases !== undefined) {
    phases = Number(body.phases);
    const maxBuilt = (get('SELECT MAX(phase) m FROM offline_papers WHERE series_id = ?', s.id) || {}).m || 0;
    if (!Number.isInteger(phases) || phases < Math.max(1, maxBuilt) || phases > 20) fail(400, `Phases must be from ${Math.max(1, maxBuilt)} to 20`);
  }
  run('UPDATE offline_series SET title = ?, instructions = ?, phases = ? WHERE id = ?', title, instructions, phases, s.id);
}

function deleteSeries(id) {
  const s = loadSeries(id);
  if (get('SELECT 1 FROM offline_papers WHERE series_id = ? AND final_at IS NOT NULL', s.id)) fail(409, 'Some papers are final (printed) and locked for good, so this offline exam cannot be deleted.');
  tx(() => {
    run('DELETE FROM offline_paper_questions WHERE series_id = ?', s.id);
    run('DELETE FROM offline_papers WHERE series_id = ?', s.id);
    run('DELETE FROM offline_series WHERE id = ?', s.id);
  });
  return s;
}

// How often each question was given to online candidates: offline papers take the least-seen questions first.
function onlineSeen(ids) {
  const m = new Map();
  if (!ids.length) return m;
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    all(`SELECT question_id, COUNT(*) n FROM attempt_questions WHERE question_id IN (${part.map(() => '?').join(',')}) GROUP BY question_id`, ...part)
      .forEach((r) => m.set(r.question_id, r.n));
  }
  return m;
}

// Builds (or rebuilds) all the sets of one phase. Only approved questions not used in any other paper of this series
// are taken. If any subject is short, nothing is saved and the shortfall is reported.
function buildPhase(id, phase, admin) {
  const s = loadSeries(id);
  const ph = Number(phase);
  if (!Number.isInteger(ph) || ph < 1 || ph > s.phases) fail(400, `Phase must be from 1 to ${s.phases}`);
  if (get('SELECT 1 FROM offline_papers WHERE series_id = ? AND phase = ? AND final_at IS NOT NULL', s.id, ph)) {
    fail(409, `Phase ${ph} is final (printed) and locked for good. It cannot be rebuilt.`);
  }
  const sets = s.sets_per_phase;
  return tx(() => {
    // Questions of this phase's old papers become free again; every other phase keeps its questions.
    run('DELETE FROM offline_paper_questions WHERE paper_id IN (SELECT id FROM offline_papers WHERE series_id = ? AND phase = ?)', s.id, ph);
    run('DELETE FROM offline_papers WHERE series_id = ? AND phase = ?', s.id, ph);
    const papers = SET_CODES.slice(0, sets).map(() => []); // per set: [{section, qids}]
    const shortages = [];
    const notes = [];
    for (const sec of s.sections) {
      const rows = all(`SELECT q.id, q.difficulty FROM questions q WHERE q.exam_code = ? AND q.subject = ? AND q.status = 'approved'
          AND NOT EXISTS (SELECT 1 FROM offline_paper_questions o WHERE o.series_id = ? AND o.question_id = q.id)`, s.exam_code, sec.name, s.id);
      const need = sec.question_count * sets;
      if (rows.length < need) { shortages.push(`${sec.name}: needs ${need}, only ${rows.length} unused approved questions left`); continue; }
      const seen = onlineSeen(rows.map((r) => r.id));
      const pools = {};
      for (const l of LEVELS) {
        pools[l] = shuffle(rows.filter((r) => r.difficulty === l).map((r) => r.id));
        pools[l].sort((a, b) => (seen.get(a) || 0) - (seen.get(b) || 0)); // stable: random among equally seen
      }
      const other = rows.filter((r) => !LEVELS.includes(r.difficulty)).map((r) => r.id);
      const want = mixCounts(sec.question_count, s);
      const perSet = papers.map(() => []);
      let short = 0;
      for (const l of LEVELS) {
        const take = shuffle(pools[l].splice(0, want[l] * sets));
        // Deal round-robin so each set gets the same number of questions of this level.
        take.forEach((qid, i) => perSet[i % sets].push(qid));
        short += want[l] * sets - take.length;
      }
      if (short > 0) notes.push(`${sec.name}: difficulty mix not exact (${short} questions taken from other levels)`);
      const rest = [...pools.medium, ...pools.easy, ...pools.hard, ...other];
      for (let k = 0; k < sets; k++) {
        while (perSet[k].length < sec.question_count && rest.length) perSet[k].push(rest.shift());
        papers[k].push({ section: sec.name, qids: shuffle(perSet[k]) });
      }
    }
    if (shortages.length) {
      fail(409, `Not enough questions for Phase ${ph} (${sets} sets × ${totalQuestions(s)} questions, no repeats). ${shortages.join('; ')}. Nothing was changed.`);
    }
    const now = new Date().toISOString();
    papers.forEach((secs, k) => {
      const pid = run('INSERT INTO offline_papers (series_id, phase, set_code, built_at, built_by) VALUES (?, ?, ?, ?, ?)',
        s.id, ph, SET_CODES[k], now, admin).lastInsertRowid;
      let sort = 0;
      for (const { section, qids } of secs) {
        for (const qid of qids) {
          run('INSERT INTO offline_paper_questions (paper_id, series_id, section, sort, question_id, option_map) VALUES (?, ?, ?, ?, ?, ?)',
            pid, s.id, section, sort++, qid, JSON.stringify(shuffle([0, 1, 2, 3])));
        }
      }
    });
    return { phase: ph, sets, questions_per_set: totalQuestions(s), notes };
  });
}

// Builds every phase that is not built yet, in order (built and final phases are left as they are). Stops at the
// first phase the bank is too short for; the phases before it stay built.
function buildAll(id, admin) {
  const s = loadSeries(id);
  const builtPhases = new Set(all('SELECT DISTINCT phase FROM offline_papers WHERE series_id = ?', s.id).map((r) => r.phase));
  const built = [];
  let stopped = null;
  for (let ph = 1; ph <= s.phases; ph++) {
    if (builtPhases.has(ph)) continue;
    try { built.push(buildPhase(s.id, ph, admin).phase); } catch (e) { stopped = { phase: ph, reason: e.message }; break; }
  }
  return { built, stopped, sets: s.sets_per_phase, questions_per_set: totalQuestions(s) };
}

// One paper with its questions in print order (options already in the paper's order; key = the correct letter).
function paperContent(p) {
  if (p.snapshot) return JSON.parse(p.snapshot);
  const rows = all(`SELECT o.section, o.sort, o.option_map, q.id, q.text, q.options, q.correct_index, q.diagram, q.options_format, q.difficulty, q.topic
    FROM offline_paper_questions o JOIN questions q ON q.id = o.question_id WHERE o.paper_id = ? ORDER BY o.sort`, p.id);
  return rows.map((r, i) => {
    const opts = JSON.parse(r.options);
    const map = JSON.parse(r.option_map); // map[k] = bank index printed at position k
    return { no: i + 1, section: r.section, question_id: r.id, text: r.text, diagram: r.diagram ? JSON.parse(r.diagram) : null,
      options_format: r.options_format, options: map.map((k) => opts[k]), option_src: map, answer: 'ABCD'[map.indexOf(r.correct_index)],
      difficulty: r.difficulty, topic: r.topic };
  });
}

function phaseDoc(id, phase) {
  const s = loadSeries(id);
  const ph = Number(phase);
  const papers = all('SELECT * FROM offline_papers WHERE series_id = ? AND phase = ? ORDER BY set_code', s.id, ph);
  if (!papers.length) fail(404, `Phase ${ph} has not been built yet`);
  return {
    series: { id: s.id, exam_code: s.exam_code, exam_code_display: s.display_code || s.exam_code, exam_name: s.exam_name, departments: s.departments, title: s.title, year: s.year,
      duration_min: s.duration_min, marks_correct: s.marks_correct, marks_wrong: s.marks_wrong, sections: s.sections,
      instructions: s.instructions, total_questions: totalQuestions(s) },
    phase: ph,
    papers: papers.map((p) => ({ id: p.id, set_code: p.set_code, final_at: p.final_at, built_at: p.built_at, questions: paperContent(p) })),
  };
}

// Final: the paper's content is frozen as printed (later edits in the bank do not change it); it can never be rebuilt or unlocked.
function setFinal(id, phase, final, admin) {
  const s = loadSeries(id);
  const ph = Number(phase);
  const papers = all('SELECT * FROM offline_papers WHERE series_id = ? AND phase = ?', s.id, ph);
  if (papers.length !== s.sets_per_phase) fail(409, `Build all ${s.sets_per_phase} sets of Phase ${ph} first`);
  // Final is for good: once a phase is marked final nobody can unlock, rebuild or change its papers.
  if (!final) fail(403, `Phase ${ph} is final and locked for good. It cannot be unlocked.`);
  tx(() => papers.forEach((p) => {
    if (!p.final_at) run('UPDATE offline_papers SET final_at = ?, final_by = ?, snapshot = ? WHERE id = ?', new Date().toISOString(), admin, JSON.stringify(paperContent(p)), p.id);
  }));
  return s;
}

// Checks the no-repeat rule over the whole series (also guaranteed by the UNIQUE index).
function verify(id) {
  const s = loadSeries(id);
  const dup = get('SELECT COUNT(*) n FROM (SELECT question_id FROM offline_paper_questions WHERE series_id = ? GROUP BY question_id HAVING COUNT(*) > 1)', s.id).n;
  const papers = all('SELECT p.phase, p.set_code, COUNT(o.question_id) n FROM offline_papers p LEFT JOIN offline_paper_questions o ON o.paper_id = p.id WHERE p.series_id = ? GROUP BY p.id', s.id);
  return { repeated_questions: dup, papers: papers.length, complete: papers.every((p) => p.n === totalQuestions(s)) };
}

// ---------- pictures and Word files ----------
const hash = (x) => crypto.createHash('sha1').update(String(x)).digest('hex').slice(0, 16);
// Pictures a phase's papers need: every diagram, and the four options of chemical-structure questions.
function imageParts(doc) {
  const parts = [];
  for (const p of doc.papers) {
    for (const q of p.questions) {
      if (q.diagram && q.diagram.code) parts.push({ question_id: q.question_id, part: 'diagram', kind: q.diagram.kind === 'smiles' ? 'smiles' : 'svg', code: q.diagram.code, src_hash: hash(`${q.diagram.kind}:${q.diagram.code}`) });
      if (q.options_format === 'smiles') {
        q.option_src.forEach((k, pos) => parts.push({ question_id: q.question_id, part: `opt${k}`, kind: 'smiles', code: q.options[pos], src_hash: hash(`smiles:${q.options[pos]}`) }));
      }
    }
  }
  return parts;
}
function missingImages(id, phase) {
  const parts = imageParts(phaseDoc(id, phase));
  return parts.filter((x) => !get('SELECT 1 FROM offline_images WHERE question_id = ? AND part = ? AND src_hash = ?', x.question_id, x.part, x.src_hash));
}
// Saves pictures drawn by the browser; each must be a PNG of a picture the phase actually needs.
function saveImages(id, phase, items) {
  const wanted = new Map(imageParts(phaseDoc(id, phase)).map((x) => [`${x.question_id}:${x.part}`, x]));
  let saved = 0;
  tx(() => items.forEach((it) => {
    const w = wanted.get(`${Number(it.question_id)}:${String(it.part)}`);
    if (!w) fail(400, 'Unexpected picture');
    const png = Buffer.from(String(it.png || '').replace(/^data:image\/png;base64,/, ''), 'base64');
    const sz = docx.pngSize(png);
    if (!sz || png.length > 3e6) fail(400, 'Invalid picture');
    const dw = Math.min(Math.max(Number(it.dw) || sz.w, 20), 800), dh = Math.min(Math.max(Number(it.dh) || sz.h, 20), 900);
    run(`INSERT INTO offline_images (question_id, part, src_hash, png, dw, dh) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (question_id, part) DO UPDATE SET src_hash = excluded.src_hash, png = excluded.png, dw = excluded.dw, dh = excluded.dh`,
    w.question_id, w.part, w.src_hash, png, Math.round(dw), Math.round(dh));
    saved++;
  }));
  return saved;
}
function imagesFor(doc) {
  const m = new Map();
  for (const x of imageParts(doc)) {
    const r = get('SELECT png, dw, dh FROM offline_images WHERE question_id = ? AND part = ? AND src_hash = ?', x.question_id, x.part, x.src_hash);
    if (r) {
      const png = Buffer.from(r.png);
      m.set(`${x.question_id}:${x.part}`, { png, ...docx.pngSize(png), dw: r.dw, dh: r.dh });
    }
  }
  return m;
}

const fileBase = (doc) => `${doc.series.exam_code_display}_${doc.series.year}_PHASE_${doc.phase}`.replace(/[^\w-]+/g, '_');
// Word files of one phase: kind 'paper' | 'key' for one set, or 'all' = every set's paper and key in one ZIP.
function phaseFiles(id, phase, kind, setCode) {
  const doc = phaseDoc(id, phase);
  if (missingImages(id, phase).length) fail(409, 'Diagrams are not ready yet. Open the phase again to prepare them.');
  const images = imagesFor(doc);
  const one = (p, k) => {
    const setNo = docx.setNoOf(doc.phase, p.set_code);
    const name = `${doc.series.exam_code_display}_${doc.series.year}_SET_${setNo}${k === 'key' ? '_ANSWER_KEY' : ''}.docx`.replace(/[^\w.-]+/g, '_');
    const buf = k === 'key' ? docx.answerKey(doc.series, doc.phase, p) : docx.questionPaper(doc.series, doc.phase, p, images);
    return [name, buf];
  };
  if (kind === 'all') {
    const files = doc.papers.flatMap((p) => [one(p, 'paper'), one(p, 'key')]);
    return { name: `${fileBase(doc)}_ALL_SETS.zip`, type: 'application/zip', data: require('./xlsx').zip(files) };
  }
  const p = doc.papers.find((x) => x.set_code === String(setCode)) || fail(404, 'Set not found');
  const [name, data] = one(p, kind === 'key' ? 'key' : 'paper');
  return { name, type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data };
}

const inOfflinePaper = (qid) => !!get('SELECT 1 FROM offline_paper_questions WHERE question_id = ? LIMIT 1', qid);

module.exports = { buildAll, mixCounts, missingImages, saveImages, phaseFiles, sourceTests, listSeries, createSeries, updateSeries, deleteSeries, summary, loadSeries, buildPhase, phaseDoc, setFinal, verify, inOfflinePaper, DEFAULT_INSTRUCTIONS };
