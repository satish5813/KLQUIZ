// AI question generation for offline papers, run as a background job on the server so a long run is never cut off
// by the browser or Cloudflare (which gives up on a request after 100 seconds). One job can fill several subjects and
// difficulty levels at once: different subject/level pairs run side by side (up to PARALLEL Gemini calls at a time);
// the batches of one pair run one after another so the AI is told what it already wrote and does not repeat itself.
// New questions wait in the Question Bank for review (status 'pending'), as before.
const { db, all, get, run } = require('./db');
const { fail } = require('./security');
const gemini = require('./gemini');
const fx = require('./fx');

db.exec(`CREATE TABLE IF NOT EXISTS offline_gen_jobs (
  id INTEGER PRIMARY KEY,
  series_id INTEGER NOT NULL,
  admin TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  items TEXT NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_ogj_series ON offline_gen_jobs(series_id);`);
for (const [col, def] of [['mode', "TEXT NOT NULL DEFAULT 'fast'"], ['stage', 'TEXT']]) {
  if (!all('PRAGMA table_info(offline_gen_jobs)').some((c) => c.name === col)) db.exec(`ALTER TABLE offline_gen_jobs ADD COLUMN ${col} ${def}`);
}
// A fast run lives in this process: one still marked running after a restart was cut off. A bulk (low-cost) run is
// held by Google and is picked up again by init().
run("UPDATE offline_gen_jobs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?) WHERE status = 'running' AND mode = 'fast'", new Date().toISOString());

const BATCH = 15;
const PARALLEL = 6;
const LEVELS = ['easy', 'medium', 'hard'];
const MARGIN = 1.15; // the answer check drops some questions: ask for a little more than is short

const parseJob = (j) => j && ({ ...j, items: JSON.parse(j.items) });
const elapsedSec = (j) => Math.round(((j.finished_at ? Date.parse(j.finished_at) : Date.now()) - Date.parse(j.started_at)) / 1000);

function costUsd(s, from, to) {
  return get(`SELECT COALESCE(SUM(cost_usd), 0) c FROM ai_gen_usage WHERE exam_code = ? AND at >= ? AND at <= ?
    AND kind IN ('question_generation', 'answer_check')`, s.exam_code, from, to || '9999').c;
}

function jobView(s, j) {
  if (!j) return null;
  const usd = costUsd(s, j.started_at, j.finished_at);
  const requested = j.items.reduce((n, x) => n + x.count, 0);
  const added = j.items.reduce((n, x) => n + x.added, 0);
  return { id: j.id, mode: j.mode || 'fast', note: j.stage ? (JSON.parse(j.stage).note || '') : '', status: j.status, admin: j.admin, started_at: j.started_at, finished_at: j.finished_at, error: j.error,
    seconds: elapsedSec(j), requested, added, done: j.items.every((x) => x.done), items: j.items, cost_inr: fx.inrOn(usd, fx.istDay()) };
}

// How many more approved questions each subject and level needs for the next `phases` unbuilt phases, after what is
// still unused in the bank and what is waiting for review.
function plan(s, phases, mixCounts) {
  const built = get('SELECT COUNT(DISTINCT phase) n FROM offline_papers WHERE series_id = ?', s.id).n;
  const left = Math.max(0, s.phases - built);
  const n = Math.min(Math.max(1, Number(phases) || 1), Math.max(1, left));
  const rows = [];
  for (const sec of s.sections) {
    const want = mixCounts(sec.question_count, s);
    for (const level of LEVELS) {
      const need = want[level] * s.sets_per_phase * n;
      const free = get(`SELECT COUNT(*) n FROM questions q WHERE q.exam_code = ? AND q.subject = ? AND q.difficulty = ? AND q.status = 'approved'
        AND NOT EXISTS (SELECT 1 FROM offline_paper_questions o WHERE o.series_id = ? AND o.question_id = q.id)`, s.exam_code, sec.name, level, s.id).n;
      const pending = get(`SELECT COUNT(*) n FROM questions WHERE exam_code = ? AND subject = ? AND difficulty = ? AND status = 'pending'`, s.exam_code, sec.name, level).n;
      const short = Math.max(0, need - free - pending);
      rows.push({ section: sec.name, difficulty: level, need, free, pending, short, generate: short ? Math.min(2000, Math.ceil(short * MARGIN)) : 0 });
    }
  }
  return { phases: n, phases_left: left, rows, total_generate: rows.reduce((t, r) => t + r.generate, 0) };
}

