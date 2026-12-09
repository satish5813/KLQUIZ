// Offline question papers: build phases of printed MCQ papers (sets A, B, C, D …) with no question repeated in any
// set or phase, generate and check new questions with AI from the online exam's syllabus, and download each set's
// question paper and its own answer key as Word files.
(function () {
  const { api, el, clear, $, toast, confirmBox, withBusy, fmtDate } = KL;
  const view = $('#view');
  const API = '/api/admin/offline';

  const handle = (fn) => async (...a) => {
    try { return await fn(...a); } catch (e) {
      if (e.status === 401) { location.href = '/admin/login.html'; return undefined; }
      if (e.status === 423) { lockScreen(); return undefined; }
      toast(e.message, 'error');
      return undefined;
    }
  };
  const pageHead = (title, sub, actions) => el('div.page-head', [
    el('div', [el('h1', { text: title }), sub ? el('div.sub', { text: sub }) : null]),
    actions ? el('div.row', actions) : null,
  ]);
  const field = (label, input, hint) => el('div.field', [el('label', { text: label }), input, hint ? el('div.hint', { text: hint }) : null]);
  const setNo = (phase, code) => `${phase}${code}`;

  async function boot() {
    let me;
    try { me = await api('/api/admin/me'); } catch { location.href = '/admin/login.html'; return; }
    $('#who').textContent = `Signed in as ${me.username}`;
    $('#logoutBtn').addEventListener('click', async () => {
      await api('/api/admin/logout', { method: 'POST' }).catch(() => {});
      location.href = '/admin/login.html';
    });
    if (me.role === 'proctor') {
      clear(view).append(el('div.alert.warn', { text: 'Offline question papers are open only to exam administrators.' }));
      return;
    }
    window.addEventListener('hashchange', route);
    const acc = await api('/api/admin/offline-access').catch(() => ({ open: false }));
    if (!acc.open) { lockScreen(acc.sent_to); return; }
    route();
  }

  // Offline papers open only with a one-time code mailed to the Controller of Examinations.
  function lockScreen(to = 'coe@kluniversity.in') {
    const code = el('input', { type: 'text', inputmode: 'numeric', maxlength: 6, autocomplete: 'one-time-code', placeholder: '6-digit code' });
    const msg = el('div.small.mt');
    const send = el('button.btn', { type: 'button', text: 'Send access code' });
    const ok = el('button.btn.green', { type: 'button', text: 'Open offline papers' });
    send.addEventListener('click', handle(() => withBusy(send, async () => {
      const r = await api('/api/admin/offline-access/send', { method: 'POST' });
      clear(msg).append(el('span', { text: `Code sent to ${r.sent_to}. It is valid for 10 minutes. Ask the Controller of Examinations for it.` }));
      send.textContent = 'Send a new code';
      code.focus();
    })));
    const verifyCode = handle(() => withBusy(ok, async () => {
      await api('/api/admin/offline-access/verify', { method: 'POST', body: { code: code.value.trim() } });
      toast('Offline papers opened for 4 hours', 'success');
      route();
    }));
    ok.addEventListener('click', verifyCode);
    code.addEventListener('keydown', (e) => { if (e.key === 'Enter') verifyCode(); });
    clear(view).append(el('div.card.off-lock', [
      el('div.card-title', { text: 'Offline question papers are locked' }),
      el('p', { text: `Only the Examination Section can open the offline question papers. A one-time access code is emailed to ${to}; nobody else receives it.` }),
      el('div.row', [send]),
      el('div.row.mt', [field('Access code', code), el('div.field', [el('label', { text: ' ' }), ok])]),
      msg,
    ]));
  }

  function route() {
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    clear(view).append(el('div.row', [el('span.spinner.dark'), el('span.muted', { text: 'Loading…' })]));
    if (parts[0] === 's' && parts[2] === 'p') handle(previewPage)(Number(parts[1]), Number(parts[3]));
    else if (parts[0] === 's') handle(seriesPage)(Number(parts[1]));
    else handle(listPage)();
  }

  // ---------------- list ----------------
  async function listPage() {
    const [list, sources] = await Promise.all([api(`${API}/series`), api(`${API}/sources`)]);
    const rows = list.map((s) => el('tr', [
      el('td', [el('a', { href: `#/s/${s.id}`, text: s.title }), el('div.small.muted', { text: s.exam_name })]),
      el('td', { text: `${s.phases} × ${s.sets_per_phase}` }),
      el('td', { text: `${s.total_questions} MCQs · ${s.duration_min} min` }),
      el('td', { text: `${s.phases_started || 0} of ${s.phases}` }),
      el('td', { text: `${s.final_papers} of ${s.phases * s.sets_per_phase}` }),
      el('td', [el('a.btn.sm', { href: `#/s/${s.id}`, text: 'Open' })]),
    ]));
    clear(view).append(
      pageHead('Offline Question Papers', 'Printed MCQ papers for exams held in the examination hall. Each set gets its own question paper and answer key (Word).'),
      el('div.card', [
        el('div.card-title', { text: 'Offline exams' }),
        list.length ? el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Offline exam', 'Phases × sets', 'Paper', 'Phases built', 'Final (printed)', ''].map((h) => el('th', { text: h })))),
          el('tbody', rows),
        ])) : el('p.muted', { text: 'No offline exam yet. Create one below.' }),
      ]),
      newSeriesCard(sources),
    );
  }

  // The KL Admissions exams (one tile each; KLECET picks its branch), then phases, sets and year.
  function newSeriesCard(sources) {
    const exams = [];
    for (const t of sources) {
      let e = exams.find((x) => x.exam === t.exam);
      if (!e) exams.push(e = { exam: t.exam, rows: [] });
      e.rows.push(t);
    }
    if (!exams.length) return el('div.card.mt', [el('div.card-title', { text: 'New offline exam' }), el('p.muted', { text: 'No online exam with subjects is set up yet.' })]);
    const hrs = (m) => (m % 60 ? `${Math.floor(m / 60)} Hrs ${m % 60} Min` : `${m / 60} Hrs`);
    let chosen = exams[0];
    const phases = el('input', { type: 'number', min: 1, max: 20, value: 8 });
    const sets = el('input', { type: 'number', min: 1, max: 8, value: 4 });
    const year = el('input', { type: 'text', value: '2027', maxlength: 9 });
    const title = el('input', { type: 'text', maxlength: 120 });
    const summary = el('div.off-summary');
    const tiles = exams.map((e) => {
      const branch = e.rows.length > 1
        ? el('select.off-branch', { title: 'Branch' }, e.rows.map((t) => el('option', { value: t.id, text: t.branch })))
        : null;
      const cur = () => (branch ? e.rows.find((t) => String(t.id) === branch.value) : e.rows[0]);
      const pills = el('div.off-pills');
      const meta = el('div.off-tile-meta');
      const depts = el('div.off-depts');
      const paint = () => {
        const t = cur();
        depts.textContent = t.branch_name ? `${t.departments} · ${t.branch_name}` : t.departments;
        clear(pills).append(...String(t.pattern || '').split(', ').map((p) => el('span.off-pill', { text: p })));
        meta.textContent = `${t.total} MCQs · ${hrs(t.duration_min)}`;
      };
      const offline = /OFFLINE/i.test(e.rows[0].mode);
      const tile = el('div.off-tile', { tabindex: 0, role: 'radio' }, [
        el('div.off-tile-top', [el('span.off-code', { text: e.exam }), el(`span.off-mode${offline ? '.both' : ''}`, { text: offline ? 'Online / Offline' : 'Online' })]),
        depts,
        branch ? el('div.off-branch-row', [el('span.small.muted', { text: 'Branch' }), branch]) : null,
        pills, meta,
      ]);
      e.tile = tile; e.cur = cur;
      paint();
      const choose = () => { chosen = e; refresh(); };
      tile.addEventListener('click', choose);
      tile.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); choose(); } });
      if (branch) {
        branch.addEventListener('click', (ev) => ev.stopPropagation());
        branch.addEventListener('change', () => { paint(); chosen = e; refresh(); });
      }
      return tile;
    });
    const refresh = () => {
      for (const e of exams) { e.tile.classList.toggle('on', e === chosen); e.tile.setAttribute('aria-checked', String(e === chosen)); }
      const t = chosen.cur();
      const label = t.branch ? `${t.exam} (${t.branch})` : t.exam;
      title.placeholder = `${label} ${year.value || '2027'} — Offline`;
      const p = Number(phases.value) || 0, s = Number(sets.value) || 0;
      summary.textContent = `${label}: ${p} phase(s) × ${s} set(s) = ${p * s} question papers, each with its own answer key. `
        + `${(p * s * t.total).toLocaleString('en-IN')} different questions in all — none repeated in any set or phase.`;
    };
    for (const x of [phases, sets, year]) x.addEventListener('input', refresh);
    refresh();
    const btn = el('button.btn', { type: 'button', text: 'Create offline exam' });
    btn.addEventListener('click', handle(() => withBusy(btn, async () => {
      const r = await api(`${API}/series`, { method: 'POST', body: { source_test_id: chosen.cur().id, phases: Number(phases.value), sets_per_phase: Number(sets.value), year: year.value, title: title.value } });
      toast('Offline exam created', 'success');
      location.hash = `#/s/${r.id}`;
    })));
    return el('div.card.mt', [
      el('div.card-title', { text: 'New offline exam' }),
      el('p.small.muted', { text: 'Choose the exam. Its subjects, number of questions, syllabus, duration and marks are taken from the online (Edmission) exam, and questions come from its approved question bank. MCQs only.' }),
      el('div.off-tiles', { role: 'radiogroup', 'aria-label': 'Exam' }, tiles),
      el('div.off-form', [
        field('Phases', phases),
        field('Sets per phase', sets, 'Sets A, B, C, D …'),
        field('Year', year),
        field('Title (optional)', title),
      ]),
      summary,
      el('div.row.mt', [btn]),
    ]);
  }

  // ---------------- one offline exam ----------------
  async function seriesPage(id) {
    const s = await api(`${API}/series/${id}`);
    const v = await api(`${API}/series/${id}/verify`);
    const head = pageHead(s.title, `${s.exam_name} · For admission into ${s.departments || '—'} · ${s.total_questions} MCQs · ${s.duration_min} minutes`, [
      el('a.btn.secondary.sm', { href: '#/', text: '← All offline exams' }),
    ]);
    const pattern = s.sections.map((x) => `${x.name} ${x.question_count}`).join(' · ');
    const summary = el('div.card', [
      el('div.card-title', { text: 'Pattern and rules' }),
      el('table.table.kv', el('tbody', [
        ['Test pattern', `${s.total_questions} MCQs — ${pattern}`],
        ['Phases × sets', `${s.phases} phases × ${s.sets_per_phase} sets (SET NO 1A … ${s.phases}${'ABCDEFGH'[s.sets_per_phase - 1]})`],
        ['Questions needed (all phases)', `${s.total_questions * s.sets_per_phase * s.phases} different questions — none repeated in any set or phase`],
        ['Marks', `+${s.marks_correct} per correct answer${s.marks_wrong ? `, ${s.marks_wrong} per wrong answer` : ', no negative marking'} · difficulty mix ${s.mix_easy}/${s.mix_medium}/${s.mix_hard} (easy/medium/hard)`],
        ['Repeat check', v.repeated_questions === 0 ? `✓ No question repeated across the ${v.papers} papers built so far` : `✗ ${v.repeated_questions} questions repeated — contact support`],
      ].map(([k, val]) => el('tr', [el('th', { text: k }), el('td', { text: val })])))),
    ]);
    const [st, pl, last] = await Promise.all([api(`${API}/series/${id}/ai-stats`), api(`${API}/series/${id}/generate/plan?phases=1`), api(`${API}/series/${id}/generate/latest`)]);
    clear(view).append(head, summary, capacityCard(s, st), aiCard(s, st, pl, last), phasesCard(s), syllabusCard(s));
  }

  const mins = (sec) => (sec >= 3600 ? `${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min` : sec >= 60 ? `${Math.floor(sec / 60)} min ${sec % 60} s` : `${sec} s`);
  const LEVEL = { easy: 'Easy', medium: 'Medium', hard: 'Hard' };
  const thead = (cols) => el('thead', el('tr', cols.map(([h, n]) => el(`th${n ? '.num' : ''}`, { text: h }))));

  function capacityCard(s, st) {
    const allNeed = s.capacity.map((c) => Math.max(0, c.needed_all - c.used - c.free));
    const rows = s.capacity.map((c, i) => {
      const a = st.per.find((x) => x.section === c.section) || {};
      return el('tr', [
        el('td', { text: c.section }),
        el('td.num', { text: c.per_paper }),
        el('td.num', { text: c.approved }),
        el('td.num', { text: c.used }),
        el('td.num', { text: c.free }),
        el(`td.num.${a.sets_possible > 0 ? 'ok' : 'short'}`, { text: a.sets_possible ?? '—' }),
        el(`td.num.${c.phases_possible > 0 ? 'ok' : 'short'}`, { text: c.phases_possible }),
        el(`td.num.${allNeed[i] ? 'short' : 'ok'}`, { text: allNeed[i] ? `${allNeed[i]} more` : 'Enough' }),
      ]);
    });
    return el('div.card.mt', [
      el('div.card-title', { text: 'Question bank for this offline exam' }),
      el('div.table-wrap', el('table.table.off-cap', [
        thead([['Subject'], ['Per paper', 1], ['Approved in bank', 1], ['Used in papers', 1], ['Unused', 1], ['Sets possible', 1], ['Phases possible', 1], ['For all phases', 1]]),
        el('tbody', rows),
      ])),
      el('div.off-note', { text: `With the unused approved questions you can still build ${st.sets_possible} more set${st.sets_possible === 1 ? '' : 's'} (${st.phases_possible} more phase${st.phases_possible === 1 ? '' : 's'} of ${s.sets_per_phase} sets). The subject with the fewest questions decides.` }),
      el('div.off-note.muted', { text: 'Only approved questions not used in any other set or phase of this offline exam are taken. Questions seen by the fewest online candidates are taken first.' }),
    ]);
  }

  // AI questions: what was written so far (count, cost, time), one-click filling of the next phase(s), and single runs.
  // Every run works in the background on the server, so it is never cut off by Cloudflare's 100-second limit (524).
  function aiCard(s, st, pl, last) {
    const statsRows = st.per.map((a) => el('tr', [
      el('td', { text: a.section }), el('td.num', { text: a.generated }), el('td.num', { text: a.approved }),
      el('td.num', { text: a.pending }), el('td.num', { text: a.rejected }), el('td.num', { text: `₹${a.cost_inr.toFixed(2)}` }),
    ]));
    const tot = st.per.reduce((t, a) => ({ g: t.g + a.generated, ap: t.ap + a.approved, p: t.p + a.pending, r: t.r + a.rejected }), { g: 0, ap: 0, p: 0, r: 0 });
    statsRows.push(el('tr', [el('th', { text: 'Total' }), el('th.num', { text: tot.g }), el('th.num', { text: tot.ap }), el('th.num', { text: tot.p }), el('th.num', { text: tot.r }), el('th.num', { text: `₹${st.cost_inr.toFixed(2)}` })]));

    const progress = el('div.off-job.mt');
    let timer = null;
    const showJob = (j) => {
      clear(progress);
      if (!j) return;
      const running = j.status === 'running';
      progress.append(
        el('div', [el('strong', { text: `${j.mode === 'bulk' ? 'Low-cost bulk' : 'Fast'} AI run ${running ? 'in progress… ' : j.status === 'done' ? 'finished. ' : `${j.status}. `}` }),
          el('span', { text: `${j.added} of ${j.requested} questions added · time ${mins(j.seconds)} · cost ₹${j.cost_inr.toFixed(2)} · by ${j.admin}` })]),
        running && j.note ? el('div.small', { text: j.note }) : null,
        el('div.table-wrap', el('table.table.off-cap', [
          thead([['Subject'], ['Level'], ['Asked', 1], ['Added', 1], ['Dropped by checks', 1], ['State']]),
          el('tbody', j.items.map((x) => el('tr', [
            el('td', { text: x.section }), el('td', { text: LEVEL[x.difficulty] }), el('td.num', { text: x.count }), el('td.num', { text: x.added }),
            el('td.num', { text: x.dropped }), el('td', { text: x.done ? (x.added >= x.count ? '✓ done' : `done, short${x.error ? ` (${x.error})` : ''}`) : running ? 'working…' : 'stopped' }),
          ]))),
        ])),
        running ? el('div.small.muted', { text: 'This runs on the server: you can keep working or come back later. New questions wait in the Question Bank for review.' })
          : el('div.small', ['Approve the new questions in ', el('a', { href: '/admin/#/bank', target: '_blank', rel: 'noopener', text: 'Admin → Question Bank' }), ' (filter: pending). Only approved questions go into papers.']),
      );
      if (running) {
        clearTimeout(timer);
        timer = setTimeout(handle(async () => {
          if (!document.body.contains(progress)) return;
          const n = await api(`${API}/series/${s.id}/generate/${j.id}`);
          if (n.status !== 'running') { route(); return; }
          showJob(n);
        }), j.mode === 'bulk' ? 30000 : 4000);
      }
    };
    const modeOf = (name) => (view.querySelector(`input[name="${name}"]:checked`) || {}).value || 'fast';
    const startRun = async (items, mode) => {
      const j = await api(`${API}/series/${s.id}/generate`, { method: 'POST', body: { items, mode } });
      toast(`${mode === 'bulk' ? 'Low-cost bulk' : 'Fast'} AI run started: ${j.requested} questions`, 'success');
      showJob(j);
    };

    // Time and cost before starting, for both ways of running: fast (normal price) and low-cost bulk (half price).
    const estBox = (items, box) => handle(async () => {
      clear(box);
      if (!items.length) return;
      const e = await api(`${API}/series/${s.id}/generate/estimate`, { method: 'POST', body: { items } });
      box.append(el('div.off-est', [
        el('div', { text: `Estimate for ${e.questions} questions:` }),
        el('div', [el('strong', { text: 'Fast: ' }), `about ${mins(e.fast.seconds)} · about ₹${Math.round(e.fast.cost_inr)} (₹${e.fast.per_question_inr} per question)`]),
        el('div', [el('strong', { text: 'Low-cost bulk: ' }), `about ₹${Math.round(e.bulk.cost_inr)} (₹${e.bulk.per_question_inr} per question) — half price; ${e.bulk.note}`]),
        e.price_rise_note ? el('div.muted', { text: e.price_rise_note }) : null,
      ]));
    })();
    const modePick = (name) => el('div.off-mode', [
      el('label', [el('input', { type: 'radio', name, value: 'bulk', checked: true }), ' Low-cost bulk (half price, slower)']),
      el('label', [el('input', { type: 'radio', name, value: 'fast' }), ' Fast (normal price)']),
    ]);

    // One click: everything the next phase(s) are short of, all subjects and levels together.
    const phases = el('select', Array.from({ length: Math.max(1, pl.phases_left) }, (_, i) => el('option', { value: i + 1, text: `${i + 1} phase${i ? 's' : ''}` })));
    const planBox = el('div');
    const planEst = el('div');
    const fillBtn = el('button.btn.purple', { type: 'button', text: 'Generate all for the phase' });
    let cur = pl;
    const showPlan = (p) => {
      cur = p;
      const need = p.rows.filter((r) => r.generate);
      clear(planBox).append(need.length ? el('div.table-wrap', el('table.table.off-cap', [
        thead([['Subject'], ['Level'], ['Needed', 1], ['Unused approved', 1], ['Waiting review', 1], ['Will generate', 1]]),
        el('tbody', need.map((r) => el('tr', [el('td', { text: r.section }), el('td', { text: LEVEL[r.difficulty] }), el('td.num', { text: r.need }), el('td.num', { text: r.free }), el('td.num', { text: r.pending }), el('td.num', { text: r.generate })]))),
      ])) : el('div.small', { text: p.phases_left ? `Enough questions (unused approved + waiting review) for the next ${p.phases} phase${p.phases > 1 ? 's' : ''}. Nothing to generate.` : 'All phases are built.' }));
      estBox(need.map((r) => ({ section: r.section, count: r.generate })), planEst);
      fillBtn.disabled = !need.length;
      fillBtn.textContent = need.length ? `Generate all ${p.total_generate} questions for ${p.phases} phase${p.phases > 1 ? 's' : ''}` : 'Nothing to generate';
    };
    showPlan(pl);
    phases.addEventListener('change', handle(async () => showPlan(await api(`${API}/series/${s.id}/generate/plan?phases=${phases.value}`))));
    fillBtn.addEventListener('click', handle(() => withBusy(fillBtn, async () => {
      const items = cur.rows.filter((r) => r.generate).map((r) => ({ section: r.section, difficulty: r.difficulty, count: r.generate }));
      const mode = modeOf('fillMode');
      if (!(await confirmBox('Generate for the phase', `Write ${cur.total_generate} new questions with AI (${mode === 'bulk' ? 'low-cost bulk, half price, slower' : 'fast, normal price'}) for ${items.length} subject/level parts, all at the same time? They wait in the Question Bank for review.`, 'Generate', 'green'))) return;
      await startRun(items, mode);
    })));

    // Single subject and level.
    const sec = el('select', s.sections.map((x) => el('option', { value: x.name, text: x.name })));
    const count = el('input', { type: 'number', min: 1, max: 2000, value: 25 });
    const diff = el('select', Object.entries(LEVEL).map(([val, t]) => el('option', { value: val, text: t, selected: val === 'medium' })));
    const btn = el('button.btn.secondary', { type: 'button', text: 'Generate' });
    const oneEst = el('div');
    const reEst = () => estBox([{ section: sec.value, count: Number(count.value) || 0 }], oneEst);
    [sec, count, diff].forEach((x) => x.addEventListener('change', reEst));
    reEst();
    btn.addEventListener('click', handle(() => withBusy(btn, () => startRun([{ section: sec.value, difficulty: diff.value, count: Number(count.value) }], modeOf('oneMode')))));

    showJob(last);
    return el('div.card.mt', [
      el('div.card-title', { text: 'AI questions for this exam' }),
      el('div.table-wrap', el('table.table.off-cap', [
        thead([['Subject'], ['Generated', 1], ['Approved', 1], ['Waiting review', 1], ['Rejected', 1], ['AI cost', 1]]),
        el('tbody', statsRows),
      ])),
      el('div.off-note.muted', { text: `${st.runs ? `Time taken by the ${st.runs} AI run${st.runs > 1 ? 's' : ''} started on this page: ${mins(st.seconds)}. ` : ''}Counts and cost cover all AI questions of ${s.exam_code} in the bank (writing + answer check).` }),
      el('div.card-title.mt', { text: 'Generate everything the next phase needs, in one go' }),
      el('p.small.muted', { text: 'Works out, for every subject and difficulty, how many questions the phase still lacks (after unused approved and waiting-review questions) and writes them all at once. Subjects and levels run side by side, so it is much faster than one subject at a time. About 15% extra is asked for, because the answer check drops some.' }),
      el('div.row', [field('For the next', phases), field('How to run', modePick('fillMode')), el('div.field', [el('label', { text: ' ' }), fillBtn])]),
      planEst,
      planBox,
      el('div.card-title.mt', { text: 'Or generate one subject and level' }),
      el('p.small.muted', { text: 'Gemini writes new 4-option MCQs from the subject\'s syllabus; each passes the formula/diagram checks and an independent answer check (solved again without the key).' }),
      el('div.row', [field('Subject', sec), field('How many (max 2000)', count), field('Difficulty', diff), field('How to run', modePick('oneMode')), el('div.field', [el('label', { text: ' ' }), btn])]),
      oneEst,
      progress,
    ]);
  }

  function phasesCard(s) {
    const cards = s.phase_list.map((p) => {
      const status = p.final ? el('span.badge.live', { text: 'FINAL' }) : p.built ? el('span.badge.scheduled', { text: 'BUILT' }) : el('span.badge.draft', { text: 'NOT BUILT' });
      const box = el(`div.off-phase${p.final ? '.final' : p.built ? '.built' : ''}`, [el('h4', [`Phase ${p.phase}`, status])]);
      if (p.built) {
        box.append(el('div.small.muted', { text: `Built ${fmtDate(p.sets[0].built_at)} by ${p.sets[0].built_by}${p.final ? ` · final ${fmtDate(p.sets[0].final_at)}` : ''}` }));
        box.append(el('div.off-sets', p.sets.map((x) => el('div.off-set', [
          el('span.setno', { text: setNo(p.phase, x.set_code) }),
          dlBtn(s, p.phase, 'paper', x.set_code, 'Question paper'),
          dlBtn(s, p.phase, 'key', x.set_code, 'Answer key'),
        ]))));
      } else box.append(el('p.small.muted', { text: `${s.sets_per_phase} sets × ${s.total_questions} MCQs, none from another set or phase.` }));
      const acts = el('div.off-actions');
      if (p.built) {
        acts.append(dlBtn(s, p.phase, 'all', '', 'All sets + keys (.zip)', 'btn.sm'), el('a.btn.secondary.sm', { href: `#/s/${s.id}/p/${p.phase}`, text: 'Preview' }));
      }
      if (!p.final) {
        const b = el(`button.btn.sm${p.built ? '.secondary' : ''}`, { type: 'button', text: p.built ? 'Rebuild' : 'Build phase' });
        b.addEventListener('click', handle(async () => {
          if (p.built && !(await confirmBox(`Rebuild Phase ${p.phase}?`, `All ${s.sets_per_phase} sets of Phase ${p.phase} get new questions. Files you downloaded earlier for this phase will no longer match. Other phases are not changed.`, 'Rebuild', 'danger'))) return;
          await withBusy(b, async () => {
            const r = await api(`${API}/series/${s.id}/phases/${p.phase}/build`, { method: 'POST' });
            toast(`Phase ${p.phase}: ${r.sets} sets × ${r.questions_per_set} MCQs built`, 'success');
            (r.notes || []).forEach((n) => toast(n));
          });
          route();
        }));
        acts.append(b);
      }
      if (p.built && !p.final) {
        const f = el('button.btn.sm.green', { type: 'button', text: 'Mark final (printed)' });
        f.addEventListener('click', handle(async () => {
          if (!(await confirmBox('Mark phase final', `Mark Phase ${p.phase} as final? Its papers are frozen for good exactly as they are now. Nobody can unlock, rebuild or change them afterwards, and later edits in the question bank do not change them either.`, 'Mark final for good', 'green'))) return;
          await api(`${API}/series/${s.id}/phases/${p.phase}/final`, { method: 'POST', body: { final: true } });
          route();
        }));
        acts.append(f);
      }
      if (p.final) acts.append(el('span.small.muted', { text: '🔒 Final: locked for good' }));
      box.append(acts);
      return box;
    });
    const notBuilt = s.phase_list.filter((p) => !p.built && !p.sets.length).length;
    const allBtn = el('button.btn.green', { type: 'button', text: `Build all ${notBuilt} remaining phase${notBuilt === 1 ? '' : 's'} (${notBuilt * s.sets_per_phase} sets)` });
    allBtn.addEventListener('click', handle(async () => {
      if (!(await confirmBox('Build all remaining phases', `Build Phases ${s.phase_list.filter((p) => !p.built && !p.sets.length).map((p) => p.phase).join(', ')} now, ${s.sets_per_phase} sets each, with no question repeated in any set or phase? Phases already built or final are not touched.`, 'Build all', 'green'))) return;
      await withBusy(allBtn, async () => {
        const r = await api(`${API}/series/${s.id}/build-all`, { method: 'POST' });
        if (r.built.length) toast(`Built Phase${r.built.length > 1 ? 's' : ''} ${r.built.join(', ')}: ${r.sets} sets × ${r.questions_per_set} MCQs each`, 'success');
        if (r.stopped) toast(`Stopped at Phase ${r.stopped.phase}: ${r.stopped.reason}`, 'error');
      });
      route();
    }));
    return el('div.card.mt', [
      el('div.card-title', { text: 'Phases and sets' }),
      notBuilt ? el('div.row', [allBtn, el('span.small.muted', { text: 'Builds every phase not built yet in one go; stops at the first phase the bank does not have enough approved questions for.' })]) : null,
      el('p.small.muted', { text: 'Build each phase when you need it. Every set is a separate Word question paper with its own Word answer key, in the KL paper format (header, SET NO, sections, Q1… with options (A)–(D), page numbers).' }),
      el('div.off-grid', cards),
    ]);
  }

  function syllabusCard(s) {
    return el('div.card.mt', [
      el('div.card-title', { text: 'Syllabus (from the online exam)' }),
      ...s.sections.map((x) => el('details', [
        el('summary', { text: `${x.name} — ${x.question_count} MCQs per paper` }),
        el('div.off-syl', { text: x.syllabus || 'No syllabus set for this subject.' }),
      ])),
    ]);
  }

  // ---------------- downloads ----------------
  function dlBtn(s, phase, kind, set, label, cls = 'btn.secondary.sm') {
    const b = el(`button.${cls}`, { type: 'button', text: label, title: kind === 'all' ? 'Every set\'s question paper and answer key in one ZIP' : `${kind === 'key' ? 'Answer key' : 'Question paper'} for SET NO ${setNo(phase, set)} (Word)` });
    b.addEventListener('click', handle(() => withBusy(b, async () => {
      await prepareImages(s.id, phase);
      const a = el('a', { href: `${API}/series/${s.id}/phases/${phase}/download?kind=${kind}${set ? `&set=${encodeURIComponent(set)}` : ''}`, download: '' });
      document.body.appendChild(a);
      a.click();
      a.remove();
    })));
    return b;
  }

  // Diagrams and chemical structures are drawn here (the same renderer candidates see), turned into PNG pictures
  // and stored with the question, so the Word papers can carry them.
  async function prepareImages(id, phase) {
    const missing = await api(`${API}/series/${id}/phases/${phase}/images`);
    if (!missing.length) return;
    toast(`Preparing ${missing.length} diagram picture(s)…`);
    let batch = [];
    let bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      await api(`${API}/series/${id}/phases/${phase}/images`, { method: 'POST', body: { items: batch } });
      batch = []; bytes = 0;
    };
    for (const m of missing) {
      const img = await rasterize(m);
      batch.push({ question_id: m.question_id, part: m.part, png: img.png, dw: img.dw, dh: img.dh });
      bytes += img.png.length;
      if (bytes > 2.5e6 || batch.length >= 40) await flush();
    }
    await flush();
  }

  const raster = $('#raster');
  async function rasterize(m) {
    clear(raster);
    let svg;
    if (m.kind === 'smiles') {
      const w = m.part === 'diagram' ? 300 : 240, h = m.part === 'diagram' ? 200 : 170;
      const node = KLRender.smiles(m.code, { width: w, height: h });
      raster.appendChild(node);
      await new Promise((r) => setTimeout(r, 30));
      svg = node.querySelector('svg');
      if (!svg) return textPicture(m.code);
    } else {
      const fig = KLRender.diagram({ kind: 'svg', code: m.code });
      if (fig) raster.appendChild(fig);
      svg = fig && fig.querySelector('svg');
      if (!svg) return textPicture('[diagram]');
    }
    const vb = (svg.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    let w = Number(svg.getAttribute('width')) || vb[2] || svg.getBoundingClientRect().width || 360;
    let h = Number(svg.getAttribute('height')) || vb[3] || svg.getBoundingClientRect().height || 220;
    const clone = svg.cloneNode(true);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('width', w);
    clone.setAttribute('height', h);
    if (!clone.getAttribute('viewBox') && vb.length !== 4) clone.setAttribute('viewBox', `0 0 ${w} ${h}`);
    inlineStyles(svg, clone);
    const src = new XMLSerializer().serializeToString(clone);
    const url = URL.createObjectURL(new Blob([src], { type: 'image/svg+xml' }));
    try {
      const im = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Could not draw a diagram')); i.src = url; });
      const SCALE = 3;
      const c = document.createElement('canvas');
      c.width = Math.round(w * SCALE); c.height = Math.round(h * SCALE);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(im, 0, 0, c.width, c.height);
      const maxW = m.part === 'diagram' ? 420 : 220;
      if (w > maxW) { h = (h * maxW) / w; w = maxW; }
      return { png: c.toDataURL('image/png'), dw: Math.round(w), dh: Math.round(h) };
    } finally { URL.revokeObjectURL(url); clear(raster); }
  }
  // Computed colours/fonts of the live SVG copied onto the clone, so the picture looks like the screen.
  function inlineStyles(src, dst) {
    const a = [src, ...src.querySelectorAll('*')];
    const b = [dst, ...dst.querySelectorAll('*')];
    a.forEach((n, i) => {
      const cs = getComputedStyle(n);
      const t = b[i];
      if (!t) return;
      for (const p of ['fill', 'stroke', 'stroke-width', 'font-family', 'font-size', 'font-weight']) {
        if (!t.getAttribute(p) && cs.getPropertyValue(p)) t.setAttribute(p, cs.getPropertyValue(p));
      }
    });
  }
  function textPicture(text) {
    const c = document.createElement('canvas');
    c.width = 600; c.height = 120;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 600, 120);
    ctx.fillStyle = '#000'; ctx.font = '28px Calibri, sans-serif'; ctx.fillText(String(text).slice(0, 40), 10, 70);
    return { png: c.toDataURL('image/png'), dw: 200, dh: 40 };
  }

  // ---------------- preview ----------------
  async function previewPage(id, phase) {
    const doc = await api(`${API}/series/${id}/phases/${phase}`);
    const s = doc.series;
    let cur = doc.papers[0].set_code;
    const body = el('div');
    const tabs = el('div.off-tabs');
    const draw = () => {
      clear(tabs).append(...doc.papers.map((p) => el(`button.btn.sm${p.set_code === cur ? '' : '.secondary'}`, {
        type: 'button', text: `SET ${setNo(phase, p.set_code)}`, onclick: () => { cur = p.set_code; draw(); },
      })));
      const p = doc.papers.find((x) => x.set_code === cur);
      clear(body);
      s.sections.forEach((sec, si) => {
        const qs = p.questions.filter((q) => q.section === sec.name);
        if (!qs.length) return;
        body.append(el('div.off-sec-head', { text: `SECTION - ${String.fromCharCode(65 + si)}: ${sec.name.toUpperCase()} (Questions ${qs[0].no} to ${qs[qs.length - 1].no})` }));
        qs.forEach((q) => {
          const text = KLRender.rich(el('span'), q.text);
          body.append(el('div.off-q', [
            el('div', [el('span.qno', { text: `Q${q.no}.` }), text]),
            q.diagram ? KLRender.diagram(q.diagram) : null,
            el('div.opts', q.options.map((o, k) => el(`div.opt${'ABCD'[k] === q.answer ? '.key' : ''}`, [`(${'ABCD'[k]}) `, KLRender.option(o, q.options_format)]))),
            el('div.meta', { text: `Key: ${q.answer} · ${q.difficulty}${q.topic ? ` · ${q.topic}` : ''} · bank #${q.question_id}` }),
          ]));
        });
      });
    };
    clear(view).append(
      pageHead(`${s.title} — Phase ${phase} preview`, 'Correct options are highlighted. Downloads have the same questions and order.', [
        el('a.btn.secondary.sm', { href: `#/s/${id}`, text: '← Back' }),
      ]),
      el('div.card', [tabs, body]),
    );
    draw();
  }

  boot();
}());