const running = new Map(); // series id -> job id

function activeJob(seriesId) {
  return parseJob(get("SELECT * FROM offline_gen_jobs WHERE series_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1", seriesId));
}

// items: [{ section, difficulty, count }]
function start(s, items, admin, insertQuestion, mode = 'fast') {
  if (running.has(s.id) || activeJob(s.id)) fail(409, 'A generation run is already going on for this offline exam. Wait for it to finish.');
  const clean = [];
  for (const it of items || []) {
    const sec = s.sections.find((x) => x.name === it.section) || fail(400, `Unknown subject: ${it.section}`);
    const difficulty = LEVELS.includes(it.difficulty) ? it.difficulty : fail(400, 'Difficulty must be easy, medium or hard');
    const count = Math.floor(Number(it.count));
    if (!(count >= 1 && count <= 2000)) fail(400, 'Each subject and level: 1 to 2000 questions');
    const same = clean.find((x) => x.section === sec.name && x.difficulty === difficulty);
    if (same) same.count = Math.min(2000, same.count + count);
    else clean.push({ section: sec.name, difficulty, count, added: 0, dropped: 0, done: false, error: null });
  }
  if (!clean.length) fail(400, 'Nothing to generate');
  if (clean.reduce((n, x) => n + x.count, 0) > 8000) fail(400, 'At most 8000 questions in one run');
  const startedAt = new Date().toISOString();
  const id = run('INSERT INTO offline_gen_jobs (series_id, admin, started_at, items, mode) VALUES (?, ?, ?, ?, ?)', s.id, admin, startedAt, JSON.stringify(clean), mode === 'bulk' ? 'bulk' : 'fast').lastInsertRowid;
  running.set(s.id, id);
  if (mode === 'bulk') { runBulk(id, s, insertQuestion); return id; }
  const save = () => run('UPDATE offline_gen_jobs SET items = ? WHERE id = ?', JSON.stringify(clean), id);
  const examName = `${s.exam_name} — ${s.departments}`;

  // One subject/level pair: batches of up to 15, one after another.
  async function fill(it) {
    const sec = s.sections.find((x) => x.name === it.section);
    let tries = 0;
    while (it.added < it.count && tries < Math.ceil(it.count / BATCH) + 4) {
      tries++;
      const n = Math.min(BATCH, it.count - it.added);
      const existing = all('SELECT text FROM questions WHERE exam_code = ? AND subject = ? ORDER BY id DESC LIMIT 300', s.exam_code, sec.name).map((r) => r.text);
      try {
        const { questions: qs } = await gemini.generateQuestions({
          examName, subject: sec.name, syllabus: sec.syllabus, count: n, difficulty: it.difficulty, existing, examCode: s.exam_code,
        });
        const { passed, failed } = await gemini.verifyAnswers(qs, { examName, examCode: s.exam_code, subject: sec.name });
        let kept = 0;
        it.dropped += failed.length + (n - qs.length > 0 ? n - qs.length : 0);
        for (const i of passed) {
          const q = qs[i];
          if (get('SELECT 1 FROM questions WHERE exam_code = ? AND subject = ? AND text = ?', s.exam_code, sec.name, q.text)) { it.dropped++; continue; }
          insertQuestion({
            ...q, subject: sec.name, exam_code: s.exam_code, difficulty: it.difficulty,
            options: JSON.stringify(q.options), diagram: q.diagram ? JSON.stringify(q.diagram) : null, status: 'pending',
          }, 'gemini');
          it.added++;
          kept++;
          if (it.added >= it.count) break;
        }
        // The usage meter counts accepted questions on the subject's latest writing call.
        const last = get("SELECT id FROM ai_gen_usage WHERE kind = 'question_generation' AND exam_code = ? AND subject = ? ORDER BY id DESC LIMIT 1", s.exam_code, sec.name);
        if (last && kept) run('UPDATE ai_gen_usage SET questions = questions + ? WHERE id = ?', kept, last.id);
        it.error = null;
      } catch (e) {
        it.error = String(e.message || e).slice(0, 200);
        if (e.status && e.status !== 502) break; // configuration problem (no key, bad model): retrying will not help
      }
      save();
    }
    it.done = true;
    save();
  }

  (async () => {
    const queue = [...clean];
    const worker = async () => { while (queue.length) await fill(queue.shift()); };
    try {
      await Promise.all(Array.from({ length: Math.min(PARALLEL, clean.length) }, worker));
      run("UPDATE offline_gen_jobs SET status = 'done', finished_at = ?, items = ? WHERE id = ?", new Date().toISOString(), JSON.stringify(clean), id);
    } catch (e) {
      run("UPDATE offline_gen_jobs SET status = 'failed', finished_at = ?, items = ?, error = ? WHERE id = ?", new Date().toISOString(), JSON.stringify(clean), String(e.message || e).slice(0, 300), id);
    } finally {
      running.delete(s.id);
    }
  })();
  return id;
}


// ---------- low-cost bulk mode (Gemini Batch: half price, answered later) ----------
// Round: every question still missing is asked for in one Batch (15 per request; each request steered to a different
// syllabus topic so the parallel requests do not repeat each other), then every new question is answer-checked in a
// second Batch. Whatever is still short after the checks is asked for again, up to BULK_ROUNDS rounds. The state is
// kept in the job row, so a server restart picks the run up where it was.
const BULK_ROUNDS = 3;
const BULK_POLL_MS = Number(process.env.BULK_POLL_MS) || 60000;
const MAX_BATCH_BYTES = 12 * 1024 * 1024; // Google takes up to 20 MB of inline requests per batch
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const topicsOf = (syllabus) => String(syllabus || '').split(/\n|;|•/).map((t) => t.replace(/^[\s\-*\d.)]+/, '').trim()).filter((t) => t.length > 3).slice(0, 60);

async function submitAll(requests, name) {
  const names = [];
  let part = [], size = 0;
  const flush = async () => { if (part.length) names.push(await gemini.batchSubmit(part, name)); part = []; size = 0; };
  for (const r of requests) {
    const b = Buffer.byteLength(r.prompt) + 2000;
    if (size + b > MAX_BATCH_BYTES || part.length >= 1000) await flush();
    part.push(r); size += b;
  }
  await flush();
  return names;
}
async function waitAll(names, meterOf, setNote, label) {
  const out = new Map();
  for (const n of names) {
    for (;;) {
      const r = await gemini.batchPoll(n, { of: meterOf }).catch((e) => ({ error: e }));
      if (r.error) { setNote(`${label}: Gemini not reachable, retrying`); await sleep(BULK_POLL_MS); continue; }
      if (r.done) {
        if (!r.ok) throw new Error(`Gemini batch ended as ${r.state}`);
        for (const [k, v] of r.results) out.set(k, v);
        break;
      }
      const st = r.stats || {};
      setNote(`${label}: Google is working on it (${Number(st.successfulRequestCount || 0) + Number(st.failedRequestCount || 0)} of ${st.requestCount || '?'} parts done, batch ${names.indexOf(n) + 1} of ${names.length})`);
      await sleep(BULK_POLL_MS);
    }
  }
  return out;
}

async function runBulk(id, s, insertQuestion) {
  const j = parseJob(get('SELECT * FROM offline_gen_jobs WHERE id = ?', id));
  const items = j.items;
  let st = j.stage ? JSON.parse(j.stage) : { round: 1, step: 'gen', note: '' };
  const save = () => run('UPDATE offline_gen_jobs SET items = ?, stage = ? WHERE id = ?', JSON.stringify(items), JSON.stringify(st), id);
  const setNote = (n) => { st.note = n; save(); };
  const examName = `${s.exam_name} — ${s.departments}`;
  const secOf = (it) => s.sections.find((x) => x.name === it.section);
  const of = (k) => { const [t, i] = String(k).split('|'); return { kind: t === 'g' ? 'question_generation' : 'answer_check', exam_code: s.exam_code, subject: (items[Number(i)] || {}).section || '' }; };
  try {
    while (st.round <= BULK_ROUNDS && items.some((it) => it.added < it.count)) {
      if (st.step === 'gen') {
        if (!st.gen) {
          const reqs = [];
          items.forEach((it, i) => {
            const missing = it.count - it.added;
            if (missing <= 0) return;
            const sec = secOf(it);
            const topics = topicsOf(sec.syllabus);
            const existing = all('SELECT text FROM questions WHERE exam_code = ? AND subject = ? ORDER BY id DESC LIMIT 25', s.exam_code, sec.name).map((r) => r.text);
            const avoid = existing.map((t) => `- ${t.slice(0, 140)}`).join('\n');
            const parts = Math.ceil(missing / gemini.BATCH);
            for (let k = 0; k < parts; k++) {
              const n = Math.min(gemini.BATCH, missing - k * gemini.BATCH);
              const topic = topics.length ? topics[(k + st.round * 7) % topics.length] : '';
              const focus = `${topic ? `${topic}. ` : ''}This is part ${k + 1} of ${parts} written at the same time for this subject and level: choose different sub-topics and question styles from the other parts.`;
              reqs.push({ key: `g|${i}|${k}`, prompt: gemini.genPrompt({ examName, subject: sec.name, syllabus: sec.syllabus, n, difficulty: it.difficulty, focus, avoid }), schema: gemini.QUESTION_SCHEMA, temperature: 0.8 });
            }
          });
          setNote(`Round ${st.round}: sending ${reqs.length} writing requests to Google`);
          st.gen = await submitAll(reqs, `kl-${s.exam_code}-write-${id}-${st.round}`);
          setNote(`Round ${st.round}: writing questions`);
        }
        const res = await waitAll(st.gen, of, setNote, `Round ${st.round}: writing questions`);
        // The written questions per item, without repeats (already in the bank, or twice in this run).
        const seen = new Set();
        const cands = items.map(() => []);
        for (const [k, text] of res) {
          const i = Number(String(k).split('|')[1]);
          const it = items[i];
          if (!it) continue;
          if (!text) { it.dropped += gemini.BATCH; continue; }
          const { questions, rejected } = gemini.parseGenerated(text);
          it.dropped += rejected.length;
          for (const q of questions) {
            const key = gemini.norm(q.text);
            if (seen.has(key) || get('SELECT 1 FROM questions WHERE exam_code = ? AND subject = ? AND text = ?', s.exam_code, it.section, q.text)) { it.dropped++; continue; }
            seen.add(key);
            cands[i].push(q);
          }
        }
        st = { round: st.round, step: 'check', cands, note: '' };
        save();
      }
      if (st.step === 'check') {
        if (!st.check) {
          const reqs = [];
          st.cands.forEach((list, i) => {
            const sec = secOf(items[i]);
            for (let c = 0; c < list.length; c += 10) reqs.push({ key: `c|${i}|${c}`, prompt: gemini.checkPrompt(list.slice(c, c + 10), c, { examName, subject: sec.name }), schema: gemini.CHECK_SCHEMA, temperature: 0 });
          });
          if (!reqs.length) { st = { round: st.round + 1, step: 'gen', note: '' }; save(); continue; }
          setNote(`Round ${st.round}: sending ${reqs.length} answer-check requests to Google`);
          st.check = await submitAll(reqs, `kl-${s.exam_code}-check-${id}-${st.round}`);
          save();
        }
        const res = await waitAll(st.check, of, setNote, `Round ${st.round}: checking answers`);
        st.cands.forEach((list, i) => {
          const it = items[i];
          const passed = [], failed = [];
          for (let c = 0; c < list.length; c += 10) {
            let arr = null;
            try { arr = JSON.parse(res.get(`c|${i}|${c}`) || 'null'); } catch { arr = null; }
            gemini.judge(list.slice(c, c + 10), arr, c, passed, failed);
          }
          it.dropped += failed.length;
          let kept = 0;
          for (const k of passed) {
            if (it.added >= it.count) break;
            const q = list[k];
            if (get('SELECT 1 FROM questions WHERE exam_code = ? AND subject = ? AND text = ?', s.exam_code, it.section, q.text)) { it.dropped++; continue; }
            insertQuestion({ ...q, subject: it.section, exam_code: s.exam_code, difficulty: it.difficulty,
              options: JSON.stringify(q.options), diagram: q.diagram ? JSON.stringify(q.diagram) : null, status: 'pending' }, 'gemini');
            it.added++; kept++;
          }
          const last = get("SELECT id FROM ai_gen_usage WHERE kind = 'question_generation' AND exam_code = ? AND subject = ? ORDER BY id DESC LIMIT 1", s.exam_code, it.section);
          if (last && kept) run('UPDATE ai_gen_usage SET questions = questions + ? WHERE id = ?', kept, last.id);
        });
        st = { round: st.round + 1, step: 'gen', note: '' };
        save();
      }
    }
    items.forEach((it) => { it.done = true; });
    st = { round: st.round, step: 'done', note: '' };
    run("UPDATE offline_gen_jobs SET status = 'done', finished_at = ?, items = ?, stage = ? WHERE id = ?", new Date().toISOString(), JSON.stringify(items), JSON.stringify(st), id);
  } catch (e) {
    items.forEach((it) => { it.done = true; if (!it.error && it.added < it.count) it.error = 'stopped'; });
    run("UPDATE offline_gen_jobs SET status = 'failed', finished_at = ?, items = ?, error = ? WHERE id = ?", new Date().toISOString(), JSON.stringify(items), String(e.message || e).slice(0, 300), id);
  } finally {
    running.delete(s.id);
  }
}

// After a restart: carry on with the bulk runs Google is still holding.
function init(insertQuestion, loadSeries) {
  for (const j of all("SELECT id, series_id FROM offline_gen_jobs WHERE status = 'running' AND mode = 'bulk'")) {
    try { const s = loadSeries(j.series_id); running.set(s.id, j.id); runBulk(j.id, s, insertQuestion); } catch { /* exam deleted */ }
  }
}

// What a run is likely to cost and take, from this exam's own history: cost per accepted question per subject (AI
// questions of the last 30 days), and seconds per 15-question batch of earlier fast runs.
function estimate(s, items) {
  const since = new Date(Date.now() - 30 * 86400e3).toISOString();
  const sinceSql = since.replace('T', ' ').slice(0, 19);
  const costOf = (subject) => get(`SELECT COALESCE(SUM(cost_usd), 0) c FROM ai_gen_usage WHERE exam_code = ? AND at >= ? AND kind IN ('question_generation', 'answer_check')${subject ? ' AND subject = ?' : ''}`,
    ...[s.exam_code, since, ...(subject ? [subject] : [])]).c;
  const countOf = (subject) => get(`SELECT COUNT(*) n FROM questions WHERE exam_code = ? AND source = 'gemini' AND created_at >= ?${subject ? ' AND subject = ?' : ''}`,
    ...[s.exam_code, sinceSql, ...(subject ? [subject] : [])]).n;
  const allN = countOf();
  const allC = costOf();
  const fallback = allN >= 20 && allC > 0 ? allC / allN : 0.0045; // about ₹0.40 per question (Dec 2026)
  const perQ = (subject) => { const n = countOf(subject), c = costOf(subject); return n >= 20 && c > 0 ? c / n : fallback; };
  // Gemini 3.8 Flash costs double from 1 Jan 2027: history from before then is scaled up.
  const scale = gemini.pricePerM('gemini-3.8-flash')[0] / 0.75;
  let usd = 0, batches = 0, longest = 0;
  for (const it of items) {
    usd += it.count * perQ(it.section) * scale;
    const b = Math.ceil(it.count / gemini.BATCH);
    batches += b; longest = Math.max(longest, b);
  }
  const done = all("SELECT * FROM offline_gen_jobs WHERE mode = 'fast' AND status = 'done'").map(parseJob);
  const doneBatches = done.reduce((t, j) => t + j.items.reduce((u, x) => u + Math.ceil(x.added / gemini.BATCH), 0), 0);
  const doneLanes = done.reduce((t, j) => t + elapsedSec(j) * Math.min(PARALLEL, j.items.length), 0);
  const secPerBatch = doneBatches >= 5 ? Math.max(30, Math.min(240, doneLanes / doneBatches)) : 75;
  const fastSec = Math.round(Math.max(longest, Math.ceil(batches / PARALLEL)) * secPerBatch);
  const inr = (u) => fx.inrOn(u, fx.istDay());
  const total = items.reduce((t, x) => t + x.count, 0);
  const per = (u) => (total ? Math.round((inr(u) / total) * 100) / 100 : 0);
  return {
    questions: total,
    fast: { cost_inr: inr(usd), per_question_inr: per(usd), seconds: fastSec },
    bulk: { cost_inr: inr(usd / 2), per_question_inr: per(usd / 2), note: 'usually 15 minutes to a few hours; Google allows up to 24 hours' },
    price_rise_note: new Date() < new Date('2027-01-01T00:00:00Z') ? 'Gemini doubles its price on 1 Jan 2027, so questions generated before then cost half.' : '',
  };
}

const job = (s, id) => jobView(s, parseJob(get('SELECT * FROM offline_gen_jobs WHERE id = ? AND series_id = ?', Number(id), s.id)) || fail(404, 'Run not found'));
const latest = (s) => jobView(s, parseJob(get('SELECT * FROM offline_gen_jobs WHERE series_id = ? ORDER BY id DESC LIMIT 1', s.id)));

// AI questions of this exam, subject by subject: how many were written (approved / waiting / rejected), what they
// cost, the time spent by recorded runs, and how many more sets the unused approved questions can make.
function stats(s) {
  const per = s.sections.map((sec) => {
    const q = get(`SELECT COALESCE(SUM(status = 'approved'), 0) approved, COALESCE(SUM(status = 'pending'), 0) pending, COALESCE(SUM(status = 'rejected'), 0) rejected
      FROM questions WHERE exam_code = ? AND subject = ? AND source = 'gemini'`, s.exam_code, sec.name);
    const usd = get(`SELECT COALESCE(SUM(cost_usd), 0) c FROM ai_gen_usage WHERE exam_code = ? AND subject = ? AND kind IN ('question_generation', 'answer_check')`, s.exam_code, sec.name).c;
    const free = get(`SELECT COUNT(*) n FROM questions q WHERE q.exam_code = ? AND q.subject = ? AND q.status = 'approved'
      AND NOT EXISTS (SELECT 1 FROM offline_paper_questions o WHERE o.series_id = ? AND o.question_id = q.id)`, s.exam_code, sec.name, s.id).n;
    return { section: sec.name, ...q, generated: q.approved + q.pending + q.rejected, cost_inr: fx.inrOn(usd, fx.istDay()),
      free, sets_possible: sec.question_count ? Math.floor(free / sec.question_count) : 0 };
  });
  const jobs = all('SELECT * FROM offline_gen_jobs WHERE series_id = ?', s.id).map(parseJob);
  const seconds = jobs.reduce((t, j) => t + elapsedSec(j), 0);
  const sets = per.length ? Math.min(...per.map((p) => p.sets_possible)) : 0;
  return { per, runs: jobs.length, seconds, sets_possible: sets, phases_possible: Math.floor(sets / s.sets_per_phase),
    cost_inr: Math.round(per.reduce((t, p) => t + p.cost_inr, 0) * 100) / 100 };
}

module.exports = { plan, start, job, latest, stats, estimate, init };
