(function () {
  const { api, el, clear, $, toast, modal, confirmBox, withBusy, fmtDate, fmtDuration, toLocalInput } = KL;
  const view = $('#view');

  // ---------------- shell ----------------
  async function boot() {
    try {
      const me = await api('/api/admin/me');
      isProctor = me.role === 'proctor';
      $('#who').textContent = isProctor ? `Invigilator: ${me.full_name || me.username}` : `Signed in as ${me.username}`;
      // Invigilators see only Live Watch.
      if (isProctor) $('#sidebar').classList.add('proctor');
    } catch {
      location.href = '/admin/login.html';
      return;
    }
    $('#logoutBtn').addEventListener('click', async () => {
      await api('/api/admin/logout', { method: 'POST' }).catch(() => {});
      location.href = '/admin/login.html';
    });
    $('#menuBtn').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
    // Phones: tapping the dimmed backdrop (the menu's ::before, outside its box) closes the slide-in menu.
    $('#sidebar').addEventListener('click', (e) => {
      const sb = $('#sidebar');
      const r = sb.getBoundingClientRect();
      if (e.target === sb && (e.clientX > r.right || e.clientY < r.top)) sb.classList.remove('open');
    });
    window.addEventListener('hashchange', route);
    route();
  }

  let isProctor = false;
  let watchTimer = null;
  let watchReload = null; // Live Watch refresh after an invigilator action
  const handle = (fn) => async (...args) => {
    try { return await fn(...args); } catch (e) {
      if (e.status === 401) { location.href = '/admin/login.html'; return undefined; }
      toast(e.message, 'error');
      return undefined;
    }
  };

  function route() {
    clearInterval(watchTimer);
    let parts = (location.hash.replace(/^#\/?/, '') || (isProctor ? 'watch' : 'dashboard')).split('/');
    if (isProctor && parts[0] !== 'watch') parts = ['watch'];
    document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === parts[0]));
    $('#sidebar').classList.remove('open');
    clear(view).appendChild(el('div.row', [el('span.spinner.dark'), el('span.muted', { text: 'Loading…' })]));
    const pages = { dashboard, patterns, tests, test: testDetail, bank, settings, usage, reports, ranking: finalRanking, analysis: (...p) => analysisPage(p.join('/')), watch: liveWatch };
    handle(pages[parts[0]] || dashboard)(...parts.slice(1));
  }

  const pageHead = (title, sub, actions) => el('div.page-head', [
    el('div', [el('h1', { text: title }), sub ? el('div.sub', { text: sub }) : null]),
    actions ? el('div.row', actions) : null,
  ]);
  const isNameOnly = (e) => String(e || '').startsWith('name-only:');
  // Application-number registrations (KLBSAT) keep the number in the email column as 'app:<number>'.
  const appNo = (e) => (String(e || '').startsWith('app:') ? String(e).slice(4) : null);
  const badge = (status) => el(`span.badge.${status}`, { text: String(status).replace('_', ' ').toUpperCase() });
  const field = (label, input, hint) => el('div.field', [el('label', { text: label }), input, hint ? el('div.hint', { text: hint }) : null]);

  // ---------------- dashboard ----------------
  // Violation pause switch: off = violations are still recorded, but the candidate's screen is not frozen.
  function pauseCard(on) {
    const btn = el('button.btn.sm' + (on ? '.secondary' : ''), { type: 'button', text: on ? 'Turn pause OFF' : 'Turn pause ON' });
    btn.addEventListener('click', handle(() => withBusy(btn, async () => {
      await api('/api/admin/violation-pause', { method: 'PUT', body: { on: !on } });
      toast(`Violation pause is now ${on ? 'OFF' : 'ON'}`, 'success');
      route();
    })));
    return el('div.card.mt', [el('div.card-title', [
      el('div', [el('h3', { text: `Violation pause: ${on ? 'ON' : 'OFF'}` }),
        el('div.muted', { text: on ? 'Every detected violation freezes the candidate\'s exam screen for a short time.'
          : 'Violations are still recorded and shown in the reports, but the exam screen is not frozen.' })]),
      btn])]);
  }
  async function dashboard() {
    const s = await api('/api/admin/stats');
    clear(view).append(
      pageHead('Dashboard', 'KL Admissions Entrance Examinations 2027', [el('a.btn', { href: '#/tests', text: '+ New Test' })]),
      el('div.stat-grid', [
        stat(s.tests, 'Tests', ''), stat(s.live_tests, 'Live now', 'green'),
        stat(s.questions, 'Questions in bank', ''), stat(s.pending, 'Awaiting review', 'amber'),
        stat(s.students, 'Registered students', ''), stat(s.in_progress, 'Writing exam now', 'red'),
        stat(s.submitted, 'Submitted', 'green'),
      ]),
      pauseCard(s.violation_pause),
      upcomingCard(s.upcoming),
      el('div.card.mt', [
        el('h3', { text: 'How to conduct an exam' }),
        el('div.steps', [
          step('Pick pattern', 'KLEEE, KLGBS, KLNEET, KLBSAT, KLECET or your own'),
          step('Create test', 'Name, schedule, marking scheme'),
          step('Set syllabus', 'Per section — or let Gemini draft it'),
          step('Generate bank', 'Gemini writes MCQs from the syllabus'),
          step('Review', 'Approve, edit or reject questions'),
          step('Build paper', 'Pull questions per section count'),
          step('Pass key', 'One key for the whole session'),
          step('Go live', 'Students register & write the exam'),
          step('Results', 'Auto-graded ranking, CSV export'),
        ]),
      ]),
      el('div.card.mt', [
        el('div.card-title', [el('h3', { text: 'Recent tests' }), el('a.btn.ghost.sm', { href: '#/tests', text: 'All tests →' })]),
        s.recent_tests.length ? el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Test', 'Exam', 'Status', 'Starts', 'Registered', 'Submitted'].map((h) => el('th', { text: h })))),
          el('tbody', s.recent_tests.map((t) => el('tr', [
            el('td', el('a', { href: `#/test/${t.id}`, text: t.name })), el('td', { text: t.exam_code }), el('td', badge(t.status)),
            el('td', { text: fmtDate(t.start_at) }), el('td', { text: t.students }), el('td', { text: t.submitted }),
          ])))])) : el('p.muted', { text: 'No tests yet. Create one from an exam pattern.' }),
      ]),
    );
  }
  const stat = (n, l, c) => el(`div.stat${c ? `.${c}` : ''}`, [el('div.n', { text: n }), el('div.l', { text: l })]);
  // Exams coming up: candidates scheduled per date (from uploaded lists) and exam windows still open.
  function upcomingCard(u) {
    if (!u || (!u.listed.length && !u.windows.length)) return null;
    const ist = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '—');
    return el('div.card.mt', [
      el('h3', { text: 'Exam schedule — today and the next 7 days' }),
      u.listed.length ? el('div.table-wrap', el('table.table', [
        el('thead', el('tr', ['Date', 'Exam', 'Time slot', 'Candidates', 'Started', ''].map((h) => el('th', { text: h })))),
        el('tbody', u.listed.map((x) => el(`tr${x.day === u.today ? '.rank-1' : ''}`, [
          el('td', [el('b', { text: x.label }), x.day === u.today ? el('span.badge.live', { text: 'TODAY', style: 'margin-left:6px' }) : null]),
          el('td', [el('a', { href: `#/test/${x.test_id}/schedule`, text: x.name }), el('div.small.muted', { text: x.exam_code })]),
          el('td.small', { text: x.slot || '—' }), el('td', el('b', { text: num(x.candidates) })), el('td', { text: num(x.started) }),
          el('td', el('a.btn.secondary.sm', { href: `#/test/${x.test_id}/schedule`, text: 'Schedule' })),
        ]))),
      ])) : null,
      u.windows.length ? el('div', [
        el('p.small.muted.mt', { text: 'Exams open over a window (no dates per candidate):' }),
        el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Exam', 'Status', 'Opens', 'Closes', 'Candidates'].map((h) => el('th', { text: h })))),
          el('tbody', u.windows.map((x) => el('tr', [
            el('td', [el('a', { href: `#/test/${x.test_id}`, text: x.name }), el('div.small.muted', { text: x.exam_code })]), el('td', badge(x.status)),
            el('td.small', { text: ist(x.start_at) }), el('td.small', { text: ist(x.end_at) }), el('td', { text: num(x.candidates) }),
          ]))),
        ])),
      ]) : null,
    ]);
  }
  const step = (b, t) => el('div', [el('b', { text: b }), t]);

  // ---------------- exam patterns ----------------
  async function patterns() {
    const list = await api('/api/admin/templates');
    clear(view).append(
      pageHead('Exam Patterns', 'Section-wise question format for each entrance examination', [
        el('button.btn', { type: 'button', text: '+ New Pattern', onclick: () => editPattern(null) }),
      ]),
      ...list.map((t) => el('div.card.pattern-card', [
        el('div.card-title', [
          el('div', [el('h3', { text: `${t.code} — ${t.name}` })]),
          el('div.row', [
            el('button.btn.secondary.sm', { type: 'button', text: 'Edit', onclick: () => editPattern(t) }),
            el('button.btn.danger.sm', { type: 'button', text: 'Delete', onclick: handle(async () => {
              if (!(await confirmBox('Delete pattern', `Delete ${t.code}? Existing tests keep their own copy of the sections.`, 'Delete', 'danger'))) return;
              await api(`/api/admin/templates/${t.id}`, { method: 'DELETE' });
              route();
            }) }),
          ]),
        ]),
        el('div.meta', [
          el('span.badge.blue', { text: t.departments || '—' }),
          el('span.badge', { text: `${t.duration_min / 60 >= 1 ? `${+(t.duration_min / 60).toFixed(2)} Hrs` : `${t.duration_min} min`}` }),
          el('span.badge', { text: t.mode }),
          el('span.badge.red', { text: `${t.sections.reduce((a, s) => a + s.question_count, 0)} MCQs` }),
        ]),
        el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Section', 'Questions', 'Approved bank (E / M / H)', 'Syllabus', ''].map((h) => el('th', { text: h })))),
          el('tbody', t.sections.map((s) => {
            const total = s.bank.easy + s.bank.medium + s.bank.hard;
            return el('tr', [
              el('td', el('b', { text: s.name })), el('td', { text: s.question_count }),
              el('td', [
                el(`span.${total >= s.question_count ? 'ok-text' : 'err-text'}`, { text: `${total} ` }),
                el('span.small.muted', { text: `(${s.bank.easy} / ${s.bank.medium} / ${s.bank.hard})${s.bank.pending ? ` · ${s.bank.pending} pending` : ''}` }),
              ]),
              el('td.small.muted', { text: s.syllabus.length > 160 ? `${s.syllabus.slice(0, 160)}…` : s.syllabus }),
              el('td', el('button.btn.purple.sm', { type: 'button', text: '✦ Generate', onclick: () => generateForPattern(t, s) })),
            ]);
          })),
        ])),
      ])),
    );
  }

  // Builds bank questions for a pattern section without needing a test (shared bank code).
  function generateForPattern(t, s) {
    const count = el('input', { type: 'number', min: 1, max: 100, value: 15 });
    const diff = el('select', ['mixed', 'easy', 'medium', 'hard'].map((d) => el('option', { value: d, text: d[0].toUpperCase() + d.slice(1) })));
    const focus = el('input', { type: 'text', maxlength: 500, placeholder: 'Optional focus topics' });
    modal({
      title: `Generate — ${t.bank_code} · ${s.name}`,
      body: [
        el('p.small.muted', { text: 'Questions are written from this section’s syllabus and added to the shared bank as "pending" for review.' }),
        el('div.grid-3', [field('How many', count), field('Difficulty', diff), field('Focus', focus)]),
      ],
      actions: [{ label: 'Cancel', class: 'secondary' }, { label: '✦ Generate', class: 'purple', onClick: handle(async (close) => {
        const btn = document.querySelector('.modal-foot .btn.purple');
        await withBusy(btn, async () => {
          const r = await api('/api/admin/questions/generate', { method: 'POST', body: { template_id: t.id, section_id: s.id, count: Number(count.value), difficulty: diff.value, focus: focus.value } });
          toast(`${r.generated} of ${r.requested} questions added for review${r.rejected ? ` (${r.rejected} rejected by checks)` : ''}`, 'success');
        });
        close(); route();
      }) }],
    });
  }

  function sectionEditor(sections) {
    const box = el('div.sec-editor');
    const rows = el('div');
    const addRow = (s = {}) => {
      const row = el('div.sec-row', [
        el('input', { type: 'text', placeholder: 'Section name (e.g. Physics)', value: s.name || '', 'data-k': 'name', maxlength: 80 }),
        el('input', { type: 'number', min: 1, max: 300, placeholder: 'Qs', value: s.question_count || '', 'data-k': 'question_count' }),
        el('button.btn.danger.sm', { type: 'button', text: 'Remove', onclick: () => row.remove() }),
        el('textarea', { placeholder: 'Syllabus topics for this section', 'data-k': 'syllabus', maxlength: 20000, value: s.syllabus || '' }),
      ]);
      if (s.id) row.dataset.id = s.id;
      rows.appendChild(row);
    };
    (sections.length ? sections : [{}]).forEach(addRow);
    box.append(rows, el('button.btn.secondary.sm', { type: 'button', text: '+ Add section', onclick: () => addRow() }));
    box.read = () => [...rows.children].map((r) => ({
      id: r.dataset.id ? Number(r.dataset.id) : undefined,
      name: r.querySelector('[data-k=name]').value,
      question_count: Number(r.querySelector('[data-k=question_count]').value),
      syllabus: r.querySelector('[data-k=syllabus]').value,
    }));
    return box;
  }

  function editPattern(t) {
    const f = {
      code: el('input', { type: 'text', value: t?.code || '', maxlength: 20, placeholder: 'e.g. KLEEE' }),
      name: el('input', { type: 'text', value: t?.name || '', maxlength: 150 }),
      departments: el('input', { type: 'text', value: t?.departments || '', maxlength: 300, placeholder: 'e.g. B.Tech & BCA' }),
      duration_min: el('input', { type: 'number', value: t?.duration_min || 120, min: 5, max: 600 }),
      mode: el('select', ['ONLINE', 'OFFLINE', 'ONLINE/OFFLINE'].map((m) => el('option', { value: m, text: m, selected: t?.mode === m }))),
    };
    const secs = sectionEditor(t?.sections || []);
    modal({
      title: t ? `Edit ${t.code}` : 'New exam pattern',
      wide: true,
      body: [
        el('div.grid-2', [field('Exam code', f.code), field('Exam name', f.name)]),
        el('div.grid-3', [field('Departments', f.departments), field('Duration (minutes)', f.duration_min), field('Mode', f.mode)]),
        el('h3', { text: 'Sections' }), secs,
      ],
      actions: [
        { label: 'Cancel', class: 'secondary' },
        { label: 'Save pattern', onClick: handle(async (close) => {
          const body = { code: f.code.value, name: f.name.value, departments: f.departments.value, duration_min: Number(f.duration_min.value), mode: f.mode.value, sections: secs.read() };
          await api(t ? `/api/admin/templates/${t.id}` : '/api/admin/templates', { method: t ? 'PUT' : 'POST', body });
          toast('Pattern saved', 'success'); close(); route();
        }) },
      ],
    });
  }

  // ---------------- tests list ----------------
  // Past exams can be hidden from this list (nothing is deleted); "Show hidden" lists them again.
  let showHidden = false;
  async function tests() {
    const [every, tpls] = await Promise.all([api('/api/admin/tests'), api('/api/admin/templates')]);
    const nHidden = every.filter((t) => t.hidden).length;
    const list = showHidden ? every : every.filter((t) => !t.hidden);
    const setHidden = (t, hidden) => handle(async () => {
      await api(`/api/admin/tests/${t.id}/hidden`, { method: 'PUT', body: { hidden } });
      toast(hidden ? `"${t.name}" hidden. Use "Show hidden" to see it again.` : `"${t.name}" is back in the list`, 'success');
      route();
    });
    const toggle = el('button.btn.secondary', { type: 'button', text: showHidden ? 'Hide hidden exams' : `Show hidden (${nHidden})`,
      onclick: () => { showHidden = !showHidden; route(); } });
    if (!nHidden && !showHidden) toggle.disabled = true;
    clear(view).append(
      pageHead('Tests', 'Each test is one exam session with its own paper, pass key and results', [
        toggle,
        el('button.btn', { type: 'button', text: '+ Create Test', onclick: () => createTest(tpls) }),
      ]),
      el('div.card', list.length ? el('div.table-wrap', el('table.table', [
        el('thead', el('tr', ['Test', 'Exam', 'Status', 'Window', 'Paper', 'Registered', 'Submitted', ''].map((h) => el('th', { text: h })))),
        el('tbody', list.map((t) => el(`tr${t.hidden ? '.hidden-test' : ''}`, [
          el('td', [el('a', { href: `#/test/${t.id}`, text: t.name }), t.hidden ? el('span.badge.closed', { text: 'HIDDEN', style: 'margin-left:6px' }) : null, el('div.small.muted', { text: t.description })]),
          el('td', el('b', { text: t.exam_code })),
          el('td', badge(t.status)),
          el('td.small', { text: `${fmtDate(t.start_at)} → ${fmtDate(t.end_at)}` }),
          el('td', { text: t.selection_mode === 'random' ? `Random · ${t.total_questions} Qs` : `${t.paper_count}/${t.total_questions}` }),
          el('td', { text: t.students }), el('td', { text: t.submitted }),
          el('td', el('div.row', [
            el('a.btn.secondary.sm', { href: `#/test/${t.id}`, text: 'Open' }),
            el('button.btn.ghost.sm', { type: 'button', text: t.hidden ? 'Unhide' : 'Hide', title: t.hidden ? 'Show this exam in the list again' : 'Hide this past exam from the list (nothing is deleted)', onclick: setHidden(t, !t.hidden) }),
          ])),
        ]))),
      ])) : el('div', [el('p.muted', { text: nHidden ? `All ${nHidden} exams are hidden. Click "Show hidden" to see them.` : 'No tests yet.' }), el('button.btn', { type: 'button', text: 'Create a test', onclick: () => createTest(tpls) })])),
    );
  }

  // ---------------- final ranking (several phases -> one merit list) ----------------
  const RANK_KEY = 'kl_rank_sel';
  async function finalRanking() {
    const exams = await api('/api/admin/final-ranking/exams');
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(RANK_KEY) || '{}') || {}; } catch { saved = {}; }
    const codes = [...new Set(exams.map((t) => t.exam_code))];
    const codeSel = el('select', codes.map((c) => el('option', { value: c, text: c })));
    if (saved.code && codes.includes(saved.code)) codeSel.value = saved.code;
    const phaseBox = el('div.phase-list');
    const out = el('div');
    const picked = () => [...phaseBox.querySelectorAll('input[type=checkbox]:checked')].map((c) => Number(c.value));
    const drawPhases = () => {
      const mine = exams.filter((t) => t.exam_code === codeSel.value);
      const pre = saved.code === codeSel.value && Array.isArray(saved.tests)
        ? new Set(saved.tests)
        : new Set(mine.filter((t) => t.submitted > 0 && t.registration_mode !== 'name_only').map((t) => t.id));
      clear(phaseBox).append(...(mine.length ? mine.map((t) => {
        const box = el('input', { type: 'checkbox', value: String(t.id) });
        box.checked = pre.has(t.id);
        return el('label.check', { style: 'display:flex;gap:8px;align-items:flex-start;margin:6px 0' }, [
          box,
          el('span', [el('b', { text: t.name }), ' ', badge(t.status), t.hidden ? el('span.badge.closed', { text: 'HIDDEN', style: 'margin-left:4px' }) : null,
            el('div.small.muted', { text: `${fmtDate(t.start_at)} → ${fmtDate(t.end_at)} · ${t.submitted} submitted${t.writing ? ` · ${t.writing} writing now` : ''}` })]),
        ]);
      }) : [el('p.muted', { text: 'No exams for this code.' })]));
      clear(out);
    };
    codeSel.addEventListener('change', drawPhases);
    const build = el('button.btn.green', { type: 'button', text: 'Prepare final ranking' });
    build.addEventListener('click', handle(async () => {
      const ids = picked();
      if (!ids.length) { toast('Tick at least one phase', 'error'); return; }
      saved = { code: codeSel.value, tests: ids };
      try { localStorage.setItem(RANK_KEY, JSON.stringify(saved)); } catch { /* private window */ }
      await withBusy(build, async () => {
        const r = await api(`/api/admin/final-ranking?tests=${ids.join(',')}`);
        showRanking(r, ids);
      });
    }));
    function showRanking(r, ids) {
      const sm = r.summary;
      const opts = (vals, all) => [el('option', { value: '', text: all }), ...vals.map((v) => el('option', { value: v, text: v || '—' }))];
      const uniq = (k) => [...new Set(r.list.map((x) => x[k]))].sort();
      const fq = el('input', { type: 'search', placeholder: 'Search name, application or hall ticket no', maxlength: 80, style: 'min-width:240px' });
      const fPhase = el('select', opts(uniq('phase'), 'All phases'));
      const fDay = el('select', opts(uniq('day'), 'All exam dates'));
      const fState = el('select', opts(uniq('state'), 'All states'));
      const fTop = el('select', [['1000', 'Top 1000'], ['100', 'Top 100'], ['500', 'Top 500'], ['100000', 'Everyone']].map(([v, t]) => el('option', { value: v, text: t })));
      const tableBox = el('div');
      const draw = () => {
        const term = fq.value.trim().toLowerCase();
        const list = r.list.filter((x) => (!fPhase.value || x.phase === fPhase.value) && (!fDay.value || x.day === fDay.value) && (!fState.value || x.state === fState.value)
          && (!term || [x.full_name, x.application_no, x.hall_ticket_no].some((v) => String(v || '').toLowerCase().includes(term))));
        const shown = list.slice(0, Number(fTop.value));
        clear(tableBox).append(
          el('p.small.muted', { text: `${num(list.length)} candidate${list.length === 1 ? '' : 's'}${list.length > shown.length ? ` — showing ${num(shown.length)}` : ''}. Rank and percentile are on the whole merit list.` }),
          shown.length ? el('div.table-wrap', el('table.table.merit', [
            el('thead', el('tr', ['Rank', 'Candidate', 'Phase', 'Exam date', 'State · Centre', 'Score', '%', 'Percentile', ...r.sectionNames, 'C / W / U', 'Time', 'Violations', ''].map((h) => el('th', { text: h })))),
            el('tbody', shown.map((x) => el(`tr${x.rank <= 3 ? '.rank-1' : ''}`, [
              el('td', el('b', { text: x.rank <= 3 ? `${['🥇', '🥈', '🥉'][x.rank - 1]} ${x.rank}` : x.rank })),
              el('td', [el('b', { text: x.full_name }),
                el('div.small.muted', { text: [x.application_no && `App ${x.application_no}`, x.hall_ticket_no && `HT ${x.hall_ticket_no}`, x.type].filter(Boolean).join(' · ') }),
                x.phases_written > 1 ? el('div.small', { text: `Wrote ${x.phases_written} phases (best counted)` }) : null]),
              el('td.small', { text: x.phase }),
              el('td.small', { text: [x.day, x.slot].filter(Boolean).join(' · ') || '—' }),
              el('td.small', { text: [x.state, x.district, x.centre].filter(Boolean).join(' · ') || '—' }),
              el('td', el('b', { text: `${x.score} / ${x.max}` })),
              el('td', el('b', { text: x.pct.toFixed(2) })),
              el('td', { text: x.percentile.toFixed(2) }),
              ...r.sectionNames.map((n) => el('td', { text: x.sections[n] ?? '—' })),
              el('td.small', { text: `${x.correct} / ${x.wrong} / ${x.unanswered}` }),
              el('td.small', { text: fmtDuration(x.time_taken_sec) }),
              el('td', { text: x.violations }),
              el('td', el('button.btn.secondary.sm', { type: 'button', text: 'Answer sheet', onclick: handle(() => answerSheet(x.attempt_id)) })),
            ]))),
          ])) : el('p.muted', { text: r.list.length ? 'No candidate matches these filters.' : 'No submitted exams in the chosen phases yet.' }),
        );
      };
      [fPhase, fDay, fState, fTop].forEach((x) => x.addEventListener('change', draw));
      fq.addEventListener('input', draw);
      const grpTable = (title, label, g) => (g.length > 1 ? el('div', [el('h4.mt', { text: title }), el('div.table-wrap', el('table.table', [
        el('thead', el('tr', [label, 'Candidates', 'Average %', 'Median %', 'Top %', 'Best rank', 'In top 100', 'Topper'].map((h) => el('th', { text: h })))),
        el('tbody', g.map((x) => el('tr', [el('td', el('b', { text: x.key })), el('td', { text: num(x.candidates) }), el('td', { text: x.avg_pct }), el('td', { text: x.median_pct }),
          el('td', { text: x.top_pct }), el('td', { text: x.best_rank }), el('td', { text: x.in_top_100 || '—' }), el('td.small', { text: x.topper })]))),
      ]))]) : null);
      clear(out).append(...[
        r.still_writing ? el('div.alert.warn.mt', { text: `${r.still_writing} candidate(s) are still writing in the chosen phases. Prepare the ranking again after they finish.` }) : null,
        el('div.stat-grid.mt', [
          stat(num(r.candidates), 'Candidates ranked', 'green'), stat(r.phases.length, 'Phases', ''), stat(num(r.attempts), 'Exams submitted', ''),
          stat(r.repeat_candidates, 'Wrote more than one phase (best counted)', 'amber'),
          stat(sm.top_pct === null ? '—' : `${sm.top_pct}%`, 'Top score', 'green'), stat(sm.avg_pct === null ? '—' : `${sm.avg_pct}%`, `Average (median ${sm.median_pct ?? '—'}%)`, ''),
        ]),
        el('div.card.mt', [
          el('div.card-title', [el('h3', { text: `Final merit list — ${codeSel.value}` }), el('div.row', [
            el('a.btn.secondary.sm', { href: `#/analysis/exam=${encodeURIComponent(codeSel.value)}`, text: '◈ Full analysis' }),
            el('a.btn.sm', { href: `/api/admin/final-ranking.csv?tests=${ids.join(',')}&format=xlsx`, text: '⬇ Final ranking (Excel)' }),
          ])]),
          el('p.small.muted', { text: 'Ranked by percentage of the phase maximum, then fewer wrong answers, then less time taken. A candidate who wrote more than one phase is listed once, with the best result. Percentile = share of candidates scoring the same or less.' }),
          el('div.row.mb', { style: 'flex-wrap:wrap;gap:8px' }, [fq, fPhase, fDay, fState, fTop]),
          tableBox,
        ]),
        el('div.card', [
          el('h3', { text: 'Overview' }),
          el('div.analysis-grid', [
            el('div', [el('h4', { text: 'Score bands' }), el('table.table.kv', el('tbody', sm.bands.map((b) => el('tr', [el('td', { text: b.label }),
              el('td', el('b', { text: `${num(b.n)} (${r.candidates ? Math.round((b.n / r.candidates) * 1000) / 10 : 0}%)` }))]))))]),
            el('div', [el('h4', { text: 'Section toppers' }), el('table.table.kv', el('tbody', sm.toppers.map((t) => el('tr', [
              el('td', [el('b', { text: t.section }), el('div.small.muted', { text: t.names.join(', ') + (t.count > t.names.length ? ` +${t.count - t.names.length} more` : '') })]),
              el('td', el('b', { text: `${t.top ?? '—'} (avg ${t.avg ?? '—'})` }))]))))]),
          ]),
          grpTable('Phase-wise', 'Phase', sm.by_phase), grpTable('Exam date-wise', 'Exam date', sm.by_date),
          grpTable('State-wise', 'State', sm.by_state), grpTable('Candidate type', 'Type', sm.by_type),
        ]),
      ].filter(Boolean));
      draw();
    }
    clear(view).append(
      pageHead('Final Ranking', 'One merit list for an exam held in several phases'),
      el('div.card', [
        field('Exam', codeSel, 'All phases (tests) of this exam are listed below, including hidden ones.'),
        el('div.field', [el('label', { text: 'Phases to include' }), phaseBox]),
        el('div.row', [build]),
      ]),
      out,
    );
    drawPhases();
  }

  function createTest(tpls) {
    const sel = el('select', tpls.map((t) => el('option', { value: t.id, text: `${t.code} — ${t.departments} (${t.sections.reduce((a, s) => a + s.question_count, 0)} MCQs)` })));
    const name = el('input', { type: 'text', maxlength: 150, placeholder: 'e.g. KLEEE 2027 — Phase 1 — 15 Nov' });
    const preview = el('div.small.muted');
    const pad = (n) => String(n).padStart(2, '0');
    const tomorrow = new Date(Date.now() + 86400000);
    const date = el('input', { type: 'date', value: `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}` });
    const start = el('input', { type: 'time', value: '10:00' });
    const end = el('input', { type: 'time' });
    const tpl = () => tpls.find((x) => String(x.id) === sel.value);
    // The window closes `duration` after the start unless the admin sets a later end.
    const autoEnd = () => {
      if (end.dataset.touched || !start.value || !tpl()) return;
      const [h, m] = start.value.split(':').map(Number);
      const mins = h * 60 + m + tpl().duration_min;
      end.value = `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}`;
    };
    const showPreview = () => {
      const t = tpl();
      if (!t) return;
      preview.textContent = `${t.sections.map((s) => `${s.name} ${s.question_count}`).join(' · ')} · ${t.duration_min} min · ${t.mode}`;
      if (!name.dataset.touched) name.value = `${t.code} 2027 — Session 1`;
      autoEnd();
    };
    name.addEventListener('input', () => { name.dataset.touched = '1'; });
    end.addEventListener('input', () => { end.dataset.touched = '1'; });
    start.addEventListener('input', autoEnd);
    sel.addEventListener('change', showPreview);
    showPreview();
    modal({
      title: 'Create test',
      body: [
        field('Exam pattern', sel), preview, el('div.mt'), field('Test name', name),
        el('div.grid-3', [field('Exam date', date), field('Start time', start), field('End time', end)]),
        el('p.small.muted', { text: 'Students can register and start only inside this window. Anyone still writing at the end time is submitted automatically.' }),
      ],
      actions: [
        { label: 'Cancel', class: 'secondary' },
        { label: 'Create', onClick: handle(async (close) => {
          if (!date.value || !start.value || !end.value) { toast('Choose the exam date, start time and end time', 'error'); return; }
          const startAt = new Date(`${date.value}T${start.value}`);
          let endAt = new Date(`${date.value}T${end.value}`);
          if (endAt <= startAt) endAt = new Date(endAt.getTime() + 86400000); // window runs past midnight
          const r = await api('/api/admin/tests', { method: 'POST', body: {
            template_id: Number(sel.value), name: name.value, start_at: startAt.toISOString(), end_at: endAt.toISOString(),
          } });
          close(); location.hash = `#/test/${r.id}/setup`;
        }) },
      ],
    });
  }

  // ---------------- test detail ----------------
  const TABS = [['dashboard', 'Dashboard'], ['setup', 'Setup & Syllabus'], ['bank', 'Question Bank'], ['paper', 'Question Paper'], ['access', 'Pass Key & Go Live'], ['students', 'Students'], ['schedule', 'Schedule & Day-wise'], ['spot', 'Spot exam'], ['results', 'Results & Ranking'], ['proctoring', 'AI Proctoring']];
  // Spot hall tickets exist only for exams that register with application + hall ticket numbers.
  const hasSpot = (t) => t.registration_mode === 'hallticket';

  async function testDetail(id, tab) {
    const t = await api(`/api/admin/tests/${id}`);
    // A draft opens on its setup; a live or closed exam opens on its live counts.
    if (!tab) tab = t.status === 'draft' ? 'setup' : 'dashboard';
    if (tab === 'spot' && !hasSpot(t)) tab = 'students';
    const body = el('div');
    const actions = [];
    if (t.status === 'draft') actions.push(el('a.btn.green', { href: `#/test/${id}/access`, text: 'Go live →' }));
    if (t.status === 'live') actions.push(el('button.btn.danger', { type: 'button', text: 'Close test', onclick: () => setStatus(t, 'closed') }));
    if (t.status === 'closed') actions.push(el('button.btn.secondary', { type: 'button', text: 'Reopen as draft', onclick: () => setStatus(t, 'draft') }));
    clear(view).append(
      pageHead(t.name, `${t.exam_code} · ${t.description}`, [badge(t.status), ...actions]),
      el('nav.tabs', TABS.filter(([k]) => k !== 'spot' || hasSpot(t)).map(([k, label]) => el(`a${k === tab ? '.active' : ''}`, { href: `#/test/${id}/${k}`, text: label }))),
      body,
    );
    if (t.locked && tab !== 'dashboard') body.appendChild(el('div.alert.warn', { text: 'Candidates have started this test. Sections and the marking scheme are locked. The question paper can still be re-pulled and the question selection changed: candidates who have started keep their paper, and those who start afterwards get the new one.' }));
    const tabs = { dashboard: tabDashboard, setup: tabSetup, bank: tabBank, paper: tabPaper, access: tabAccess, students: tabStudents, schedule: tabSchedule, spot: tabSpot, results: tabResults, proctoring: tabProctoring };
    await (tabs[tab] || tabSetup)(t, body);
  }

  async function setStatus(t, status) {
    const msg = { live: 'Students will be able to register and start the exam.', closed: 'All in-progress attempts will be submitted automatically and no one can start the exam.', draft: 'The test will be hidden from students.' }[status];
    if (!(await confirmBox(`Set status: ${status.toUpperCase()}`, msg, 'Confirm', status === 'closed' ? 'danger' : ''))) return;
    await handle(async () => {
      await api(`/api/admin/tests/${t.id}/status`, { method: 'POST', body: { status } });
      toast(`Test is now ${status}`, 'success'); route();
    })();
  }

  // ----- setup -----
  function tabSetup(t, body) {
    const f = {
      name: el('input', { type: 'text', value: t.name, maxlength: 150 }),
      description: el('input', { type: 'text', value: t.description, maxlength: 500 }),
      duration_min: el('input', { type: 'number', value: t.duration_min, min: 5, max: 600 }),
      marks_correct: el('input', { type: 'number', value: t.marks_correct, step: '0.25', min: 0 }),
      marks_wrong: el('input', { type: 'number', value: t.marks_wrong, step: '0.25', min: 0 }),
      max_violations: el('input', { type: 'number', value: t.max_violations, min: 0, max: 50 }),
      start_at: el('input', { type: 'datetime-local', value: toLocalInput(t.start_at) }),
      end_at: el('input', { type: 'datetime-local', value: toLocalInput(t.end_at) }),
      shuffle_questions: el('input', { type: 'checkbox', checked: t.shuffle_questions }),
      proctor_lab: el('input', { type: 'checkbox', checked: !!t.proctor_lab }),
      camera_optional: el('input', { type: 'checkbox', checked: !!t.camera_optional }),
      date_gate: el('input', { type: 'checkbox', checked: !!t.date_gate }),
      daily_from: el('input', { type: 'time', value: t.daily_from || '' }),
      daily_to: el('input', { type: 'time', value: t.daily_to || '' }),
      shuffle_options: el('input', { type: 'checkbox', checked: t.shuffle_options }),
      show_result: el('input', { type: 'checkbox', checked: t.show_result }),
      instructions: el('textarea', { rows: 9, value: t.instructions, maxlength: 8000 }),
      mix_easy: el('input', { type: 'number', value: t.mix_easy, min: 0, max: 100 }),
      mix_medium: el('input', { type: 'number', value: t.mix_medium, min: 0, max: 100 }),
      mix_hard: el('input', { type: 'number', value: t.mix_hard, min: 0, max: 100 }),
      registration_mode: el('select', [
        el('option', { value: 'full', text: 'Full details (name, address, email, mobiles)', selected: !['name_only', 'contact', 'application', 'hallticket', 'crm'].includes(t.registration_mode) }),
        el('option', { value: 'contact', text: 'Name, email and mobile', selected: t.registration_mode === 'contact' }),
        el('option', { value: 'hallticket', text: 'Name, email, mobile, application no. and hall ticket no. (KLEEE)', selected: t.registration_mode === 'hallticket' }),
        el('option', { value: 'application', text: 'Name and application number', selected: t.registration_mode === 'application' }),
        el('option', { value: 'name_only', text: 'Name only (trial / practice session)', selected: t.registration_mode === 'name_only' }),
        el('option', { value: 'crm', text: 'Edmission CRM applicants only (login code + face check)', selected: t.registration_mode === 'crm' }),
      ]),
      public_code: el('input', { type: 'text', value: t.public_code || '', maxlength: 40, placeholder: 'e.g. KLEEE-2027-S2' }),
      reg_close_at: el('input', { type: 'datetime-local', value: toLocalInput(t.reg_close_at) }),
      crm_taxonomies: el('textarea', { rows: 3, value: t.crm_taxonomies || '', maxlength: 4000, placeholder: 'B.Tech CSE\nB.Tech ECE' }),
      face_match: el('input', { type: 'checkbox', checked: t.face_match !== 0 }),
      app_allowlist: el('textarea', { rows: 6, value: t.app_allowlist || '', placeholder: '270121185\n270121186' }),
      proctor_mode: el('select', [
        el('option', { value: 'offline', text: 'Offline — exam hall with invigilators (no camera)', selected: t.proctor_mode !== 'ai' }),
        el('option', { value: 'browser', text: 'Online from home — video proctoring in the browser (no AI cost)', selected: t.proctor_mode === 'browser' }),
        el('option', { value: 'ai', text: 'Online from home — video proctoring + Gemini AI photo check every 60 s', selected: t.proctor_mode === 'ai' }),
      ]),
      selection_mode: el('select', [
        el('option', { value: 'random', text: 'Random set for every student (same difficulty mix)', selected: t.selection_mode === 'random' }),
        el('option', { value: 'fixed', text: 'Same question paper for all students (order shuffled)', selected: t.selection_mode === 'fixed' }),
      ]),
    };
    const mixInfo = el('div.small');
    const crmCard = el('div.card', [
      el('h3', { text: 'Edmission CRM' }),
      el('p.small.muted', { text: 'Only applicants pushed by the CRM (paid) can take this exam. They log in with a one-time code sent to their registered email / mobile; no pass key. Set up the API key, webhook and email in Settings → CRM integration.' }),
      el('div.grid-3', [
        field('CRM exam code', f.public_code, 'The exam_code the CRM sends. Letters, digits and hyphens.'),
        field('Registration closes', f.reg_close_at, 'Last date for the CRM to add students. After it the list is fixed.'),
        field('CRM courses (taxonomy), one per line', f.crm_taxonomies, 'Lets the CRM send just the course; it must match the CRM text exactly.'),
      ]),
      el('label.check', [f.face_match, 'Face check: compare a live webcam photo with the application photo before the exam (and every 30 minutes during it)']),
    ]);
    const allowNums = () => new Set(f.app_allowlist.value.split(/\r?\n/).map((l) => l.trim().split(/[\s,;]+/)[0]).filter(Boolean)).size;
    const allowInfo = el('span.small.muted');
    const countAllow = () => { const n = allowNums(); allowInfo.textContent = n ? `${n} application numbers — only these can take the exam` : 'Empty — any application number can register'; };
    f.app_allowlist.addEventListener('input', countAllow);
    countAllow();
    const allowCard = el('div.card', [
      el('div.card-title', [el('h3', { text: 'Allowed application numbers' }), allowInfo]),
      el('p.small.muted', { text: 'Paste the application numbers from the Excel list, one per line (whole rows are fine; only the first column is used). When the list is not empty, any other number is refused at registration.' }),
      f.app_allowlist,
    ]);
    const showAllow = () => allowCard.classList.toggle('hidden', !['application', 'hallticket'].includes(f.registration_mode.value));
    f.registration_mode.addEventListener('change', showAllow);
    showAllow();
    const showCrm = () => crmCard.classList.toggle('hidden', f.registration_mode.value !== 'crm');
    f.registration_mode.addEventListener('change', showCrm);
    showCrm();
    const mixTable = el('tbody');
    // Mirrors mixCounts() on the server so the admin sees exactly what each student will get.
    const renderMix = () => {
      const e = Number(f.mix_easy.value) || 0; const m = Number(f.mix_medium.value) || 0; const h = Number(f.mix_hard.value) || 0;
      const sum = e + m + h;
      mixInfo.textContent = sum === 100 ? `Total ${sum}% ✓` : `Total ${sum}% — must be exactly 100%`;
      mixInfo.className = sum === 100 ? 'small ok-text' : 'small err-text';
      clear(mixTable).append(...t.sections.map((s) => {
        const n = s.question_count;
        const want = { easy: Math.round((n * e) / 100), hard: Math.round((n * h) / 100) };
        want.medium = Math.max(0, n - want.easy - want.hard);
        const cell = (l) => {
          const have = s.bank.have[l];
          return el('td', [el('b', { text: want[l] }), el(`span.small.${have >= want[l] ? 'ok-text' : 'err-text'}`, { text: ` / ${have} in bank` })]);
        };
        return el('tr', [el('td', el('b', { text: s.name })), el('td', { text: n }), cell('easy'), cell('medium'), cell('hard')]);
      }));
    };
    [f.mix_easy, f.mix_medium, f.mix_hard].forEach((x) => x.addEventListener('input', renderMix));
    renderMix();
    const rows = el('div');
    t.sections.forEach((s) => {
      const syl = el('textarea', { rows: 3, value: s.syllabus, maxlength: 20000, 'data-k': 'syllabus' });
      const aiBtn = el('button.btn.purple.sm', { type: 'button', text: '✦ Draft with Gemini' });
      aiBtn.addEventListener('click', handle(() => withBusy(aiBtn, async () => {
        const r = await api(`/api/admin/tests/${t.id}/sections/${s.id}/syllabus`, { method: 'POST' });
        syl.value = r.syllabus; toast('Syllabus drafted — review and save', 'success');
      })));
      const row = el('div.sec-row', [
        el('input', { type: 'text', value: s.name, 'data-k': 'name', maxlength: 80, disabled: t.locked }),
        el('input', { type: 'number', value: s.question_count, 'data-k': 'question_count', min: 1, max: 300, disabled: t.locked }),
        aiBtn, syl,
      ]);
      row.dataset.id = s.id;
      rows.appendChild(row);
    });
    const saveBtn = el('button.btn.lg', { type: 'button', text: 'Save test' });
    saveBtn.addEventListener('click', handle(() => withBusy(saveBtn, async () => {
      const sections = [...rows.children].map((r) => ({
        id: Number(r.dataset.id),
        name: r.querySelector('[data-k=name]').value,
        question_count: Number(r.querySelector('[data-k=question_count]').value),
        syllabus: r.querySelector('[data-k=syllabus]').value,
      }));
      await api(`/api/admin/tests/${t.id}`, { method: 'PUT', body: {
        name: f.name.value, description: f.description.value, duration_min: Number(f.duration_min.value),
        marks_correct: Number(f.marks_correct.value), marks_wrong: Number(f.marks_wrong.value), max_violations: Number(f.max_violations.value),
        mix_easy: Number(f.mix_easy.value), mix_medium: Number(f.mix_medium.value), mix_hard: Number(f.mix_hard.value), selection_mode: f.selection_mode.value, registration_mode: f.registration_mode.value, proctor_mode: f.proctor_mode.value, proctor_lab: f.proctor_lab.checked, camera_optional: f.camera_optional.checked, date_gate: f.date_gate.checked, daily_from: f.daily_from.value, daily_to: f.daily_to.value,
        start_at: f.start_at.value ? new Date(f.start_at.value).toISOString() : null,
        end_at: f.end_at.value ? new Date(f.end_at.value).toISOString() : null,
        shuffle_questions: f.shuffle_questions.checked, shuffle_options: f.shuffle_options.checked, show_result: f.show_result.checked,
        instructions: f.instructions.value, sections,
        public_code: f.public_code.value, crm_taxonomies: f.crm_taxonomies.value, face_match: f.face_match.checked, app_allowlist: f.app_allowlist.value,
        reg_close_at: f.reg_close_at.value ? new Date(f.reg_close_at.value).toISOString() : null,
      } });
      toast('Test saved', 'success'); route();
    })));
    body.append(
      el('div.card', [
        el('h3', { text: 'Test details' }),
        el('div.grid-2', [field('Test name', f.name), field('Description', f.description)]),
        el('div.grid-4', [
          field('Duration (minutes)', f.duration_min), field('Marks per correct', f.marks_correct),
          field('Negative marks per wrong', f.marks_wrong, '0 = no negative marking'),
          field('Close exam at violation no.', f.max_violations, 'Tab switch / window change / full-screen exit. 2 = one warning, then the exam is closed and submitted. 0 = record only.'),
        ]),
        el('div.grid-2', [
          field('Exam window opens', f.start_at, 'Leave empty to allow any time while live'),
          field('Exam window closes', f.end_at, 'Attempts are force-submitted at this time'),
        ]),
        el('div.grid-2', [
          field('Daily exam hours from (India time)', f.daily_from, 'Every day, nobody can log in or start before this time, in India or abroad. Leave both empty for no daily hours.'),
          field('Daily exam hours to (India time)', f.daily_to, 'No new login or start after this time. A candidate who has already started can finish.'),
        ]),
        el('div.grid-2', [
          field('Registration form', f.registration_mode, 'Name only: candidates type just their name (then the pass key). Use for trials; real exams need full details.'),
          field('Exam mode', f.proctor_mode, 'Online modes: candidates must pass a camera, microphone and face check. The browser watches continuously (face, people, head turned, phone, book, other screen, talking) and keeps photos and recordings as evidence. The Gemini option also checks a photo every 60 s (needs a Gemini API key with credit).'),
        ]),
        el('div.row', [
          el('label.check', [f.shuffle_questions, 'Shuffle question order per student']),
          el('label.check', [f.shuffle_options, 'Shuffle options per student']),
          el('label.check', [f.show_result, 'Show score & rank to student after submit']),
          el('label.check', [f.proctor_lab, 'Lab session: proctor the candidate only (ignore other students, staff, monitors and room noise; talking = lip movement)']),
          el('label.check', [f.camera_optional, 'Camera optional: a candidate whose computer has no working camera, or whose camera stops, writes a normal exam instead of being stopped (marked "No camera" / "Camera lost")']),
          el('label.check', [f.date_gate, 'Admit on the scheduled date only: a candidate from the uploaded list can register only on or after their exam date (absentees of an earlier date can still write while the exam is open)']),
        ]),
      ]),
      crmCard,
      allowCard,
      el('div.card', [
        el('div.card-title', [el('h3', { text: 'Question paper moderation' }), mixInfo]),
        el('div.grid-4', [field('Easy %', f.mix_easy), field('Medium %', f.mix_medium), field('Hard (tough) %', f.mix_hard), field('Question selection', f.selection_mode)]),
        el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Section', 'Questions', 'Easy', 'Medium', 'Hard'].map((x) => el('th', { text: x })))),
          mixTable,
        ])),
        el('p.small.muted', { text: 'Each section is filled with this many easy, medium and hard approved questions. In "Random set" mode every student draws their own questions, so keep at least 2× the section size in the bank for real variety. If a level runs short, the gap is filled from the other levels.' }),
      ]),
      el('div.card', [
        el('div.card-title', [el('h3', { text: 'Sections & syllabus' }), el('span.muted.small', { text: 'Questions are generated and pulled per section using this syllabus' })]),
        el('div.sec-editor', rows),
      ]),
      el('div.card', [el('h3', { text: 'Exam instructions shown to students' }), f.instructions]),
      el('div.row.mt', [saveBtn, el('a.btn.secondary.lg', { href: `#/test/${t.id}/bank`, text: 'Next: Question Bank →' })]),
    );
  }

  // ----- bank (per section) -----
  function tabBank(t, body) {
    const listBox = el('div');
    body.append(el('div.alert.info', { text: `Questions are stored in the shared bank under exam "${t.exam_code}" and the section name, so they can be reused by future ${t.exam_code} tests. Approve questions before building the paper.` }));
    t.sections.forEach((s) => {
      const target = s.question_count;
      const pct = Math.min(100, Math.round((s.bank_approved / target) * 100));
      const count = el('input', { type: 'number', min: 1, max: 100, value: Math.max(5, Math.min(100, target - s.bank_approved > 0 ? target - s.bank_approved + 5 : 10)) });
      const diff = el('select', ['mixed', 'easy', 'medium', 'hard'].map((d) => el('option', { value: d, text: d[0].toUpperCase() + d.slice(1) })));
      const focus = el('input', { type: 'text', placeholder: 'Optional: focus topics (e.g. Thermodynamics, Optics)', maxlength: 500 });
      const auto = el('input', { type: 'checkbox' });
      const gen = el('button.btn.purple', { type: 'button', text: '✦ Generate with Gemini' });
      gen.addEventListener('click', handle(() => withBusy(gen, async () => {
        toast(`Gemini is writing ${count.value} ${s.name} questions… this can take a minute.`);
        const r = await api('/api/admin/questions/generate', { method: 'POST', body: {
          test_id: t.id, section_id: s.id, count: Number(count.value), difficulty: diff.value, focus: focus.value, auto_approve: auto.checked,
        } });
        toast(`${r.generated} of ${r.requested} ${s.name} questions added${auto.checked ? ' and approved' : ' for review'}${r.rejected ? ` (${r.rejected} rejected by formula/diagram checks)` : ''}`, 'success');
        route();
      })));
      body.appendChild(el('div.section-card', [
        el('div.row.between', [
          el('div', [el('h3', { text: s.name }), el('div.small.muted', { text: s.syllabus ? s.syllabus.slice(0, 180) + (s.syllabus.length > 180 ? '…' : '') : 'No syllabus set — add one in Setup for better questions.' })]),
          el('div.row', [
            el('span.badge.approved', { text: `${s.bank_approved} approved` }),
            el('span.badge.pending', { text: `${s.bank_pending} pending` }),
            el('span.badge', { text: `needs ${target}` }),
            el('span.badge.blue', { text: `E ${s.bank.have.easy} · M ${s.bank.have.medium} · H ${s.bank.have.hard}`, title: 'Approved questions by difficulty' }),
            el('button.btn.secondary.sm', { type: 'button', text: 'Review questions', onclick: () => {
              clear(listBox).appendChild(questionList({ exam_code: t.exam_code, subject: s.name, status: s.bank_pending ? 'pending' : '' }, t.locked));
              listBox.scrollIntoView({ behavior: 'smooth' });
            } }),
          ]),
        ]),
        el('div.progress', el(`span${pct < 100 ? '.warn' : ''}`, { style: `width:${pct}%` })),
        el('div.gen-form', [
          el('div', [el('label', { text: 'How many' }), count]),
          el('div', [el('label', { text: 'Difficulty' }), diff]),
          el('div', [el('label', { text: 'Focus (optional)' }), focus]),
          el('label.check', [auto, 'Auto-approve']),
          gen,
        ]),
      ]));
    });
    body.append(el('div.row.mt', [el('a.btn.secondary', { href: `#/test/${t.id}/paper`, text: 'Next: Build question paper →' })]), el('div.mt'), listBox);
  }

  // Reusable question list with filters, bulk actions, edit.
  function questionList(filter, locked) {
    const state = { page: 1, status: filter.status || '', q: '', difficulty: '' };
    const box = el('div.card');
    const listEl = el('div');
    const info = el('span.muted.small');
    const statusSel = el('select', [['', 'All statuses'], ['pending', 'Pending review'], ['approved', 'Approved'], ['rejected', 'Rejected']].map(([v, l]) => el('option', { value: v, text: l, selected: v === state.status })));
    const diffSel = el('select', [['', 'Any difficulty'], ['easy', 'Easy'], ['medium', 'Medium'], ['hard', 'Hard']].map(([v, l]) => el('option', { value: v, text: l })));
    const search = el('input', { type: 'search', placeholder: 'Search text or topic…' });
    const selectAll = el('input', { type: 'checkbox' });
    const selected = new Set();
    let timer;
    statusSel.addEventListener('change', () => { state.status = statusSel.value; state.page = 1; load(); });
    diffSel.addEventListener('change', () => { state.difficulty = diffSel.value; state.page = 1; load(); });
    search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.q = search.value; state.page = 1; load(); }, 300); });
    selectAll.addEventListener('change', () => listEl.querySelectorAll('input[data-qid]').forEach((c) => { c.checked = selectAll.checked; c.dispatchEvent(new Event('change')); }));

    const bulk = (action, label, cls) => el(`button.btn.sm.${cls}`, { type: 'button', text: label, onclick: handle(async () => {
      if (!selected.size) { toast('Select questions first'); return; }
      if (action === 'delete' && !(await confirmBox('Delete questions', `Delete ${selected.size} selected question(s)?`, 'Delete', 'danger'))) return;
      const r = await api('/api/admin/questions/bulk', { method: 'POST', body: { ids: [...selected], action } });
      toast(r.skipped ? `Done. ${r.skipped} question(s) are in a paper and were kept.` : 'Done', 'success');
      load();
    }) });

    const tagBtn = el('button.btn.sm.purple', { type: 'button', text: '✦ Auto-tag difficulty' });
    tagBtn.addEventListener('click', handle(() => withBusy(tagBtn, async () => {
      if (!selected.size) { toast('Select questions first'); return; }
      const r = await api('/api/admin/questions/classify', { method: 'POST', body: { ids: [...selected] } });
      toast(`Gemini tagged ${r.updated}: ${r.easy} easy · ${r.medium} medium · ${r.hard} hard`, 'success');
      load();
    })));

    async function load() {
      selected.clear(); selectAll.checked = false;
      const qs = new URLSearchParams({ page: state.page, limit: 25 });
      if (filter.exam_code) qs.set('exam_code', filter.exam_code);
      if (filter.subject) qs.set('subject', filter.subject);
      if (state.status) qs.set('status', state.status);
      if (state.difficulty) qs.set('difficulty', state.difficulty);
      if (state.q) qs.set('q', state.q);
      const r = await api(`/api/admin/questions?${qs}`);
      info.textContent = `${r.total} question(s)`;
      clear(listEl);
      if (!r.items.length) listEl.appendChild(el('p.muted', { text: 'No questions match.' }));
      r.items.forEach((q, i) => listEl.appendChild(questionCard(q, (r.page - 1) * r.limit + i + 1, { selectable: true, selected, onChange: load, locked })));
      const pages = Math.ceil(r.total / r.limit);
      if (pages > 1) {
        listEl.appendChild(el('div.row', [
          el('button.btn.secondary.sm', { type: 'button', text: '← Prev', disabled: r.page <= 1, onclick: () => { state.page--; load(); } }),
          el('span.small', { text: `Page ${r.page} of ${pages}` }),
          el('button.btn.secondary.sm', { type: 'button', text: 'Next →', disabled: r.page >= pages, onclick: () => { state.page++; load(); } }),
        ]));
      }
    }
    box.append(
      el('div.card-title', [
        el('h3', { text: filter.subject ? `${filter.exam_code} · ${filter.subject}` : 'Questions' }),
        el('button.btn.secondary.sm', { type: 'button', text: '+ Add manually', onclick: () => editQuestion({ exam_code: filter.exam_code || '', subject: filter.subject || '', options: ['', '', '', ''], correct_index: 0, difficulty: 'medium', status: 'approved' }, load) }),
      ]),
      el('div.row.mb', [el('div.grow', search), statusSel, diffSel]),
      el('div.row.mb', [el('label.check', [selectAll, 'Select all on page']), bulk('approve', 'Approve', 'green'), bulk('reject', 'Reject', 'secondary'), bulk('delete', 'Delete', 'danger'), tagBtn, el('div.grow'), info]),
      listEl,
    );
    handle(load)();
    return box;
  }

  function questionCard(q, n, { selectable, selected, onChange, locked, chosen } = {}) {
    const cb = selectable ? el('input', { type: 'checkbox', 'data-qid': q.id }) : null;
    if (cb) cb.addEventListener('change', () => (cb.checked ? selected.add(q.id) : selected.delete(q.id)));
    const setStatus = (status) => handle(async () => { await api('/api/admin/questions/bulk', { method: 'POST', body: { ids: [q.id], action: status } }); onChange && onChange(); });
    return el('div.q-item', [
      el('div.q-head', [cb, el('b', { text: `Q${n}.` }), KLRender.rich(el('div.q-text'), q.text), q.status ? badge(q.status) : null]),
      KLRender.diagram(q.diagram),
      el(`ol${q.options_format === 'smiles' ? '.structures' : ''}`, q.options.map((o, i) => el(`li${i === q.correct_index ? '.correct' : ''}${chosen === i && chosen !== q.correct_index ? '.chosen' : ''}`, [
        KLRender.option(o, q.options_format),
        i === q.correct_index ? el('span.mark', { text: ' ✓' }) : null,
        chosen === i ? el('span.mark', { text: ' ← student' }) : null,
      ]))),
      q.explanation ? el('div.expl', [el('b', { text: 'Explanation: ' }), KLRender.rich(el('span'), q.explanation)]) : null,
      onChange ? el('div.q-foot', [
        el(`span.badge.diff-${q.difficulty}`, { text: q.difficulty }),
        el('span', { text: [q.exam_code, q.subject, q.topic, q.source].filter(Boolean).join(' · ') }),
        q.used_in ? el('span.badge.blue', { text: `in ${q.used_in} paper(s)` }) : null,
        el('div.grow'),
        q.status !== 'approved' ? el('button.btn.green.sm', { type: 'button', text: 'Approve', onclick: setStatus('approve') }) : null,
        q.status !== 'rejected' ? el('button.btn.secondary.sm', { type: 'button', text: 'Reject', onclick: setStatus('reject') }) : null,
        el('button.btn.secondary.sm', { type: 'button', text: 'Edit', onclick: () => editQuestion(q, onChange, locked) }),
        el('button.btn.danger.sm', { type: 'button', text: 'Delete', onclick: handle(async () => {
          if (!(await confirmBox('Delete question', 'Delete this question permanently?', 'Delete', 'danger'))) return;
          await api(`/api/admin/questions/${q.id}`, { method: 'DELETE' }); onChange();
        }) }),
      ]) : null,
    ]);
  }

  function editQuestion(q, onSaved) {
    const f = {
      exam_code: el('input', { type: 'text', value: q.exam_code || '', maxlength: 20 }),
      subject: el('input', { type: 'text', value: q.subject || '', maxlength: 80 }),
      topic: el('input', { type: 'text', value: q.topic || '', maxlength: 120 }),
      difficulty: el('select', ['easy', 'medium', 'hard'].map((d) => el('option', { value: d, text: d, selected: q.difficulty === d }))),
      text: el('textarea', { rows: 5, value: q.text || '', maxlength: 4000 }),
      explanation: el('textarea', { rows: 2, value: q.explanation || '', maxlength: 2000 }),
      status: el('select', ['approved', 'pending', 'rejected'].map((d) => el('option', { value: d, text: d, selected: q.status === d }))),
    };
    const opts = q.options.map((o) => el('input', { type: 'text', value: o, maxlength: 1000 }));
    const radios = opts.map((_, i) => el('input', { type: 'radio', name: 'correct', value: i, checked: i === q.correct_index }));
    const d = q.diagram || {};
    const fmt = el('select', [['text', 'Text / formulas'], ['smiles', 'Chemical structures (SMILES)']].map(([v, l]) => el('option', { value: v, text: l, selected: (q.options_format || 'text') === v })));
    const dKind = el('select', [['none', 'No diagram'], ['smiles', 'Chemical structure (SMILES)'], ['svg', 'SVG drawing']].map(([v, l]) => el('option', { value: v, text: l, selected: (d.kind || 'none') === v })));
    const dCode = el('textarea', { rows: 3, value: d.code || '', maxlength: 30000, placeholder: 'SMILES (e.g. CC(=O)O) or <svg viewBox="0 0 360 220">…</svg>' });
    const dCap = el('input', { type: 'text', value: d.caption || '', maxlength: 200 });
    const preview = el('div.q-item');
    const draw = () => {
      const cur = {
        text: f.text.value, options: opts.map((o) => o.value), correct_index: radios.findIndex((r) => r.checked),
        explanation: f.explanation.value, options_format: fmt.value,
        diagram: dKind.value !== 'none' && dCode.value ? { kind: dKind.value, code: dCode.value, caption: dCap.value } : null,
      };
      clear(preview).append(...questionCard(cur, 1).childNodes);
    };
    [f.text, f.explanation, fmt, dKind, dCode, dCap, ...opts, ...radios].forEach((x) => x.addEventListener('input', draw));
    draw();
    modal({
      title: q.id ? `Edit question #${q.id}` : 'Add question',
      wide: true,
      body: [
        el('div.grid-4', [field('Exam code', f.exam_code), field('Section / subject', f.subject), field('Topic', f.topic), field('Difficulty', f.difficulty)]),
        field('Question', f.text, 'Formulas in LaTeX between $…$ (e.g. $\\frac{1}{2}mv^2$); chemistry with $\\ce{H2SO4}$. Line breaks for passages or tables.'),
        field('Options format', fmt),
        el('label', { text: 'Options (select the correct one)' }),
        ...opts.map((o, i) => el('div.row.mb', [radios[i], el('b', { text: 'ABCD'[i] }), el('div.grow', o)])),
        field('Explanation', f.explanation),
        el('div.grid-3', [field('Diagram', dKind), field('Diagram caption', dCap), field('Status', f.status)]),
        field('Diagram source', dCode),
        el('label', { text: 'Live preview' }), preview,
      ],
      actions: [
        { label: 'Cancel', class: 'secondary' },
        { label: 'Save', onClick: handle(async (close) => {
          const body = {
            exam_code: f.exam_code.value, subject: f.subject.value, topic: f.topic.value, difficulty: f.difficulty.value,
            text: f.text.value, explanation: f.explanation.value, status: f.status.value,
            options: opts.map((o) => o.value), correct_index: radios.findIndex((r) => r.checked),
            options_format: fmt.value,
            diagram: dKind.value !== 'none' && dCode.value.trim() ? { kind: dKind.value, code: dCode.value, caption: dCap.value } : null,
          };
          await api(q.id ? `/api/admin/questions/${q.id}` : '/api/admin/questions', { method: q.id ? 'PUT' : 'POST', body });
          toast('Question saved', 'success'); close(); onSaved && onSaved();
        }) },
      ],
    });
  }

  // ----- paper -----
  async function tabPaper(t, body) {
    const p = await api(`/api/admin/tests/${t.id}/paper`);
    const total = t.sections.reduce((a, s) => a + s.question_count, 0);
    const inPaper = t.sections.reduce((a, s) => a + s.paper_count, 0);
    const build = (sectionId) => handle(async (ev) => {
      const btn = ev.currentTarget;
      const started = t.locked ? ' Candidates who have already started keep the paper they were given; candidates who start after this get the new paper.' : '';
      if (inPaper && !sectionId && !(await confirmBox('Rebuild paper', `This replaces the current paper with a fresh random pull from the approved bank.${started}`, 'Rebuild'))) return;
      if (t.locked && sectionId && !(await confirmBox('Re-pull section', `This replaces this section's questions with a fresh pull from the approved bank.${started}`, 'Re-pull'))) return;
      await withBusy(btn, async () => {
        const r = await api(`/api/admin/tests/${t.id}/paper/build`, { method: 'POST', body: sectionId ? { section_id: sectionId } : {} });
        const short = r.report.filter((x) => x.pulled < x.required);
        if (short.length) toast(`Not enough approved questions: ${short.map((x) => `${x.section} ${x.pulled}/${x.required}`).join(', ')}. Generate more in Question Bank.`, 'error');
        else toast('Question paper built', 'success');
        route();
      });
    });
    if (t.selection_mode === 'random') {
      body.appendChild(el('div.alert.info', { text: `Random mode: every student gets their own set drawn from the approved bank (Easy ${t.mix_easy}% · Medium ${t.mix_medium}% · Hard ${t.mix_hard}%). You don't need to build a paper — "Build" below only creates a sample paper so you can preview what a student sees. To give every candidate the paper set here, build it, then in Setup choose "Same question paper for all students".` }));
    }
    body.append(
      el('div.card', [
        el('div.card-title', [
          el('div', [el('h3', { text: `${t.selection_mode === 'random' ? 'Sample paper' : 'Question paper'} — ${inPaper}/${total} questions` }), el('div.small.muted', { text: 'Questions are pulled randomly from approved bank questions, preferring ones not used in other papers.' })]),
          el('button.btn', { type: 'button', text: inPaper ? 'Rebuild entire paper' : 'Build question paper', onclick: build(null) }),
        ]),
        el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Section', 'Required', 'In paper', 'Approved in bank', ''].map((h) => el('th', { text: h })))),
          el('tbody', t.sections.map((s) => el('tr', [
            el('td', el('b', { text: s.name })), el('td', { text: s.question_count }),
            el('td', el(`span.badge.${s.paper_count >= s.question_count ? 'approved' : 'pending'}`, { text: s.paper_count })),
            el('td', { text: s.bank_approved }),
            el('td', el('button.btn.secondary.sm', { type: 'button', text: 'Re-pull section', onclick: build(s.id) })),
          ]))),
        ])),
      ]),
      ...p.sections.filter((s) => s.questions.length).map((s) => el('div.card', [
        el('h3', { text: `${s.name} (${s.questions.length})` }),
        ...s.questions.map((q, i) => {
          const card = questionCard(q, i + 1);
          if (!t.locked) {
            card.appendChild(el('div.q-foot', [el('div.grow'), el('button.btn.danger.sm', { type: 'button', text: 'Remove from paper', onclick: handle(async () => {
              await api(`/api/admin/tests/${t.id}/paper/${q.id}`, { method: 'DELETE' }); route();
            }) })]));
          }
          return card;
        }),
      ])),
    );
  }

  // ----- access / pass key -----
  async function tabAccess(t, body) {
    if (t.registration_mode === 'crm') return tabAccessCrm(t, body);
    const pk = t.has_passkey ? (await api(`/api/admin/tests/${t.id}/passkey`)).passkey : null;
    const shown = el('span.passkey', { text: pk ? '••••••••' : 'Not set' });
    let visible = false;
    const toggle = el('button.btn.secondary.sm', { type: 'button', text: 'Show', disabled: !pk, onclick: () => {
      visible = !visible; shown.textContent = visible ? pk : '••••••••'; toggle.textContent = visible ? 'Hide' : 'Show';
    } });
    const custom = el('input', { type: 'text', placeholder: 'Or type your own (6-32 chars)', maxlength: 32 });
    const setKey = (random) => handle(async () => {
      if (pk && !(await confirmBox('Change pass key', 'Students who have not unlocked the exam yet will need the new key.', 'Change'))) return;
      const r = await api(`/api/admin/tests/${t.id}/passkey`, { method: 'POST', body: random ? {} : { passkey: custom.value } });
      modal({ title: 'New pass key', body: [el('p', { text: 'Announce this pass key to all students in the session:' }), el('div.passkey', { text: r.passkey })], actions: [{ label: 'Done', onClick: (c) => { c(); route(); } }] });
    });
    const random = t.selection_mode === 'random';
    const ready = random ? t.sections.every((s) => s.bank.enough) : t.sections.every((s) => s.paper_count >= s.question_count);
    const url = `${location.origin}/`;
    body.append(
      el('div.grid-2', [
        el('div.card', [
          el('h3', { text: 'Session pass key' }),
          el('p.muted.small', { text: 'All students in this session use the same pass key after registering. It is stored hashed for login checks and encrypted for your reference.' }),
          el('div.row.mb', [shown, toggle, pk ? el('button.btn.secondary.sm', { type: 'button', text: 'Copy', onclick: () => navigator.clipboard.writeText(pk).then(() => toast('Copied')) }) : null]),
          el('div.row', [el('button.btn', { type: 'button', text: '⟳ Generate random key', onclick: setKey(true) })]),
          el('div.row.mt', [el('div.grow', custom), el('button.btn.secondary', { type: 'button', text: 'Set', onclick: setKey(false) })]),
        ]),
        el('div.card', [
          el('h3', { text: 'Go-live checklist' }),
          el('ul.checklist', [
            check(t.sections.every((s) => s.syllabus), 'Syllabus set for every section'),
            random
              ? check(ready, `Approved bank covers every section (${t.sections.map((s) => `${s.name} ${s.bank.total}/${s.question_count}`).join(', ')}) — each student gets a random set`)
              : check(ready, `Question paper complete (${t.sections.map((s) => `${s.name} ${s.paper_count}/${s.question_count}`).join(', ')})`),
            check(t.sections.every((s) => s.bank.exact_mix), `Exact difficulty mix available (Easy ${t.mix_easy}% · Medium ${t.mix_medium}% · Hard ${t.mix_hard}%)`),
            check(t.max_violations > 0, t.max_violations > 0 ? `Exam closes at violation no. ${t.max_violations}` : 'Violations are only recorded (exam never closes)'),
            check(!!t.start_at, t.start_at ? `Scheduled: ${fmtDate(t.start_at)} → ${fmtDate(t.end_at)}` : 'No schedule set'),
            check(t.has_passkey, 'Pass key generated'),
          ]),
          el('div.row.mt', [
            t.status !== 'live' ? el('button.btn.green.lg', { type: 'button', text: '● Go live', disabled: !ready || !t.has_passkey, onclick: () => setStatus(t, 'live') }) : el('span.badge.live', { text: 'LIVE' }),
            t.status === 'live' ? el('button.btn.danger', { type: 'button', text: 'Close test', onclick: () => setStatus(t, 'closed') }) : null,
          ]),
          el('p.small.mt', ['Student portal: ', el('a', { href: url, target: '_blank', rel: 'noopener', text: url })]),
        ]),
      ]),
    );
  }
  async function tabAccessCrm(t, body) {
    const c = await api(`/api/admin/tests/${t.id}/crm`);
    const random = t.selection_mode === 'random';
    const ready = random ? t.sections.every((s) => s.bank.enough) : t.sections.every((s) => s.paper_count >= s.question_count);
    body.append(el('div.grid-2', [
      el('div.card', [
        el('h3', { text: 'CRM exam' }),
        el('p.muted.small', { text: 'Candidates come only from the Edmission CRM. Each gets a personal exam link (/e/…) and logs in with a one-time code; there is no pass key.' }),
        el('ul.checklist', [
          check(!!t.public_code, `CRM exam code: ${t.public_code || 'not set'}`),
          check(!!t.reg_close_at, t.reg_close_at ? `Registration closes ${fmtDate(t.reg_close_at)}` : 'No registration cut-off (CRM can add students until the exam ends)'),
          check(c.candidates > 0, `${c.candidates} candidates from the CRM${c.revoked ? ` (${c.revoked} revoked)` : ''}`),
          check(true, t.face_match ? `Face check on · passed ${c.face.passed} · review ${c.face.review} · mismatch ${c.face.failed}` : 'Face check off'),
        ]),
        el('p.small.mt', ['Applicant login without a link: ', el('a', { href: `${location.origin}/crm?test=${t.id}`, target: '_blank', rel: 'noopener', text: `${location.origin}/crm?test=${t.id}` })]),
      ]),
      el('div.card', [
        el('h3', { text: 'Go-live checklist' }),
        el('ul.checklist', [
          check(t.sections.every((s) => s.syllabus), 'Syllabus set for every section'),
          random
            ? check(ready, `Approved bank covers every section (${t.sections.map((s) => `${s.name} ${s.bank.total}/${s.question_count}`).join(', ')})`)
            : check(ready, `Question paper complete (${t.sections.map((s) => `${s.name} ${s.paper_count}/${s.question_count}`).join(', ')})`),
          check(!!t.start_at, t.start_at ? `Exam opens only in its window: ${fmtDate(t.start_at)} → ${fmtDate(t.end_at)}` : 'No schedule set'),
        ]),
        el('div.row.mt', [
          t.status !== 'live' ? el('button.btn.green.lg', { type: 'button', text: '● Go live', disabled: !ready || !t.public_code, onclick: () => setStatus(t, 'live') }) : el('span.badge.live', { text: 'LIVE' }),
          t.status === 'live' ? el('button.btn.danger', { type: 'button', text: 'Close test', onclick: () => setStatus(t, 'closed') }) : null,
        ]),
        el('p.small.muted.mt', { text: 'Going live early is safe: candidates can log in only between the window start and end.' }),
      ]),
    ]));
  }
  const check = (ok, text) => el('li', [el(`span.${ok ? 'ok' : 'no'}`, { text: ok ? '✔ ' : '✘ ' }), text]);

  // ----- students -----
  const faceBadge = (st) => (st && st !== 'pending' ? el(`span.badge.${st === 'passed' ? 'approved' : st === 'review' ? 'pending' : 'red'}`, { text: `FACE ${st.toUpperCase()}` }) : el('span.badge', { text: 'FACE NOT CHECKED' }));
  // Spot allow: let a walk-in candidate (application number not on the uploaded list) write the exam.
  function spotAllowCard(t) {
    const list = () => (t.app_allowlist ? t.app_allowlist.split('\n') : []);
    const info = el('span.small.muted');
    const showInfo = () => { info.textContent = list().length ? `${list().length} application numbers allowed` : 'No list: every application number can register'; };
    showInfo();
    document.addEventListener('kl-allowlist', () => showInfo());
    const nums = el('input', { type: 'text', maxlength: 2000, placeholder: 'e.g. 270121999  (several: separate with commas)', autocapitalize: 'characters', spellcheck: 'false' });
    const result = el('div.small.mt');
    const check = el('input', { type: 'text', maxlength: 30, placeholder: 'Application number', autocapitalize: 'characters', spellcheck: 'false' });
    const checkOut = el('span.small');
    const addBtn = el('button.btn', { type: 'submit', text: 'Allow for this exam' });
    const form = el('form', { onsubmit: (e) => {
      e.preventDefault();
      withBusy(addBtn, async () => {
        try {
          const r = await api(`/api/admin/tests/${t.id}/allow`, { method: 'POST', body: { numbers: nums.value } });
          t.app_allowlist = [...list(), ...r.added].join('\n');
          showInfo(); doCheck();
          result.textContent = [r.added.length ? `✔ Allowed: ${r.added.join(', ')}` : '', r.already.length ? `Already on the list: ${r.already.join(', ')}` : ''].filter(Boolean).join(' · ');
          result.className = 'small mt alert success';
          toast(r.added.length ? `${r.added.length} application number(s) allowed. The candidate can register now.` : 'Already on the list', 'success');
          nums.value = ''; nums.focus();
        } catch (ex) { result.textContent = ex.message; result.className = 'small mt alert error'; }
      });
    } }, [el('div.row', [el('div.grow', nums), addBtn])]);
    const doCheck = () => {
      const n = check.value.trim().toUpperCase();
      if (!n) { checkOut.textContent = ''; return; }
      const ok = !list().length || list().includes(n);
      checkOut.textContent = ok ? `✔ ${n} can register` : `✘ ${n} is not on the list`;
      checkOut.style.color = ok ? 'var(--ok, #15803d)' : 'var(--danger, #b91c1c)';
    };
    check.addEventListener('input', doCheck);
    // No application number at all: issue a new one (SP-<test>-0001 ...) and allow it.
    const genCount = el('input', { type: 'number', value: 1, min: 1, max: 200, style: 'width:5.5em' });
    const genOut = el('div.small.mt');
    const genBtn = el('button.btn.secondary', { type: 'button', text: 'Generate new application number', onclick: () => withBusy(genBtn, async () => {
      try {
        const r = await api(`/api/admin/tests/${t.id}/allow/generate`, { method: 'POST', body: { count: Number(genCount.value) || 1 } });
        if (list().length) t.app_allowlist = [...list(), ...r.numbers].join('\n');
        showInfo(); doCheck();
        clear(genOut).append(el('div.alert.success', [
          el('div', { text: `New application number${r.numbers.length > 1 ? 's' : ''} (write on the hall ticket and give to the candidate):` }),
          el('div', { style: 'font-size:1.25em;font-weight:700;letter-spacing:.04em;margin-top:.25em', text: r.numbers.join(', ') }),
        ]));
      } catch (ex) { clear(genOut).append(el('div.alert.error', { text: ex.message })); }
    }) });
    const removeBtn = el('button.btn.secondary.sm', { type: 'button', text: 'Remove from list', onclick: handle(async () => {
      const n = check.value.trim().toUpperCase();
      if (!n || !list().includes(n)) { toast('Type an application number that is on the list', 'error'); return; }
      if (!(await confirmBox('Remove application number', `Remove ${n} from the allowed list? They will not be able to register (anyone already registered is not affected).`, 'Remove', 'danger'))) return;
      await api(`/api/admin/tests/${t.id}/allow/${encodeURIComponent(n)}`, { method: 'DELETE' });
      t.app_allowlist = list().filter((x) => x !== n).join('\n');
      showInfo(); doCheck(); toast(`${n} removed`, 'success');
    }) });
    return el('div.card', [
      el('div.card-title', [el('h3', { text: 'Spot allow — walk-in candidate' }), info]),
      el('p.small.muted', { text: 'A candidate whose application number is not on the list came to the centre with a hall ticket? Verify the hall ticket, enter the application number here and click Allow. They can then register on the student page with their own details and the pass key. No application number at all? Click Generate to issue a new one. There is no limit on how many you allow.' }),
      form, result,
      el('div.row.mt', [el('span.small', { text: 'No application number?' }), genCount, genBtn]), genOut,
      el('div.row.mt', [el('span.small', { text: 'Check a number:' }), el('div', check), checkOut, removeBtn]),
    ]);
  }

  // Upload student list (exams that do not get their students from the CRM). Limits match server/routes/admin.js.
  const UPLOAD_MAX_ROWS = 50000, UPLOAD_MAX_MB = 12, SPOT_MAX_ROWS = 20000;
  function uploadListCard(t, counts) {
    const byNumber = ['application', 'hallticket'].includes(t.registration_mode);
    const cols = t.registration_mode === 'hallticket' ? 'Application No, Student Name, Hall Ticket No, Email, Mobile'
      : t.registration_mode === 'application' ? 'Application No, Student Name' : 'Student Name, Email, Mobile';
    const waiting = counts.waiting, onList = counts.listed;
    const ta = el('textarea', { rows: 7, spellcheck: 'false', placeholder: `Copy the rows from Excel WITH the header row and paste here.
Columns needed: ${cols}` });
    const out = el('div.small.mt');
    const fileIn = el('input', { type: 'file', accept: '.xlsx,.csv,.txt,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv' });
    const toB64 = (f) => new Promise((ok, bad) => { const rd = new FileReader(); rd.onload = () => ok(String(rd.result).split(',')[1] || ''); rd.onerror = bad; rd.readAsDataURL(f); });
    const btn = el('button.btn', { type: 'button', text: '⬆ Upload student list', onclick: () => withBusy(btn, async () => {
      try {
        const f = fileIn.files && fileIn.files[0];
        if (!f && !ta.value.trim()) throw new Error('Choose the Excel or CSV file first (or paste the rows below)');
        if (f && f.size > UPLOAD_MAX_MB * 1024 * 1024) throw new Error(`The file is larger than ${UPLOAD_MAX_MB} MB. Keep only the needed columns, save it as CSV, or split it into two files.`);
        const body = f ? { file: await toB64(f), filename: f.name } : { text: ta.value };
        const r = await api(`/api/admin/tests/${t.id}/students/import`, { method: 'POST', body });
        fileIn.value = '';
        clear(out).append(el(`div.alert.${r.skipped_count ? 'warn' : 'success'}`, [
          el('div', { text: `✔ ${r.added} added, ${r.updated} updated, ${r.skipped_count} not taken (of ${r.rows} rows). ${r.listed} students on the list${byNumber ? `; ${r.allowed} application numbers allowed` : ''}.` }),
          ...(r.skipped || []).map((x) => el('div', { text: `Row ${x.line} ${x.key || ''}: ${x.reason}` })),
        ]), r.schedule && r.schedule.some((x) => x.day) ? el('div.alert.success.mt', [
          el('b', { text: 'Exam schedule from the list:' }),
          ...r.schedule.map((x) => el('div', { text: `${x.label}${x.slot ? ` · ${x.slot}` : ''}${x.centre ? ` · ${x.centre}` : ''}: ${x.listed} candidates` })),
          el('a', { href: `#/test/${t.id}/schedule`, text: 'Open the Schedule & Day-wise tab →' }),
        ]) : el('div.small.muted.mt', { text: 'No "Date of exam" column found in the file, so no schedule was set.' }));
        if (r.allowlist !== undefined) { t.app_allowlist = r.allowlist; document.dispatchEvent(new Event('kl-allowlist')); }
        toast(`${r.added + r.updated} students uploaded`, 'success');
        ta.value = '';
      } catch (ex) { clear(out).append(el('div.alert.error', { text: ex.message })); }
    }) });
    const clearBtn = el('button.btn.secondary.sm', { type: 'button', text: 'Remove students who have not registered yet', onclick: handle(async () => {
      if (!(await confirmBox('Remove uploaded students', `Remove the ${waiting} uploaded students who have not registered yet (to upload a corrected list)? Students who already registered are kept.`, 'Remove', 'danger'))) return;
      const r = await api(`/api/admin/tests/${t.id}/students/listed`, { method: 'DELETE' });
      toast(`${r.removed} removed`, 'success'); route();
    }) });
    return el('div.card', [
      el('div.card-title', [el('h3', { text: 'Upload student list' }), el('span.small.muted', { text: onList ? `${onList} on the list · ${waiting} not registered yet` : 'No list uploaded' })]),
      el('p.small.muted', { text: byNumber
        ? `Choose the Excel (.xlsx) or CSV file of the students, with the header row (${cols}). Only these application numbers can register (plus walk-ins added with Spot allow). A candidate registers with the details on the hall ticket; the hall ticket number must match the list. Uploading again adds new students and corrects those who have not registered yet.`
        : `Choose the Excel (.xlsx) or CSV file of the students, with the header row (${cols}). Once a list is uploaded, only these emails can register. Uploading again adds new students and corrects those who have not registered yet.` }),
      byNumber ? el('div.alert.mb', [
        el('div.row', [el('b', { text: '1. Download the template, fill in the students, save it.' }),
          el('a.btn.secondary.sm', { href: '/admin/templates/KL_student_list_upload_template.xlsx', download: 'KL_student_list_upload_template.xlsx', text: '⬇ Download template (Excel)' })]),
        el('div.small', { text: 'Needed columns: APPL NO, HT NO, FULL NAME, DATE OF EXAM, TIME. The TIME end decides when login closes (e.g. 10:00 AM – 03:00 PM lets candidates start until 3 PM). The template has an Example sheet and a How to fill sheet; only the first sheet is read.' }),
      ]) : null,
      el('div.small.muted.mb', { text: `Limit: up to ${UPLOAD_MAX_ROWS.toLocaleString('en-IN')} students and ${UPLOAD_MAX_MB} MB in one file (.xlsx or CSV; old .xls is not accepted). More students? Split the list into several files and upload them one after another. Upload when no exam is running: a 20,000-row file pauses the site for 2–3 seconds.` }),
      el('div.row', [el('b.small', { text: byNumber ? '2. Choose the filled Excel (.xlsx) or CSV file:' : 'Excel (.xlsx) or CSV file:' }), fileIn]),
      el('details.mt', [el('summary.small', { text: 'Or paste the rows copied from Excel' }), ta]),
      el('div.row.mt', [btn, waiting ? clearBtn : null]), out,
    ]);
  }

  const retakeBadge = (s) => (s.retakes ? el('span.badge.pending', { text: `RETAKE ×${s.retakes}`, style: 'margin-left:4px' }) : null);
  const statusCell = (s) => (s.attempt_status ? [badge(s.attempt_status), s.camera ? el('span.badge.pending', { text: s.camera === 'none' ? 'NO CAMERA' : 'CAMERA LOST', style: 'margin-left:4px' }) : '', retakeBadge(s)]
    : s.listed && !s.reg_ip ? [el('span.badge.pending', { text: 'ON LIST · NOT REGISTERED' }), retakeBadge(s)] : [el('span.badge', { text: 'NOT STARTED' }), retakeBadge(s)]);
  const attemptButtons = (s) => [
    s.attempt_status === 'in_progress' ? el('button.btn.secondary.sm', { type: 'button', text: 'Force submit', onclick: handle(async () => {
      if (!(await confirmBox('Force submit', `Submit ${s.full_name}'s exam now?`, 'Submit'))) return;
      await api(`/api/admin/attempts/${s.attempt_id}/submit`, { method: 'POST' }); route();
    }) }) : null,
    s.attempt_id ? el('button.btn.secondary.sm', { type: 'button', text: 'Allow retake', onclick: handle(async () => {
      if (!(await confirmBox('Allow retake', `Delete ${s.full_name}'s attempt and answers so they can start again?`, 'Reset', 'danger'))) return;
      await api(`/api/admin/attempts/${s.attempt_id}/reset`, { method: 'POST' }); route();
    }) }) : null,
  ];

  async function tabStudents(t, body) {
    // One page at a time from the server, so an exam of 20,000+ candidates opens quickly; the search box looks up an
    // application number (or hall ticket no., name, mobile, email) among all of them. Spot hall tickets have their own tab.
    const PER = 50;
    const spotQ = hasSpot(t) ? '&spot=0' : '';
    // A search looks through everyone, spot hall tickets included (marked SPOT), so any application number is found.
    const url = (p, q) => `/api/admin/tests/${t.id}/students?page=${p}&per=${PER}${q ? `&q=${encodeURIComponent(q)}` : spotQ}`;
    const firstPage = await api(url(1, ''));
    const counts = firstPage.counts;
    const filter = el('input', { type: 'search', placeholder: 'Type the application number (or hall ticket no., name, mobile, email)…', autocomplete: 'off', spellcheck: 'false' });
    const tbody = el('tbody');
    let cur = firstPage, seq = 0;
    // The same page buttons above and below the table.
    const bars = [0, 1].map(() => {
      const b = (text, go) => el('button.btn.secondary.sm', { type: 'button', text, onclick: () => load(go()) });
      const x = { info: el('span.small.muted'), first: b('« First', () => 1), prev: b('‹ Previous', () => cur.page - 1), next: b('Next ›', () => cur.page + 1), last: b('Last »', () => cur.pages) };
      x.el = el('div.row.mt.mb', [x.first, x.prev, x.info, x.next, x.last]);
      return x;
    });
    const setInfo = (text) => bars.forEach((x) => { x.info.textContent = text; });
    const row = (s) => el('tr', [
        el('td', { text: s.id }),
        el('td', [el('b', { text: s.full_name }), el('div.small.muted', { text: s.address })]),
        el('td', s.crm_id ? [el('div', { text: `${s.application_no} · ${s.taxonomy || ''}` }), el('div.small', { text: `${s.email} · 📱 ${s.mobile}` }), el('div.small.row', [
          s.revoked ? el('span.badge.red', { text: 'REVOKED' }) : null, s.spot ? el('span.badge.blue', { text: 'SPOT' }) : null, faceBadge(s.face_status),
          s.has_photo ? el('a', { href: `/api/admin/students/${s.id}/photo`, target: '_blank', rel: 'noopener', text: 'application photo' }) : null,
          s.has_face_photo ? el('a', { href: `/api/admin/students/${s.id}/photo?live=1`, target: '_blank', rel: 'noopener', text: 'live photo' }) : null,
        ])] : s.hall_ticket_no ? [el('div', [s.spot ? el('span.badge.blue', { text: 'SPOT' }) : null, el('span', { text: `${s.spot ? ' ' : ''}App No ${s.application_no} · Hall Ticket ${s.hall_ticket_no}` })]), el('div.small', { text: s.email.startsWith('list:') ? 'email and mobile given at registration' : `${s.email} · 📱 ${s.mobile}` })]
          : appNo(s.email) ? el('div', { text: `Application No ${appNo(s.email)}` }) : isNameOnly(s.email) ? el('span.muted', { text: 'name only (trial)' }) : [el('div', { text: s.email }), el('div.small', { text: `📱 ${s.mobile} · Parent ${s.parent_mobile}` })]),
        el('td', [...statusCell(s), s.exam_date ? el('div.small.muted', { text: `📅 ${s.exam_date}${s.exam_slot ? ` · ${s.exam_slot}` : ''}${s.centre ? ` · ${s.centre}` : ''}` }) : null]),
        el('td', { text: s.score ?? '—' }),
        el('td', { text: s.violations ?? '—' }),
        el('td.small', { text: fmtDate(s.created_at) }),
        el('td', el('div.row', [
          ...attemptButtons(s),
          el('button.btn.danger.sm', { type: 'button', text: 'Delete', onclick: handle(async () => {
            if (!(await confirmBox('Delete student', `Delete ${s.full_name} and any attempt?`, 'Delete', 'danger'))) return;
            await api(`/api/admin/students/${s.id}`, { method: 'DELETE' }); load(cur.page);
          }) }),
        ])),
      ]);
    const show = (r) => {
      cur = r;
      clear(tbody).append(...r.rows.map(row));
      if (!r.rows.length) tbody.append(el('tr', el('td', { colspan: 8, class: 'muted', text: r.q ? `No student found for "${r.q}"` : 'No students yet' })));
      const from = (r.page - 1) * r.per + 1;
      setInfo(r.total ? `${r.q ? `${r.total} found · ` : ''}showing ${from}–${from + r.rows.length - 1} of ${r.total} · page ${r.page} of ${r.pages}` : '');
      bars.forEach((x) => { x.first.disabled = x.prev.disabled = r.page <= 1; x.next.disabled = x.last.disabled = r.page >= r.pages; });
    };
    const load = async (p) => {
      const my = ++seq;
      setInfo('Loading…');
      try {
        const r = await api(url(p, filter.value.trim()));
        if (my === seq) show(r);
      } catch (ex) { if (my === seq) setInfo(ex.message); }
    };
    let typing;
    filter.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => load(1), 350); });
    filter.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(typing); load(1); } });
    const searchBtn = el('button.btn', { type: 'button', text: '🔍 Search', onclick: () => { clearTimeout(typing); load(1); } });
    show(firstPage);
    if (['application', 'hallticket', 'contact', 'full'].includes(t.registration_mode)) body.append(uploadListCard(t, counts));
    if (t.registration_mode === 'application') body.append(spotAllowCard(t));
    if (hasSpot(t)) body.append(el('div.alert', [el('span', { text: `Spot hall tickets (${counts.spot}) are listed on the ` }), el('a', { href: `#/test/${t.id}/spot`, text: 'Spot exam' }), el('span', { text: ' tab.' })]));
    body.append(el('div.card', [
      el('div.card-title', [el('h3', { text: `${hasSpot(t) ? 'Students (original list)' : 'Registered students'} (${counts.total})` }), el('div.row', [
        el('button.btn.secondary.sm', { type: 'button', text: '⟳ Refresh', onclick: () => load(cur.page) }),
        el('a.btn.secondary.sm', { href: `/api/admin/tests/${t.id}/students.csv?format=xlsx`, text: '⬇ Excel' }),
      ])]),
      el('div.row', [el('div.grow', filter), searchBtn]),
      bars[0].el,
      el('div.table-wrap', el('table.table', [el('thead', el('tr', ['#', 'Name & address', 'Contact', 'Status', 'Score', 'Violations', 'Registered', ''].map((h) => el('th', { text: h })))), tbody])),
      bars[1].el,
    ]));
  }

  // ----- schedule & day-wise (dates / slots / centres from the uploaded list) -----
  const schedBadge = (st) => el(`span.badge.${{ today: 'live', upcoming: 'pending', past: 'closed', unscheduled: 'draft' }[st] || 'draft'}`, { text: { today: 'TODAY', upcoming: 'UPCOMING', past: 'DONE', unscheduled: 'NO DATE' }[st] || st });
  const scoreCell = (x) => (x.submitted ? `${x.avg_score ?? '—'} / ${x.top_score ?? '—'}` : '—');
  async function scheduleCandidates(t, x) {
    const qs = `day=${encodeURIComponent(x.day || '-')}&slot=${encodeURIComponent(x.slot || '-')}&centre=${encodeURIComponent(x.centre || '-')}`;
    const r = await api(`/api/admin/tests/${t.id}/schedule/candidates?${qs}`);
    const cls = { Submitted: 'approved', Writing: 'live', Absent: 'red', 'Registered, not started': 'pending' };
    modal({ title: `${x.label}${x.slot ? ` · ${x.slot}` : ''}${x.centre ? ` · ${x.centre}` : ''} — ${r.rows.length} candidates`, wide: true, body: [
      el('div.row.mb', [el('a.btn.sm', { href: `/api/admin/tests/${t.id}/schedule/candidates?${qs}&format=xlsx`, text: '⬇ Excel' })]),
      el('div.table-wrap', el('table.table', [
        el('thead', el('tr', ['Name', 'Application No', 'Hall Ticket', 'State / District', 'College', 'Status', 'Score', 'Violations'].map((h) => el('th', { text: h })))),
        el('tbody', r.rows.map((s) => el('tr', [
          el('td', [el('b', { text: s.full_name }), s.spot ? el('span.badge.blue', { text: 'SPOT', style: 'margin-left:4px' }) : null]),
          el('td', { text: s.application_no || '' }), el('td', { text: s.hall_ticket_no || '' }),
          el('td.small', { text: [s.state, s.district].filter(Boolean).join(' / ') }), el('td.small', { text: s.college || '' }),
          el('td', el(`span.badge.${cls[s.state_now] || ''}`, { text: s.state_now.toUpperCase() })),
          el('td', { text: s.score ?? '—' }), el('td', { text: s.violations ?? '—' }),
        ]))),
      ])),
    ] });
  }
  async function tabSchedule(t, body) {
    const r = await api(`/api/admin/tests/${t.id}/schedule`);
    const sum = (k) => r.schedule.reduce((m, x) => m + (x[k] || 0), 0);
    const head = ['Date', '', 'Time slot', 'Centre', 'On list', 'Registered', 'Started', 'Writing now', 'Submitted', 'Absent', 'Auto-submitted', 'Average / Top', ''];
    body.append(
      el('div.card', [
        el('div.card-title', [el('h3', { text: 'Exam schedule' }), el('div.row', [
          el('span.small.muted', { text: r.date_gate ? 'Admits candidates on their scheduled date only (absentees can write later)' : 'Any listed candidate can write on any day the exam is open' }),
          el('button.btn.secondary.sm', { type: 'button', text: '⟳ Refresh', onclick: route }),
          el('a.btn.secondary.sm', { href: `#/analysis/exam=${encodeURIComponent(t.exam_code || '-')}&test=${t.id}${t.hidden ? '&hidden=1' : ''}`, text: '◈ Full analysis' }),
        ])]),
        r.has_schedule ? null : el('div.alert.warn', { text: 'No exam dates yet. Upload the student list with a "Date of exam" column (and "Time", "Exam centre", "State", "District" if you have them) on the Students tab: the schedule appears here, date by date.' }),
        r.schedule.length ? el('div.table-wrap', el('table.table', [
          el('thead', el('tr', head.map((h) => el('th', { text: h })))),
          el('tbody', [
            ...r.schedule.map((x) => el(`tr${x.status === 'today' ? '.rank-1' : ''}`, [
              el('td', el('b', { text: x.label })), el('td', schedBadge(x.status)), el('td.small', { text: x.slot || '—' }), el('td.small', { text: x.centre || '—' }),
              el('td', { text: num(x.listed) }), el('td', { text: num(x.registered) }), el('td', { text: num(x.started) }), el('td', { text: num(x.writing) }),
              el('td', el('b', { text: num(x.submitted) })), el('td', { text: x.status === 'past' ? num(x.absent) : '—' }), el('td', { text: num(x.auto_submitted) }),
              el('td.small', { text: scoreCell(x) }),
              el('td', el('button.btn.secondary.sm', { type: 'button', text: 'Candidates', onclick: handle(() => scheduleCandidates(t, x)) })),
            ])),
            el('tr', [el('td', el('b', { text: 'Total' })), el('td'), el('td'), el('td'), ...['listed', 'registered', 'started', 'writing', 'submitted', 'absent', 'auto_submitted'].map((k) => el('td', el('b', { text: num(sum(k)) }))), el('td'), el('td')]),
          ]),
        ])) : el('p.muted', { text: 'No candidates yet.' }),
        el('div.row.mt', [el('a.btn.sm', { href: `/api/admin/tests/${t.id}/schedule/candidates?format=xlsx`, text: '⬇ All candidates with schedule (Excel)' })]),
      ]),
      el('div.card', [
        el('h3', { text: 'Day-wise activity' }),
        r.daily.length ? el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Date (IST)', 'Registered', 'Spot', 'Edmission pushed', 'Started', 'Submitted', 'Auto-submitted', 'Average / Top', 'AI students', 'AI cost', 'Per student', 'Login codes'].map((h) => el('th', { text: h })))),
          el('tbody', r.daily.map((x) => el('tr', [
            el('td', el('a', { href: `#/reports/${x.day}`, text: x.day })), el('td', { text: num(x.registered) }), el('td', { text: num(x.spot) }), el('td', { text: num(x.pushed) }),
            el('td', { text: num(x.started) }), el('td', el('b', { text: num(x.submitted) })), el('td', { text: num(x.auto_submitted) }), el('td.small', { text: scoreCell(x) }),
            el('td', { text: num(x.ai_students) }), el('td', { text: rupees(x.ai_inr) }), el('td', { text: rupees(x.ai_per_student_inr) }),
            el('td.small', { text: x.otp_sent || x.otp_failed ? `${x.otp_sent} sent${x.otp_failed ? ` · ${x.otp_failed} failed` : ''}` : '—' }),
          ]))),
        ])) : el('p.muted', { text: 'Nothing has happened in this exam yet.' }),
      ]),
    );
  }

  // ----- dashboard: live counts (refreshes every 15 seconds while open) -----
  async function tabDashboard(t, body) {
    const box = el('div');
    const stamp = el('span.small.muted');
    body.append(el('div.card-title', [el('h3', { text: 'Live counts' }), el('div.row', [stamp, el('button.btn.secondary.sm', { type: 'button', text: '⟳ Refresh', onclick: () => load() })])]), box);
    const table = (head, rows) => el('div.table-wrap', el('table.table', [el('thead', el('tr', head.map((h) => el('th', { text: h })))), el('tbody', rows.map((r) => el('tr', r.map((c) => el('td', typeof c === 'object' && c ? c : { text: c ?? '—' })))))]));
    const load = handle(async () => {
      const d = await api(`/api/admin/tests/${t.id}/dashboard`);
      if (!location.hash.startsWith(`#/test/${t.id}`) || !document.body.contains(box)) return;
      const s = d.students, p = d.spot, ai = d.test.proctor_mode === 'ai';
      const spotOn = hasSpot(t) || p.total > 0;
      const tot = (k) => s[k] + p[k];
      stamp.textContent = `Updated ${fmtDate(d.now)}`;
      clear(box).append(
        el('div.stat-grid', [
          stat(tot('writing'), 'Writing now', 'red'),
          stat(tot('registered'), 'Registered', ''),
          stat(tot('started'), 'Wrote the exam (started)', ''),
          stat(tot('submitted'), 'Submitted', 'green'),
          stat(tot('registered_not_started'), 'Registered, not started', 'amber'),
          stat(d.retakes, 'Retakes given', 'amber'),
          ...(spotOn ? [stat(`${p.registered} / ${p.total}`, 'Spot hall tickets used', ''), stat(d.spot_free, 'Spot hall tickets free', 'green')] : []),
        ]),
        el('div.card.mt', [
          el('h3', { text: 'Registered and written' }),
          table(['', 'Total', 'On the list', 'Registered', 'Not registered', 'Started', 'Writing now', 'Submitted'], [
            [el('b', { text: hasSpot(t) ? 'Original candidates' : 'Candidates' }), s.total, s.on_list, s.registered, s.not_registered, s.started, s.writing, s.submitted],
            ...(spotOn ? [[el('b', { text: 'Spot exam' }), p.total, '—', p.registered, `${p.not_registered} free`, p.started, p.writing, p.submitted]] : []),
            [el('b', { text: 'Total' }), tot('total'), s.on_list, tot('registered'), s.not_registered + p.not_registered, tot('started'), tot('writing'), tot('submitted')],
          ]),
          d.revoked ? el('p.small.muted', { text: `${d.revoked} candidate(s) withdrawn by the CRM are not counted.` }) : null,
        ]),
        ai ? el('div.card.mt', [
          el('h3', { text: 'Camera (AI proctoring)' }),
          table(['', hasSpot(t) ? 'Original' : 'Candidates', ...(spotOn ? ['Spot', 'Total'] : [])],
            [['With camera', 'cam_on'], ['No camera', 'cam_none'], ['Camera stopped during the exam', 'cam_lost']]
              .map(([label, k]) => [el('b', { text: label }), s[k], ...(spotOn ? [p[k], s[k] + p[k]] : [])])),
          el('p.small', { text: `Writing now: ${s.writing_cam_on + p.writing_cam_on} with camera, ${s.writing_cam_off + p.writing_cam_off} without camera.` }),
          el('p.small.muted', { text: 'Counted over everyone who started. "No camera" wrote without camera proctoring from the start; "camera stopped" started on camera and finished without it.' }),
        ]) : null,
        d.batches.length ? el('div.card.mt', [
          el('h3', { text: 'Uploaded lists' }),
          table(['Uploaded', 'Candidates', 'Registered', 'Not registered', 'Started', 'Writing now', 'Submitted'], [
            ...d.batches.map((b) => [fmtDate(b.uploaded_at), b.n, b.registered, b.n - b.registered, b.started, b.writing, b.submitted]),
            ...(d.direct.n ? [['Registered without a list', d.direct.n, d.direct.n, 0, d.direct.started, '—', d.direct.submitted]] : []),
          ]),
          el('p.small.muted', { text: 'Each upload is counted on its own, so a day\'s list shows how many of that list registered and wrote the exam.' }),
        ]) : null,
        el('div.card.mt', [
          el('div.card-title', [el('h3', { text: `Retakes and exams ended by staff (${d.retakes + d.ended_by_staff})` })]),
          d.actions.length ? table(['When', 'Action', 'Candidate', 'By', 'Note'], d.actions.map((a) => [fmtDate(a.at), a.action === 'retake' ? 'Retake given' : 'Exam ended', a.student_name, a.admin, a.detail]))
            : el('p.muted', { text: 'No retakes given for this exam.' }),
        ]),
      );
    });
    await load();
    clearInterval(watchTimer);
    watchTimer = setInterval(load, 15000);
  }

  // ----- spot exam: the spot hall tickets, kept apart from the original list -----
  async function tabSpot(t, body) {
    // Used tickets first (newest registration on top), then the free ones in number order.
    const rows = (await api(`/api/admin/tests/${t.id}/students?spot=1`))
      .sort((a, b) => (!!b.reg_ip - !!a.reg_ip) || (a.reg_ip ? b.id - a.id : String(a.application_no).localeCompare(String(b.application_no), 'en', { numeric: true })));
    const used = rows.filter((s) => s.reg_ip);
    const fileIn = el('input', { type: 'file', accept: '.xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv' });
    const out = el('div.small.mt');
    const toB64 = (f) => new Promise((ok, bad) => { const rd = new FileReader(); rd.onload = () => ok(String(rd.result).split(',')[1] || ''); rd.onerror = bad; rd.readAsDataURL(f); });
    const upBtn = el('button.btn', { type: 'button', text: '⬆ Upload spot hall tickets', onclick: () => withBusy(upBtn, async () => {
      try {
        const f = fileIn.files && fileIn.files[0];
        if (!f) throw new Error('Choose the Excel file of spot hall tickets first');
        if (f.size > UPLOAD_MAX_MB * 1024 * 1024) throw new Error(`The file is larger than ${UPLOAD_MAX_MB} MB. Keep only APPL NO and HT NO, or split it into two files.`);
        const r = await api(`/api/admin/tests/${t.id}/spot/import`, { method: 'POST', body: { file: await toB64(f), filename: f.name } });
        fileIn.value = '';
        clear(out).append(el(`div.alert.${r.skipped_count ? 'warn' : 'success'}`, [
          el('div', { text: `✔ ${r.added} spot hall tickets added, ${r.skipped_count} not taken (of ${r.rows} rows). ${r.free} spot hall tickets are free now.` }),
          ...(r.skipped || []).slice(0, 20).map((x) => el('div', { text: `Row ${x.line} ${x.key || ''}: ${x.reason}` })),
        ]));
        toast(`${r.added} spot hall tickets added`, 'success');
        if (r.added) setTimeout(route, 1500);
      } catch (ex) { clear(out).append(el('div.alert.error', { text: ex.message })); }
    }) });
    const show = el('select', [['', 'All spot hall tickets'], ['used', 'Used (registered)'], ['free', 'Free (not used yet)'], ['writing', 'Writing now']].map(([v, l]) => el('option', { value: v, text: l })));
    const filter = el('input', { type: 'search', placeholder: 'Search by application no., hall ticket no., name or mobile…' });
    const tbody = el('tbody');
    const count = el('span.small.muted');
    const render = () => {
      const q = filter.value.trim().toLowerCase();
      const list = rows.filter((s) => (!show.value || (show.value === 'used' ? s.reg_ip : show.value === 'free' ? !s.reg_ip : s.attempt_status === 'in_progress'))
        && (!q || `${s.application_no} ${s.hall_ticket_no} ${s.reg_ip ? `${s.full_name} ${s.email} ${s.mobile}` : ''}`.toLowerCase().includes(q)));
      count.textContent = `${list.length} shown`;
      // A long list of free tickets is shown in pages of 300 to keep the page quick; search finds any one.
      clear(tbody).append(...list.slice(0, 300).map((s) => el('tr', [
        el('td', [el('b', { text: s.application_no }), el('div.small.muted', { text: `HT ${s.hall_ticket_no || '—'}` })]),
        el('td', s.reg_ip ? [el('b', { text: s.full_name }), el('div.small', { text: `${String(s.email).startsWith('list:') ? '' : s.email}${s.mobile ? ` · 📱 ${s.mobile}` : ''}` })] : el('span.muted', { text: 'not used yet' })),
        el('td', s.reg_ip ? statusCell(s) : el('span.badge', { text: 'FREE' })),
        el('td', { text: s.score ?? '—' }),
        el('td', { text: s.violations ?? '—' }),
        el('td', el('div.row', attemptButtons(s))),
      ])), list.length > 300 ? el('tr', el('td', { colspan: 6, class: 'muted small', text: `… ${list.length - 300} more. Search or filter to find one.` })) : '');
    };
    show.addEventListener('change', render);
    filter.addEventListener('input', render);
    render();
    body.append(
      el('div.stat-grid', [
        stat(rows.length, 'Spot hall tickets issued', ''), stat(used.length, 'Used (registered)', ''), stat(rows.length - used.length, 'Free', 'green'),
        stat(rows.filter((s) => s.attempt_status === 'in_progress').length, 'Writing now', 'red'), stat(rows.filter((s) => s.attempt_status === 'submitted').length, 'Submitted', 'green'),
      ]),
      el('div.card.mt', [
        el('div.card-title', [el('h3', { text: 'Upload spot hall tickets' }), el('div.row', [
          el('a.btn.secondary.sm', { href: `/api/admin/tests/${t.id}/spot.csv?free=1&format=xlsx`, text: '⬇ Free hall tickets (Excel)' }),
        ])]),
        el('p.small.muted', { text: 'Choose the Excel sheet from the admissions office with the columns APPL NO and HT NO (S.No and other columns are ignored). Each walk-in candidate gets one row: they register with that application number and hall ticket number, their own name, and the exam pass key. Numbers already in this exam are skipped, so uploading the same sheet again does no harm.' }),
        el('div.alert.mb', [
          el('div.row', [el('b', { text: '1. Download the template, fill in APPL NO and HT NO, save it.' }),
            el('a.btn.secondary.sm', { href: '/admin/templates/KL_spot_hall_tickets_upload_template.xlsx', download: 'KL_spot_hall_tickets_upload_template.xlsx', text: '⬇ Download template (Excel)' })]),
          el('div.small', { text: `Limit: up to ${SPOT_MAX_ROWS.toLocaleString('en-IN')} spot hall tickets and ${UPLOAD_MAX_MB} MB in one file (.xlsx or CSV). If the student's name and exam date are known, use Upload student list on the Students tab instead.` }),
        ]),
        el('div.row', [el('b.small', { text: '2. Choose the filled Excel (.xlsx) or CSV file:' }), fileIn, upBtn]), out,
      ]),
      spotAllowCard(t),
      el('div.card', [
        el('div.card-title', [el('h3', { text: 'Spot hall tickets' }), el('div.row', [count,
          el('button.btn.secondary.sm', { type: 'button', text: '⟳ Refresh', onclick: route }),
          el('a.btn.secondary.sm', { href: `/api/admin/tests/${t.id}/spot.csv?format=xlsx`, text: '⬇ Excel' }),
        ])]),
        el('div.row.mb', [show, el('div.grow', filter)]),
        el('div.table-wrap', el('table.table', [el('thead', el('tr', ['Application / Hall ticket', 'Candidate', 'Status', 'Score', 'Violations', ''].map((h) => el('th', { text: h })))), tbody])),
      ]),
    );
  }

  // ----- results -----
  async function tabResults(t, body) {
    const r = await api(`/api/admin/tests/${t.id}/results`);
    if (t.registration_mode === 'crm') {
      const c = await api(`/api/admin/tests/${t.id}/crm`);
      const pub = el('button.btn.green', { type: 'button', text: c.published_at ? 'Send marks to CRM again' : 'Publish results to Edmission CRM' });
      pub.addEventListener('click', handle(async () => {
        if (!(await confirmBox('Publish results', `Send the marks of all ${c.candidates - c.revoked} CRM candidates (absent ones as "absent") to the Edmission CRM?`, 'Publish'))) return;
        const x = await api(`/api/admin/tests/${t.id}/crm/publish`, { method: 'POST' });
        toast(`${x.queued} results queued for the CRM`, 'success'); route();
      }));
      body.append(el('div.card', [
        el('div.card-title', [el('h3', { text: 'Edmission CRM' }), pub]),
        el('p.small', { text: `${c.published_at ? `Published ${fmtDate(c.published_at)}` : 'Not published yet'} · webhook deliveries: ${c.outbox.sent} sent, ${c.outbox.pending} waiting, ${c.outbox.failed} failed` }),
        el('p.small.muted', { text: 'Publish after the test is closed or the exam window has ended. Each candidate is also reported to the CRM when they submit (without marks).' }),
      ]));
    }
    const rs = r.results;
    const avg = rs.length ? rs.reduce((a, x) => a + x.score, 0) / rs.length : 0;
    const secNames = t.sections.map((s) => s.name);
    body.append(
      el('div.stat-grid.mb', [
        stat(rs.length, 'Candidates submitted', ''), stat(rs.length ? rs[0].score : '—', `Top score / ${r.max_score}`, 'green'),
        stat(avg.toFixed(2), 'Average score', ''), stat(rs.filter((x) => x.submit_reason === 'violations' || x.submit_reason === 'away').length, 'Auto-submitted (violations / away)', 'red'),
      ]),
      el('div.card', [
        el('div.card-title', [el('h3', { text: 'Merit list' }), el('div.row', [
          el('button.btn.secondary.sm', { type: 'button', text: '⟳ Refresh', onclick: route }),
          el('a.btn.sm', { href: `/api/admin/tests/${t.id}/results.csv?format=xlsx`, text: '⬇ Merit list (Excel)' }),
        ])]),
        rs.length ? el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Rank', 'Candidate', 'Score', ...secNames, 'C / W / U', 'Time', 'Violations', 'Submitted', ''].map((h) => el('th', { text: h })))),
          el('tbody', rs.map((x) => el(`tr${x.rank === 1 ? '.rank-1' : ''}`, [
            el('td', { text: x.rank }),
            el('td', [el('b', { text: x.full_name }), el('div.small.muted', { text: appNo(x.email) ? `Application No ${appNo(x.email)}` : isNameOnly(x.email) ? 'name only (trial)' : `${x.email} · ${x.mobile}` })]),
            el('td', el('b', { text: x.score })),
            ...secNames.map((n) => el('td', { text: x.sections.find((s) => s.name === n)?.score ?? '—' })),
            el('td.small', { text: `${x.correct} / ${x.wrong} / ${x.unanswered}` }),
            el('td.small', { text: fmtDuration(x.time_taken_sec) }),
            el('td', { text: x.violations }),
            el('td.small', [el('div', { text: fmtDate(x.submitted_at) }), el('div.muted', { text: x.submit_reason })]),
            el('td', el('button.btn.secondary.sm', { type: 'button', text: 'Answer sheet', onclick: handle(() => answerSheet(x.attempt_id)) })),
          ]))),
        ])) : el('p.muted', { text: 'No submissions yet.' }),
      ]),
    );
  }

  // ----- AI proctoring -----
  const riskBadge = (r) => el('span.badge.' + (r === 'high' ? 'red' : r === 'medium' ? 'pending' : 'approved'), { text: r.toUpperCase() });
  const rupees = (n) => '₹' + Number(n || 0).toFixed(2);
  const num = (n) => Number(n || 0).toLocaleString('en-IN');

  // ----- AI usage & cost ledger (all exams) -----
  async function usage() {
    const r = await api('/api/admin/ai-usage');
    const tt = r.totals;
    clear(view).append(
      pageHead('AI Usage & Cost', 'Every Gemini proctoring check is recorded here with its tokens and cost, and kept even if an attempt is reset. Model ' + r.model + '. Each day is converted at that day\'s dollar rate, fetched automatically (today $1 = ₹' + r.usd_inr + ', ' + r.fx.source + ').',
        [el('button.btn.secondary.sm', { type: 'button', text: '⟳ Refresh', onclick: route })]),
      el('div.stat-grid.mb', [
        stat(rupees(tt.cost_inr), 'Total AI cost', 'green'), stat(num(tt.calls), 'AI checks', ''),
        stat(num(tt.tokens_in), 'Input tokens', ''), stat(num(tt.tokens_out), 'Output tokens', ''),
      ]),
      el('div.card', [
        el('h3', { text: 'By exam' }),
        r.per_test.length ? el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Exam', 'Students', 'AI checks', 'Input tokens', 'Output tokens', 'Tokens / check', 'Cost', 'Per student', ''].map((h) => el('th', { text: h })))),
          el('tbody', r.per_test.map((x) => el('tr', [
            el('td', [el('b', { text: x.name || ('Exam #' + x.test_id) }), el('div.small.muted', { text: (x.exam_code || '') + ' · ' + fmtDate(x.first_at) + ' – ' + fmtDate(x.last_at) })]),
            el('td', { text: x.students }), el('td', { text: num(x.calls) }), el('td', { text: num(x.tokens_in) }), el('td', { text: num(x.tokens_out) }),
            el('td', { text: x.per_call_tokens }), el('td', el('b', { text: rupees(x.cost_inr) })), el('td', { text: rupees(x.per_student_inr) }),
            el('td', el('div.row', [
              el('a.btn.secondary.sm', { href: '#/test/' + x.test_id + '/proctoring', text: 'Students' }),
              el('a.btn.secondary.sm', { href: '/api/admin/tests/' + x.test_id + '/ai-usage.csv?format=xlsx', text: '⬇ Excel' }),
            ])),
          ]))),
        ])) : el('p.muted', { text: 'No AI checks yet. Costs appear here as soon as an AI-proctored exam is written.' }),
      ]),
      el('div.card', [
        el('h3', { text: 'By day (IST)' }),
        r.per_day.length ? el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Day', 'Students', 'AI checks', 'Input tokens', 'Output tokens', '$1 =', 'Cost', 'Per student'].map((h) => el('th', { text: h })))),
          el('tbody', r.per_day.map((x) => el('tr', [el('td', { text: x.day }), el('td', { text: x.students }), el('td', { text: num(x.calls) }),
            el('td', { text: num(x.tokens_in) }), el('td', { text: num(x.tokens_out) }), el('td.small', { text: '₹' + x.usd_inr }), el('td', el('b', { text: rupees(x.cost_inr) })), el('td', { text: rupees(x.per_student_inr) })]))),
        ])) : el('p.muted', { text: '—' }),
      ]),
      genCard(r.generation),
    );
  }
  // Meter of Gemini work other than proctoring: question bank generation, difficulty labels, syllabus drafts.
  function genCard(g) {
    if (!g) return null;
    const t = g.totals;
    const genInr = g.rows.filter((x) => x.kind === 'question_generation').reduce((m, x) => m + x.cost_inr, 0);
    return el('div.card', [
      el('h3', { text: 'Question bank (AI generation)' }),
      el('p.small.muted', { text: `Model ${g.model}: $${g.price_in} per million input tokens, $${g.price_out} per million output tokens (thinking included). Each day at that day's dollar rate.` }),
      el('div.stat-grid.mb', [stat(rupees(t.cost_inr), 'Generation cost', 'green'), stat(num(t.questions), 'Questions added', ''),
        stat(t.questions ? rupees(genInr / t.questions) : '—', 'Per question', ''), stat(num(t.calls), 'Gemini calls', '')]),
      g.rows.length ? el('div.table-wrap', el('table.table', [
        el('thead', el('tr', ['Day', 'Work', 'Exam', 'Subject', 'Calls', 'Input tokens', 'Output tokens', 'Questions added', 'Cost', 'Per question'].map((h) => el('th', { text: h })))),
        el('tbody', g.rows.map((x) => el('tr', [el('td', { text: x.day }), el('td', { text: x.kind_label }), el('td', { text: x.exam_code || '—' }), el('td', { text: x.subject || '—' }),
          el('td', { text: num(x.calls) }), el('td', { text: num(x.tokens_in) }), el('td', { text: num(x.tokens_out) }), el('td', { text: x.questions ? num(x.questions) : '—' }),
          el('td', el('b', { text: rupees(x.cost_inr) })), el('td', { text: x.per_question_inr === null ? '—' : rupees(x.per_question_inr) })]))),
      ])) : el('p.muted', { text: 'Nothing generated since the meter was switched on.' }),
    ]);
  }

  // ----- date-wise reports (IST days) -----
  // ---------------- drill-down analysis ----------------
  // #/analysis/<query>: exam → phase → date → slot → state → district → centre, any level grouped by any other
  // parameter; every level shows the same parameters, the candidates in merit order and the question analysis.
  const pct = (n) => (n === null || n === undefined ? '—' : `${n}%`);
  const dash = (n) => (n === null || n === undefined || n === '' ? '—' : n);
  async function analysisPage(qs) {
    const q = new URLSearchParams(qs || '');
    const go = (p) => { location.hash = `#/analysis/${p.toString()}`; };
    const r = await api(`/api/admin/analysis?${q.toString()}`);
    const m = r.summary;
    const without = (dims) => { const p = new URLSearchParams(q); p.delete('by'); p.delete('limit'); dims.forEach((d) => p.delete(d)); return p; };
    const crumbs = [el('a', { href: `#/analysis/${without(r.crumbs.map((c) => c.dim)).toString()}`, text: 'All exams' })];
    r.crumbs.forEach((c, i) => {
      const p = without(r.crumbs.slice(i + 1).map((x) => x.dim));
      crumbs.push(el('span.muted', { text: ' › ' }), el('a', { href: `#/analysis/${p.toString()}`, title: c.label, text: c.name }));
    });
    const hidden = el('input', { type: 'checkbox', checked: q.get('hidden') === '1' });
    hidden.addEventListener('change', () => { const p = new URLSearchParams(q); if (hidden.checked) p.set('hidden', '1'); else p.delete('hidden'); go(p); });
    const bySel = el('select', {}, r.dims.filter((d) => d.groups > 1 || d.dim === r.by)
      .map((d) => el('option', { value: d.dim, text: `${d.label} (${d.groups})`, selected: d.dim === r.by })));
    bySel.addEventListener('change', () => { const p = new URLSearchParams(q); p.set('by', bySel.value); go(p); });
    const drill = (key) => { const p = new URLSearchParams(q); p.delete('by'); p.delete('limit'); p.set(r.by, key); go(p); };
    const xlsxHref = `/api/admin/analysis.xlsx?${without([]).toString()}`;
    const kv = (rows) => el('table.table.kv', el('tbody', rows.filter(Boolean).map(([k, v, cls]) => el('tr', [el('td', { text: k }), el(`td${cls ? `.${cls}` : ''}`, el('b', { text: String(v ?? '—') }))]))));
    const secNames = m.sections.map((s) => s.name);
    const childHead = [r.by_label || '', 'Candidates', 'Registered', 'Started', 'Submitted', 'Submitted %', 'Absent', 'Average %', 'Median %', 'Top %', 'Accuracy %',
      'Avg time', 'Auto-submitted', 'With violations', 'High-risk', 'AI cost', ...secNames.map((s) => `${s} avg`)];
    const childRow = (x, total) => el(`tr${total ? '.total-row' : ''}`, [
      el('td', total ? el('b', { text: 'Total' }) : el('a', { href: '#', text: x.name, onclick: (e) => { e.preventDefault(); drill(x.key); } })),
      el('td', el('b', { text: num(x.candidates) })), el('td', { text: num(x.registered) }), el('td', { text: num(x.started) }), el('td', el('b', { text: num(x.submitted) })),
      el('td', { text: pct(x.submitted_pct) }), el('td', { text: x.absent ? num(x.absent) : '—' }), el('td', el('b', { text: pct(x.avg_pct) })), el('td', { text: pct(x.median_pct) }),
      el('td', { text: pct(x.top_pct) }), el('td', { text: pct(x.accuracy_pct) }), el('td', { text: x.avg_time_min === null ? '—' : `${x.avg_time_min} min` }),
      el('td', { text: num(x.ended_violations) }), el('td', { text: num(x.with_violations) }), el('td', { text: x.high_risk ? num(x.high_risk) : '—' }), el('td', { text: rupees(x.ai_inr) }),
      ...secNames.map((s) => el('td', { text: dash((x.sections.find((y) => y.name === s) || {}).avg_score) })),
    ]);
    const candBox = el('div');
    const qBox = el('div');
    const showCands = (list, total) => {
      const cls = { Submitted: 'approved', Writing: 'live', Absent: 'red', 'Time over': 'pending', 'Registered, not started': 'pending' };
      clear(candBox).append(
        el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Rank', 'Name', 'Application No', 'Type', 'Phase', 'Date · Slot', 'State / District', 'Centre', 'Status', 'Score', '%', 'C / W / U', ...secNames, 'Time', 'Violations', 'AI risk'].map((h) => el('th', { text: h })))),
          el('tbody', list.map((c) => el(`tr${c.rank && c.rank <= 3 ? '.rank-1' : ''}`, [
            el('td', el('b', { text: c.rank ?? '—' })), el('td', c.attempt_id ? el('a', { href: `#/test/${c.test_id}/results`, text: c.full_name }) : el('span', { text: c.full_name })),
            el('td', { text: c.application_no || c.hall_ticket_no || '' }), el('td.small', { text: c.type }), el('td.small', { text: c.phase }),
            el('td.small', { text: [c.day, c.slot].filter(Boolean).join(' · ') }), el('td.small', { text: [c.state, c.district].filter(Boolean).join(' / ') }), el('td.small', { text: c.centre }),
            el('td', el(`span.badge.${cls[c.status] || ''}`, { text: c.status.toUpperCase() })),
            el('td', el('b', { text: dash(c.score) })), el('td', { text: pct(c.pct) }), el('td.small', { text: c.score === null ? '—' : `${c.correct} / ${c.wrong} / ${c.unanswered}` }),
            ...secNames.map((s) => el('td', { text: dash(c.sections[s]) })), el('td.small', { text: c.time_min === null ? '—' : `${c.time_min} min` }),
            el('td', { text: dash(c.violations) }), el('td', c.high_risk ? el('span.badge.red', { text: 'HIGH' }) : null),
          ]))),
        ])),
        list.length < total ? el('div.row.mt', [el('span.small.muted', { text: `Showing ${num(list.length)} of ${num(total)}.` }),
          el('button.btn.secondary.sm', { type: 'button', text: 'Show all', onclick: handle(async () => {
            const p = new URLSearchParams(q); p.set('limit', '5000');
            const full = await api(`/api/admin/analysis?${p.toString()}`);
            showCands(full.candidates, full.candidates_total);
          }) })]) : null,
      );
    };
    const loadQuestions = handle(async () => {
      clear(qBox).append(el('div.row', [el('span.spinner.dark'), el('span.muted', { text: 'Checking every answer sheet…' })]));
      const a = await api(`/api/admin/analysis/questions?${without([]).toString()}`);
      if (!a.questions.length) { clear(qBox).append(el('p.muted', { text: 'No submitted answer sheets in this selection yet.' })); return; }
      const flagged = a.questions.filter((x) => x.flags.length);
      const flagCount = {};
      flagged.forEach((x) => x.flags.forEach((f) => { flagCount[f] = (flagCount[f] || 0) + 1; }));
      const qFilter = el('select', {}, [el('option', { value: '', text: `All questions (${a.questions.length})` }), el('option', { value: 'flag', text: `Flagged only (${flagged.length})` }),
        ...Object.keys(flagCount).map((f) => el('option', { value: f, text: `${f} (${flagCount[f]})` }))]);
      const qTable = el('div');
      const drawQ = () => {
        const list = a.questions.filter((x) => !qFilter.value || (qFilter.value === 'flag' ? x.flags.length : x.flags.includes(qFilter.value)));
        clear(qTable).append(el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Q id', 'Section · Topic', 'Question', 'Key', 'Served', 'Correct %', 'Skipped %', 'A', 'B', 'C', 'D', 'Discrimination', 'Tagged → Found', 'Flags'].map((h) => el('th', { text: h })))),
          el('tbody', list.map((x) => el('tr', [
            el('td.small', { text: x.qid }), el('td.small', { text: `${x.section}${x.topic ? ` · ${x.topic}` : ''}` }), el('td.small', { text: x.text, style: 'max-width:340px' }),
            el('td', el('b', { text: x.key })), el('td', { text: num(x.served) }),
            el('td', el('b', { text: pct(x.correct_pct), style: `color:${x.correct_pct < 20 ? 'var(--kl-red)' : x.correct_pct > 90 ? 'var(--amber)' : 'var(--green)'}` })),
            el('td', { text: pct(x.skipped_pct) }),
            ...[0, 1, 2, 3].map((i) => el('td.small', { text: x.dist[i] ? `${x.dist[i].pct}%` : '', style: x.dist[i] && x.dist[i].opt === x.key ? 'font-weight:700;color:var(--green)' : '' })),
            el('td', { text: dash(x.discrimination) }), el('td.small', { text: `${x.tagged} → ${x.level}` }),
            el('td', x.flags.map((f) => el(`span.badge.${/key|Weak/.test(f) ? 'red' : 'pending'}`, { text: f, style: 'margin:1px' }))),
          ]))),
        ])));
      };
      qFilter.addEventListener('change', drawQ);
      const aggTable = (title, rows, first) => el('div', [el('h4.mt', { text: title }), el('div.table-wrap', el('table.table', [
        el('thead', el('tr', ['Section', first, 'Questions', 'Responses', 'Correct %', 'Accuracy %', 'Skipped %', 'Flagged'].map((h) => el('th', { text: h })))),
        el('tbody', rows.map((t) => el('tr', [el('td', { text: t.section }), el('td', el('b', { text: t.topic || t.tagged })), el('td', { text: t.questions }), el('td', { text: num(t.served) }),
          el('td', el('b', { text: pct(t.correct_pct) })), el('td', { text: pct(t.accuracy_pct) }), el('td', { text: pct(t.skipped_pct) }), el('td', { text: t.flagged || '—' })]))),
      ]))]);
      clear(qBox).append(
        el('p.small.muted', { text: `${num(a.submitted)} answer sheets, ${a.questions.length} questions. Correct % shows how hard a question was; Discrimination = correct % of the top 27% minus the bottom 27% (0.3 or more is good; below 0 means weaker candidates did better — check the question and its key). The correct option is shown in green.` }),
        el('div.row.mb', [qFilter]), qTable,
        aggTable('Topic-wise', a.topics, 'Topic'), aggTable('Tagged difficulty vs how candidates found it', a.difficulty, 'Tagged level'),
      );
      drawQ();
    });
    clear(view).append(
      pageHead('Analysis', 'From the whole examination down to each candidate — click any row to go one level deeper.', [
        el('label.row.small', [hidden, el('span', { text: 'Include hidden (trial / past) exams' })]),
        el('button.btn.secondary.sm', { type: 'button', text: '⟳ Refresh', onclick: route }),
        el('a.btn.sm', { href: xlsxHref, text: '⬇ Full analysis (Excel)' }),
      ]),
      el('div.card', [
        el('div.crumbs', crumbs),
        el('div.stat-grid.mt', [
          stat(num(m.candidates), 'Candidates', ''), stat(`${num(m.registered)} · ${pct(m.registered_pct)}`, 'Registered', ''),
          stat(num(m.started), 'Started', ''), stat(`${num(m.submitted)} · ${pct(m.submitted_pct)}`, 'Submitted', 'green'),
          stat(num(m.absent), 'Absent (date over)', 'red'), stat(pct(m.avg_pct), `Average (median ${pct(m.median_pct)})`, ''),
          stat(pct(m.top_pct), `Top (score ${dash(m.top_score)})`, 'green'), stat(pct(m.accuracy_pct), 'Accuracy (correct of attempted)', ''),
          stat(num(m.high_risk), 'High-risk (AI)', 'red'), stat(rupees(m.ai_inr), `AI cost (${rupees(m.ai_per_student_inr)} each)`, 'amber'),
        ]),
        m.writing ? el('div.alert.warn.mt', { text: `${m.writing} candidates are writing now — these figures will change.` }) : null,
        r.unused_spot ? el('p.small.muted', { text: `${num(r.unused_spot)} spot hall tickets not used yet are not counted.` }) : null,
      ]),
      el('div.analysis-grid', [
        el('div.card', [el('h3', { text: 'Participation' }), kv([
          ['Candidates', num(m.candidates)], ['Registered', `${num(m.registered)} (${pct(m.registered_pct)})`], ['Not registered yet', num(m.not_registered)],
          ['Started', `${num(m.started)} (${pct(m.started_pct)})`], ['Writing now', num(m.writing)], ['Submitted', `${num(m.submitted)} (${pct(m.submitted_pct)})`],
          ['Absent (exam date over)', `${num(m.absent)} (${pct(m.absent_pct)})`, m.absent ? 'red' : ''],
          ['Uploaded list', num(m.types.list)], ['Spot', num(m.types.spot)], ['Edmission (CRM)', num(m.types.crm)], ['Self-registered', num(m.types.self)],
        ])]),
        el('div.card', [el('h3', { text: 'Scores' }), kv([
          ['Average score', dash(m.avg_score)], ['Top score', dash(m.top_score)], ['Average %', pct(m.avg_pct)], ['Median %', pct(m.median_pct)],
          ['Top % / Lowest %', `${pct(m.top_pct)} / ${pct(m.min_pct)}`], ['Spread (std. deviation)', m.sd_pct === null ? '—' : `${m.sd_pct} points`],
          ['Zero or negative', num(m.zero_or_less)],
          ...m.bands.map((b) => [`Scored ${b.label}`, `${num(b.n)}${m.submitted ? ` (${Math.round((b.n / m.submitted) * 1000) / 10}%)` : ''}`]),
        ])]),
        el('div.card', [el('h3', { text: 'Answers & time' }), kv([
          ['Average correct', dash(m.avg_correct)], ['Average wrong', dash(m.avg_wrong)], ['Average unanswered', dash(m.avg_unanswered)],
          ['Accuracy (correct of attempted)', pct(m.accuracy_pct)], ['Attempted (of all questions)', pct(m.attempt_pct)],
          ['Average time', m.avg_time_min === null ? '—' : `${m.avg_time_min} min`], ['Median time', m.median_time_min === null ? '—' : `${m.median_time_min} min`],
          ['Submitted by candidate', num(m.ended_by_candidate)], ['Time over (auto)', num(m.ended_time_over)],
          ['Too many violations (auto)', num(m.ended_violations), m.ended_violations ? 'red' : ''], ['Ended by admin / exam closed', num(m.ended_by_admin)],
        ])]),
        el('div.card', [el('h3', { text: 'Integrity, login & AI' }), kv([
          ['With violations', num(m.with_violations)], ['Average violations', dash(m.avg_violations)], ['AI flags raised', num(m.ai_flags)],
          ['High-risk (AI)', `${num(m.high_risk)} (${pct(m.high_risk_pct)})`, m.high_risk ? 'red' : ''],
          ['Camera on / none / lost', `${num(m.camera.on)} / ${num(m.camera.none)} / ${num(m.camera.lost)}`], ['Retakes allowed', num(m.retakes)],
          Object.keys(m.face).length ? ['Face match', Object.entries(m.face).map(([k, v]) => `${k} ${v}`).join(' · ')] : null,
          ['Login codes sent / failed', `${num(m.otp_sent)} / ${num(m.otp_failed)}`],
          ['AI checks', `${num(m.ai_checks)} on ${num(m.ai_students)} candidates`], ['AI cost', `${rupees(m.ai_inr)} (${rupees(m.ai_per_student_inr)} each)`],
        ])]),
      ]),
      m.sections.length ? el('div.card', [el('h3', { text: 'Section-wise' }), el('div.table-wrap', el('table.table', [
        el('thead', el('tr', ['Section', 'Candidates', 'Average', 'Top', 'Lowest', 'Avg correct', 'Avg wrong', 'Avg unanswered', 'Accuracy %', 'Attempted %', 'Zero or negative'].map((h) => el('th', { text: h })))),
        el('tbody', m.sections.map((s) => el('tr', [el('td', el('b', { text: s.name })), el('td', { text: num(s.students) }), el('td', el('b', { text: dash(s.avg_score) })),
          el('td', { text: dash(s.top_score) }), el('td', { text: dash(s.min_score) }), el('td', { text: dash(s.avg_correct) }), el('td', { text: dash(s.avg_wrong) }),
          el('td', { text: dash(s.avg_unanswered) }), el('td', { text: pct(s.accuracy_pct) }), el('td', { text: pct(s.attempt_pct) }), el('td', { text: num(s.zero_or_less) })]))),
      ]))]) : null,
      r.by ? el('div.card', [
        el('div.card-title', [el('h3', { text: `${r.by_label}-wise` }), el('div.row', [el('span.small.muted', { text: 'View by' }), bySel])]),
        el('div.table-wrap', el('table.table', [
          el('thead', el('tr', childHead.map((h) => el('th', { text: h })))),
          el('tbody', [...r.children.map((x) => childRow(x)), r.children.length > 1 ? childRow(m, true) : null]),
        ])),
      ]) : el('div.card', [el('p.muted', { text: 'This is the deepest level — the candidates are listed below.' }), r.dims.some((d) => d.groups > 1) ? el('div.row', [el('span.small.muted', { text: 'View by' }), bySel]) : null]),
      el('div.card', [
        el('div.card-title', [el('h3', { text: `Candidates in merit order (${num(r.candidates_total)})` }), el('a.btn.secondary.sm', { href: xlsxHref, text: '⬇ Excel' })]),
        candBox,
      ]),
      el('div.card', [
        el('div.card-title', [el('h3', { text: 'Question analysis' }), el('button.btn.secondary.sm', { type: 'button', text: 'Analyse the questions', onclick: loadQuestions })]),
        qBox,
      ]),
    );
    showCands(r.candidates, r.candidates_total);
    if (r.crumbs.some((c) => c.dim === 'test')) loadQuestions();
  }

  async function reports(day) {
    const d = await api('/api/admin/reports/daily');
    const todayIst = new Date(Date.now() + 330 * 60e3).toISOString().slice(0, 10);
    const sel = /^\d{4}-\d\d-\d\d$/.test(day || '') ? day : (d.days[0] ? d.days[0].day : todayIst);
    const go = (x) => { location.hash = `#/reports/${x}`; };
    const picker = el('input', { type: 'date', value: sel, max: todayIst });
    picker.addEventListener('change', () => picker.value && go(picker.value));
    const fxLine = `Dollar rate is fetched automatically every day (today $1 = ₹${d.fx.usd_inr}, ${d.fx.source}${d.fx.current ? '' : ', last known'}); each day's AI cost uses that day's rate.`;
    const sumHead = ['Date', 'Exams', 'Registered', 'Spot', 'Edmission pushed', 'Started', 'Submitted', 'Auto-submitted', 'AI students', 'AI cost', 'Per student', '$1 =', 'Login codes'];
    clear(view).append(
      pageHead('Date-wise Reports', `Day-by-day registrations, exams written, results and AI cost (all times IST). ${fxLine}`, [
        el('button.btn.secondary.sm', { type: 'button', text: '⟳ Refresh', onclick: route }),
        el('a.btn.sm', { href: '/api/admin/reports/daily.csv?format=xlsx', text: '⬇ Summary (Excel)' }),
      ]),
      el('div.card', [
        el('h3', { text: 'Day by day' }),
        d.days.length ? el('div.table-wrap', el('table.table', [
          el('thead', el('tr', sumHead.map((h) => el('th', { text: h })))),
          el('tbody', d.days.map((x) => el(`tr${x.day === sel ? '.rank-1' : ''}`, [
            el('td', el('a', { href: `#/reports/${x.day}`, text: x.day })), el('td', { text: x.exams }),
            el('td', { text: num(x.registered) }), el('td', { text: num(x.spot) }), el('td', { text: num(x.pushed) }),
            el('td', { text: num(x.started) }), el('td', el('b', { text: num(x.submitted) })), el('td', { text: num(x.auto_submitted) }),
            el('td', { text: num(x.ai_students) }), el('td', el('b', { text: rupees(x.ai_inr) })), el('td', { text: rupees(x.ai_per_student_inr) }),
            el('td.small', { text: x.usd_inr }), el('td.small', { text: x.otp_sent || x.otp_failed ? `${x.otp_sent} sent${x.otp_failed ? ` · ${x.otp_failed} failed` : ''}` : '—' }),
          ]))),
        ])) : el('p.muted', { text: 'Nothing recorded yet.' }),
      ]),
      el('div', { id: 'dayBox' }, [el('div.row', [el('span.spinner.dark'), el('span.muted', { text: 'Loading the day…' })])]),
    );
    const r = await api(`/api/admin/reports/day?date=${sel}`);
    const t = r.totals;
    const otpQ = el('input', { type: 'text', placeholder: 'Application no, email or mobile', maxlength: 80 });
    const otpBox = el('div');
    const showOtp = handle(async (q) => {
      const o = await api(`/api/admin/reports/otp?${q ? `q=${encodeURIComponent(q)}` : `date=${sel}`}`);
      const label = { sent: 'Sent', failed: 'FAILED', too_soon: 'Asked again within 1 min (refused)' };
      clear(otpBox).append(o.rows.length ? el('div.table-wrap', el('table.table', [
        el('thead', el('tr', ['Time (IST)', 'Exam', 'Candidate', 'Application No', 'Sent to', 'Result', 'Exam status'].map((h) => el('th', { text: h })))),
        el('tbody', o.rows.map((x) => el('tr', [
          el('td.small', { text: x.at_ist }), el('td.small', { text: x.code || '' }), el('td', { text: x.full_name || '' }), el('td', { text: x.application_no || '' }),
          el('td.small', { text: x.channel === 'sms' ? x.mobile : x.channel === 'email+sms' ? `${x.email} / ${x.mobile}` : x.email }),
          el('td', [el(`span.badge.${x.outcome === 'sent' ? 'approved' : x.outcome === 'failed' ? 'red' : 'pending'}`, { text: label[x.outcome] || x.outcome }),
            x.error ? el('div.small.muted', { text: x.error }) : null]),
          el('td.small', { text: x.attempt ? x.attempt.replace('_', ' ') : 'not started' }),
        ]))),
      ])) : el('p.muted', { text: q ? 'No login codes asked by this candidate.' : 'No login codes asked on this day.' }));
    });
    otpQ.addEventListener('keydown', (e) => { if (e.key === 'Enter') showOtp(otpQ.value.trim()); });
    const box = $('#dayBox');
    if (!box) return;
    clear(box).append(
      el('div.card', [
        el('div.card-title', [el('h3', { text: `Day: ${sel}` }), el('div.row', [
          picker,
          el('a.btn.sm', { href: `/api/admin/reports/day.csv?date=${sel}&format=xlsx`, text: '⬇ All results of this day (Excel)' }),
        ])]),
        el('div.stat-grid.mb', [
          stat(num(t.registered), 'Registered', ''), stat(num(t.spot), 'Spot registrations', 'amber'), stat(num(t.pushed), 'Edmission pushed', ''),
          stat(num(t.started), 'Started', ''), stat(num(t.submitted), 'Submitted', 'green'), stat(num(t.auto_submitted), 'Auto-submitted', 'red'),
          stat(rupees(t.ai_inr), `AI cost ($1 = ₹${r.usd_inr})`, 'green'), stat(rupees(t.ai_per_student_inr), `Per AI student (${num(t.ai_students)})`, ''),
        ]),
        r.exams.length ? el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Exam', 'Registered', 'Spot', 'Edmission pushed', 'Started', 'Submitted', 'Auto-submitted', 'Average / Top', 'AI students', 'AI cost', 'Per student', ''].map((h) => el('th', { text: h })))),
          el('tbody', r.exams.map((x) => el('tr', [
            el('td', [el('a', { href: `#/test/${x.test_id}`, text: x.name }), el('div.small.muted', { text: `${x.exam_code || ''}${x.edmission ? ' · Edmission online' : ''}` })]),
            el('td', { text: num(x.registered) }), el('td', { text: num(x.spot) }), el('td', { text: num(x.pushed) }), el('td', { text: num(x.started) }),
            el('td', el('b', { text: num(x.submitted) })), el('td', { text: num(x.auto_submitted) }),
            el('td.small', { text: x.submitted ? `${x.avg_score} / ${x.top_score}${x.max_score ? ` (of ${x.max_score})` : ''}` : '—' }),
            el('td', { text: num(x.ai_students) }), el('td', el('b', { text: rupees(x.ai_inr) })), el('td', { text: rupees(x.ai_per_student_inr) }),
            el('td', x.submitted ? el('a.btn.secondary.sm', { href: `/api/admin/reports/day.csv?date=${sel}&test_id=${x.test_id}&format=xlsx`, text: '⬇ Excel' }) : null),
          ]))),
        ])) : el('p.muted', { text: 'Nothing happened on this day.' }),
        el('p.small.muted', { text: `Registered = candidates who registered themselves that day (list, walk-in and spot); Edmission pushed = candidates sent by the CRM that day. Started and Submitted count exams begun and finished that day. Dollar rate for this day: ₹${r.usd_inr} (${r.fx_source}).` }),
      ]),
      el('div.card', [
        el('div.card-title', [el('h3', { text: 'Login codes (Edmission online exams)' }), el('div.row', [otpQ,
          el('button.btn.secondary.sm', { type: 'button', text: 'Find candidate', onclick: () => showOtp(otpQ.value.trim()) }),
          el('button.btn.secondary.sm', { type: 'button', text: `All on ${sel}`, onclick: () => { otpQ.value = ''; showOtp(''); } })])]),
        el('p.small.muted', { text: `${t.otp_sent} codes sent, ${t.otp_failed} failed, ${t.otp_too_soon} refused because the candidate asked again within a minute. Codes go by email; check the candidate's Spam / Junk folder if one is not received.` }),
        otpBox,
      ]),
    );
    showOtp('');
  }

  async function tabProctoring(t, body) {
    const r = await api('/api/admin/tests/' + t.id + '/proctoring');
    if (r.proctor_mode === 'offline') {
      body.append(el('div.alert.warn', { text: 'This exam is in Offline (exam hall) mode. Choose an "Online from home" Exam mode in Setup to proctor candidates by camera.' }));
      if (!r.rows.length) return;
    }
    if (r.proctor_mode === 'ai' && r.ai.failing) {
      body.append(el('div.alert.error', { text: 'AI checks are failing right now, so only the browser findings are being recorded. Gemini says: ' + r.ai.error + ' (Check the Gemini API key and billing in Google AI Studio.)' }));
    }
    const filter = el('select', [['', 'All candidates'], ['high', 'High risk'], ['medium', 'Medium risk'], ['flagged', 'Any finding'], ['nocam', 'Wrote without camera']].map(([v, l]) => el('option', { value: v, text: l })));
    const tbody = el('tbody');
    const render = () => {
      const f = filter.value;
      clear(tbody).append(...r.rows.filter((x) => !f || (f === 'flagged' ? x.flags > 0 : f === 'nocam' ? !!x.camera : x.risk === f)).map((x) => el('tr', [
        el('td', [el('b', { text: x.full_name }), el('div.small.muted', { text: x.contact })]),
        el('td', [badge(x.status), x.camera ? el('span.badge.pending', { text: x.camera === 'none' ? 'NO CAMERA' : 'CAMERA LOST', style: 'margin-left:4px' }) : '']),
        el('td', riskBadge(x.risk)),
        el('td', { text: x.flags }),
        el('td', { text: x.high }),
        el('td', { text: x.ai_calls }),
        el('td.small', { text: num(x.tokens_in) + ' / ' + num(x.tokens_out) }),
        el('td', { text: rupees(x.cost_inr) }),
        el('td', el('button.btn.secondary.sm', { type: 'button', text: 'Report', onclick: handle(() => proctorReport(x.attempt_id)) })),
      ])));
    };
    filter.addEventListener('change', render);
    render();
    const tt = r.totals;
    body.append(
      el('div.stat-grid.mb', [
        stat(tt.candidates, 'Candidates proctored', ''), stat(tt.high, 'High risk', 'red'), stat(tt.medium, 'Medium risk', ''),
        stat(rupees(tt.cost_inr), 'AI cost (' + tt.ai_calls + ' checks)', ''), stat(rupees(tt.per_candidate_inr), 'AI cost per candidate', 'green'),
        stat(num(tt.tokens_in + tt.tokens_out), 'Tokens (' + num(tt.tokens_in) + ' in / ' + num(tt.tokens_out) + ' out)', ''),
      ]),
      el('div.card', [
        el('div.card-title', [el('h3', { text: 'Proctoring report' }), el('div.row', [
          filter,
          el('button.btn.secondary.sm', { type: 'button', text: '⟳ Refresh', onclick: route }),
          el('a.btn.sm', { href: '/api/admin/tests/' + t.id + '/proctoring.csv?format=xlsx', text: '⬇ Excel' }),
          el('a.btn.secondary.sm', { href: '/api/admin/tests/' + t.id + '/ai-usage.csv?format=xlsx', text: '⬇ Tokens & cost (Excel)' }),
        ])]),
        el('p.small.muted', { text: (r.proctor_mode === 'browser' ? 'Browser proctoring (no AI cost): findings come from the candidate\'s browser, each with a photo or a 10-second recording; a routine photo is kept every 5 minutes.' : 'Model ' + r.model + ': one check every 60 s, plus one at once for every browser finding.') + ' High risk = another person, a phone or another screen confirmed by the AI, or 3+ serious browser findings. Findings are evidence for review; the proctor never submits an exam. Cost at $1 = ₹' + r.usd_inr + '.' }),
        r.rows.length ? el('div.table-wrap', el('table.table', [
          el('thead', el('tr', ['Candidate', 'Status', 'Risk', 'Findings', 'Serious', 'AI checks', 'Tokens in / out', 'AI cost', ''].map((h) => el('th', { text: h })))),
          tbody,
        ])) : el('p.muted', { text: 'No candidates yet.' }),
      ]),
    );
  }

  // ----- Live Watch: invigilators watch the candidates writing now (newest camera photo, about once a minute) -----
  const WATCH_KEY = 'kl_watch';
  async function liveWatch() {
    const exams = await api('/api/admin/watch/exams');
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(WATCH_KEY) || '{}') || {}; } catch { saved = {}; }
    const head = pageHead('Live Watch', 'Candidates writing now, with their newest camera photo (refreshed every minute). Click a candidate for the full proctoring report with every finding.');
    if (!exams.length) {
      clear(view).append(head, el('div.card', el('p.muted', { text: 'No online proctored exam is open right now.' })));
      watchTimer = setInterval(route, 60000);
      return;
    }
    const pick = el('select', exams.map((t) => el('option', { value: t.id, text: `${t.name} — ${t.writing} writing`, selected: String(t.id) === String(saved.test) })));
    watchReload = () => load();
    const q = el('input', { type: 'search', placeholder: 'Search name / application / hall ticket', value: saved.q || '' });
    const risk = el('select', [['', 'Writing now'], ['flagged', 'With findings'], ['high', 'High risk'], ['medium', 'Medium risk'], ['nocam', 'No camera / camera lost'], ['spot', 'Spot candidates'], ['finished', 'Finished in the last hour']]
      .map(([v, l]) => el('option', { value: v, text: l, selected: v === (saved.risk || '') })));
    const groups = el('select', [1, 2, 3, 4, 5, 6, 8, 10].map((n) => el('option', { value: n, text: n === 1 ? 'Everyone' : `Split into ${n} groups`, selected: n === Number(saved.groups || 1) })));
    const group = el('select');
    const info = el('span.small.muted');
    const grid = el('div.watch-grid');
    const pager = el('div.row.mt');
    let data = null, page = 0;
    const PAGE = 48;
    const save = () => { try { localStorage.setItem(WATCH_KEY, JSON.stringify({ test: pick.value, q: q.value, risk: risk.value, groups: groups.value, group: group.value })); } catch { /* private window */ } };
    const fillGroups = () => {
      const n = Number(groups.value);
      clear(group).append(...Array.from({ length: n }, (_, i) => el('option', { value: i, text: n === 1 ? 'All' : `Group ${i + 1} of ${n}`, selected: i === Number(saved.group || 0) })));
      group.style.display = n === 1 ? 'none' : '';
    };
    const ago = (iso) => {
      if (!iso) return 'no new photo yet';
      const s = Math.max(0, Math.round((Date.parse(data.now) - Date.parse(iso)) / 1000));
      return s < 90 ? `photo ${s}s ago` : `photo ${Math.round(s / 60)} min ago`;
    };
    const left = (iso) => `${Math.max(0, Math.round((Date.parse(iso) - Date.parse(data.now)) / 60000))} min left`;
    const render = () => {
      if (!data) return;
      // Groups split the candidates by attempt number, so each invigilator keeps the same candidates all session.
      const n = Number(groups.value), g = Number(group.value) || 0;
      const byId = [...data.rows].sort((a, b) => a.attempt_id - b.attempt_id);
      const mine = new Set(byId.filter((_, i) => n === 1 || Math.floor(i * n / byId.length) === g).map((x) => x.attempt_id));
      const term = q.value.trim().toLowerCase();
      const f = risk.value;
      const rows = data.rows.filter((x) => mine.has(x.attempt_id)
        && (!term || [x.full_name, x.application_no, x.hall_ticket_no, x.contact].some((v) => String(v || '').toLowerCase().includes(term)))
        && (f === 'finished' ? x.status === 'submitted' : x.status !== 'submitted')
        && (!f || f === 'finished' || (f === 'flagged' ? x.flags > 0 : f === 'nocam' ? !!x.camera : f === 'spot' ? x.spot : x.risk === f)));
      const pages = Math.max(1, Math.ceil(rows.length / PAGE));
      if (page >= pages) page = pages - 1;
      const writing = data.rows.filter((x) => x.status !== 'submitted').length;
      info.textContent = `${writing} writing now · showing ${rows.length} · updated ${new Date(data.now).toLocaleTimeString('en-IN')}`;
      const stamp = Date.parse(data.now);
      clear(grid).append(...rows.slice(page * PAGE, (page + 1) * PAGE).map((x) => el('button.watch-tile' + (x.risk === 'high' ? '.risk-high' : x.risk === 'medium' ? '.risk-med' : ''), { type: 'button', title: 'Open the proctoring report', onclick: handle(() => proctorReport(x.attempt_id)) }, [
        x.camera === 'none' ? el('div.watch-nocam', { text: 'Writing without a camera' })
          : el('img', { src: `/api/admin/attempts/${x.attempt_id}/live.jpg?t=${stamp}`, alt: x.full_name, loading: 'lazy', onerror: (e) => { e.target.replaceWith(el('div.watch-nocam', { text: 'No photo yet' })); } }),
        el('div.watch-name', { text: x.full_name }),
        el('div.small.muted', { text: [x.application_no, x.hall_ticket_no].filter(Boolean).join(' · ') || x.contact }),
        el('div.watch-meta', [riskBadge(x.risk), x.spot ? el('span.badge.blue', { text: 'SPOT' }) : null, x.camera === 'lost' ? el('span.badge.pending', { text: 'CAMERA LOST' }) : null,
          x.status === 'submitted' ? el('span.badge.submitted', { text: 'FINISHED' }) : null,
          el('span.small', { text: `${x.flags} finding${x.flags === 1 ? '' : 's'}` })]),
        el('div.small.muted', { text: x.status === 'submitted' ? `finished ${new Date(x.submitted_at).toLocaleTimeString('en-IN')} (${x.submit_reason})` : `${ago(x.frame_at)} · ${left(x.deadline_at)}` }),
      ])));
      if (!rows.length) grid.append(el('p.muted', { text: f === 'finished' ? 'Nobody finished in the last hour.' : writing ? 'No candidate matches.' : 'Nobody is writing this exam right now.' }));
      clear(pager).append(...(pages > 1 ? [
        el('button.btn.secondary.sm', { type: 'button', text: '← Previous', disabled: page === 0, onclick: () => { page--; render(); } }),
        el('span.small', { text: `Page ${page + 1} of ${pages}` }),
        el('button.btn.secondary.sm', { type: 'button', text: 'Next →', disabled: page >= pages - 1, onclick: () => { page++; render(); } }),
      ] : []));
    };
    const load = handle(async () => {
      data = await api(`/api/admin/tests/${pick.value}/watch`);
      render();
    });
    fillGroups();
    pick.addEventListener('change', () => { page = 0; save(); data = null; clear(grid); load(); });
    q.addEventListener('input', () => { page = 0; save(); render(); });
    risk.addEventListener('change', () => { page = 0; save(); render(); });
    groups.addEventListener('change', () => { saved.group = 0; fillGroups(); page = 0; save(); render(); });
    group.addEventListener('change', () => { page = 0; save(); render(); });
    clear(view).append(head, el('div.card', [
      el('div.row', { style: 'flex-wrap:wrap;gap:8px' }, [pick, groups, group, risk, q, el('button.btn.secondary.sm', { type: 'button', text: '⟳ Refresh', onclick: load }), info]),
      el('p.small.muted', { text: 'Red border = high risk, amber = medium. Findings are evidence for review: the system never stops a candidate\'s exam on its own. If you see a problem, note the candidate\'s name and application number and report it to the exam coordinator.' }),
      grid, pager,
    ]));
    await load();
    watchTimer = setInterval(load, 60000);
  }

  async function proctorReport(attemptId) {
    const d = await api('/api/admin/attempts/' + attemptId + '/proctor');
    const s = d.summary;
    const sev = ['Info', 'Low', 'Medium', 'High'];
    const fileUrl = (e) => '/api/admin/proctor/file/' + e.id;
    const evidence = (e) => (e.file === 'image'
      ? el('a', { href: fileUrl(e), target: '_blank', rel: 'noopener' }, el('img.proc-shot', { src: fileUrl(e), alt: e.label, loading: 'lazy' }))
      : e.file === 'audio' ? el('audio', { controls: true, preload: 'none', src: fileUrl(e) }) : null);
    const ref = d.events.find((e) => e.kind === 'reference');
    const routine = d.events.filter((e) => e.kind === 'snapshot');
    const events = d.events.filter((e) => e.kind !== 'reference' && e.kind !== 'snapshot');
    const a = d.attempt;
    modal({
      title: 'Proctoring report — ' + d.student.full_name,
      wide: true,
      body: [
        el('div.proc-report', [
          el('div.row.mb', [
            riskBadge(s.risk), el('span.badge', { text: s.flags + ' findings' }), el('span.badge.red', { text: s.high + ' serious' }),
            el('span.badge.pending', { text: a.violations + ' tab/screen violations' }),
            a.away_total_sec ? el('span.badge.pending', { text: `away ${a.away_total_sec}s in all (longest ${a.away_max_sec}s)` }) : null,
            el('span.badge.blue', { text: s.ai_calls + ' AI checks · ' + rupees(s.cost_inr) }),
          ]),
          el('p.small.muted', { text: d.test.exam_code + ' · ' + d.test.name + ' · ' + d.student.contact + ' · started ' + fmtDate(a.started_at)
            + (a.submitted_at ? ' · submitted ' + fmtDate(a.submitted_at) + ' (' + a.submit_reason + ')' : ' · in progress') }),
          ref ? el('div.mb', [el('div.small.muted', { text: 'Reference photo (start of exam)' }), evidence(ref)]) : null,
          routine.length ? el('details.mb', [el('summary', { text: 'Routine photos every 5 minutes (' + routine.length + ')' }),
            el('div.proc-gallery', routine.map((e) => el('figure', [evidence(e), el('figcaption.small.muted', { text: new Date(e.at).toLocaleTimeString() })])))]) : null,
          events.length ? el('div.proc-timeline', events.map((e) => el('div.proc-ev.sev' + e.severity, [
            el('div.small', [el('b', { text: new Date(e.at).toLocaleTimeString() }), el('div.muted', { text: e.source === 'ai' ? 'Gemini' : 'Browser' })]),
            el('div', [
              el('div', [el('b', { text: e.label }), ' ', el('span.badge' + (e.severity === 3 ? '.red' : e.severity === 2 ? '.pending' : ''), { text: sev[e.severity] })]),
              e.detail ? el('div.small.muted', { text: e.detail }) : null,
            ]),
            el('div', evidence(e)),
          ]))) : el('p.muted', { text: 'No findings: the candidate stayed in view and alone throughout.' }),
          a.violation_log.length ? el('details.mt', [el('summary', { text: 'Tab / full-screen violations' }),
            el('ul.small', a.violation_log.map((v) => el('li', { text: fmtDate(v.at) + ' — ' + v.type })))]) : null,
        ]),
      ],
      actions: [
        a.status === 'in_progress' ? { label: 'End exam now', class: 'danger', onClick: (close) => attemptAction(attemptId, 'submit', d.student.full_name, close) } : null,
        { label: 'Retake (start again)', class: 'secondary', onClick: (close) => attemptAction(attemptId, 'reset', d.student.full_name, close) },
        { label: 'Print / Save as PDF', class: 'secondary', onClick: () => window.print() }, { label: 'Close' },
      ].filter(Boolean),
    });
  }

  // Invigilator / admin actions on one candidate's exam. Both are recorded with who did it.
  async function attemptAction(attemptId, what, name, closeReport) {
    const msg = what === 'submit'
      ? `End ${name}'s exam now? The answers saved so far are submitted and marked. This cannot be undone.`
      : `Let ${name} take the exam again from the start?\n\nEverything from this attempt (answers, time used, findings) is erased. The candidate logs in again and gets a new paper with the full time. Use this only when the candidate's computer or connection failed.`;
    if (!(await confirmBox(what === 'submit' ? 'End exam' : 'Retake', msg, what === 'submit' ? 'End exam' : 'Yes, allow retake', 'danger'))) return;
    await handle(async () => {
      await api(`/api/admin/attempts/${attemptId}/${what}`, { method: 'POST', body: {} });
      toast(what === 'submit' ? `${name}'s exam was ended.` : `${name} can now log in again and start afresh.`, 'success');
      closeReport();
      if (watchReload && location.hash.startsWith('#/watch')) watchReload(); else route();
    })();
  }

  async function answerSheet(attemptId) {
    const d = await api(`/api/admin/attempts/${attemptId}`);
    const a = d.attempt;
    modal({
      title: `Answer sheet — ${d.student.full_name}`,
      wide: true,
      body: [
        el('div.row.mb', [
          el('span.badge.blue', { text: `Score ${a.score}` }), el('span.badge.approved', { text: `${a.correct} correct` }),
          el('span.badge.red', { text: `${a.wrong} wrong` }), el('span.badge', { text: `${a.unanswered} unanswered` }),
          el('span.badge.pending', { text: `${a.violations} violations` }),
        ]),
        el('p.small.muted', { text: appNo(d.student.email) ? `Application No ${appNo(d.student.email)}` : isNameOnly(d.student.email) ? 'Name-only (trial) registration' : `${d.student.email} · ${d.student.mobile} · Parent ${d.student.parent_mobile} · ${d.student.address}` }),
        a.violation_log.length ? el('details.mb', [el('summary', { text: 'Violation log' }), el('ul.small', a.violation_log.map((v) => el('li', { text: `${fmtDate(v.at)} — ${v.type}` })))]) : null,
        ...d.sections.map((s) => el('div', [
          el('h3.mt', { text: s.name }),
          ...s.questions.map((q, i) => questionCard(q, i + 1, { chosen: q.answer })),
        ])),
      ],
    });
  }

  // ---------------- global bank ----------------
  async function bank() {
    const [subjects, tpls] = await Promise.all([api('/api/admin/questions/subjects'), api('/api/admin/templates')]);
    const listBox = el('div');
    const show = (f) => { clear(listBox).appendChild(questionList(f)); };
    const importBtn = el('button.btn.secondary', { type: 'button', text: '⬆ Import JSON', onclick: () => importDialog(tpls) });
    clear(view).append(
      pageHead('Question Bank', 'All questions across exams and sections', [importBtn, el('button.btn', { type: 'button', text: '+ Add question', onclick: () => editQuestion({ exam_code: '', subject: '', options: ['', '', '', ''], correct_index: 0, difficulty: 'medium', status: 'approved' }, route) })]),
      el('div.card', subjects.length ? el('div.table-wrap', el('table.table', [
        el('thead', el('tr', ['Exam', 'Section', 'Approved', 'Pending', 'Rejected', 'Total', ''].map((h) => el('th', { text: h })))),
        el('tbody', subjects.map((s) => el('tr', [
          el('td', el('b', { text: s.exam_code || '—' })), el('td', { text: s.subject }),
          el('td', el('span.badge.approved', { text: s.approved })), el('td', el('span.badge.pending', { text: s.pending })),
          el('td', { text: s.rejected }), el('td', { text: s.total }),
          el('td', el('button.btn.secondary.sm', { type: 'button', text: 'View', onclick: () => { show({ exam_code: s.exam_code, subject: s.subject }); listBox.scrollIntoView({ behavior: 'smooth' }); } })),
        ]))),
      ])) : el('p.muted', { text: 'The bank is empty. Open a test → Question Bank to generate questions with Gemini.' })),
      el('div.mt'), listBox,
    );
    show({});
  }

  function importDialog() {
    const ta = el('textarea', { rows: 12, placeholder: '[{"exam_code":"KLEEE","subject":"Physics","text":"…","options":["a","b","c","d"],"correct_index":0,"explanation":"…","topic":"…","difficulty":"medium"}]' });
    modal({
      title: 'Import questions (JSON)', wide: true,
      body: [el('p.small.muted', { text: 'Paste a JSON array. Each item needs exam_code, subject, text, 4 options and correct_index (0-3). Imported questions are approved unless "status" says otherwise.' }), ta],
      actions: [{ label: 'Cancel', class: 'secondary' }, { label: 'Import', onClick: handle(async (close) => {
        let items;
        try { items = JSON.parse(ta.value); } catch { toast('Invalid JSON', 'error'); return; }
        const r = await api('/api/admin/questions/import', { method: 'POST', body: { items } });
        toast(`${r.imported} questions imported`, 'success'); close(); route();
      }) }],
    });
  }

  // ---------------- settings ----------------
  async function settings() {
    const s = await api('/api/admin/settings');
    const key = el('input', { type: 'password', placeholder: s.gemini_configured ? `Current key ${s.gemini_key_hint} (${s.gemini_key_source})` : 'Paste your Gemini API key', autocomplete: 'off' });
    const model = el('input', { type: 'text', value: s.gemini_model, maxlength: 80 });
    const rate = el('input', { type: 'number', value: s.usd_inr, min: 1, max: 1000, step: '0.01' });
    const save = el('button.btn', { type: 'button', text: 'Save' });
    const test = el('button.btn.purple', { type: 'button', text: 'Test connection' });
    save.addEventListener('click', handle(() => withBusy(save, async () => {
      const body = { gemini_model: model.value, usd_inr: Number(rate.value) };
      if (key.value) body.gemini_key = key.value;
      await api('/api/admin/settings', { method: 'PUT', body });
      toast('Settings saved', 'success'); route();
    })));
    test.addEventListener('click', handle(() => withBusy(test, async () => {
      const r = await api('/api/admin/gemini/test', { method: 'POST' });
      toast(`Gemini (${r.model}) replied: ${r.reply}`, 'success');
    })));
    const cur = el('input', { type: 'password', autocomplete: 'current-password' });
    const nw = el('input', { type: 'password', autocomplete: 'new-password' });
    const nw2 = el('input', { type: 'password', autocomplete: 'new-password' });
    const pw = el('button.btn', { type: 'button', text: 'Change password' });
    pw.addEventListener('click', handle(() => withBusy(pw, async () => {
      if (nw.value !== nw2.value) { toast('New passwords do not match', 'error'); return; }
      await api('/api/admin/password', { method: 'POST', body: { current: cur.value, next: nw.value } });
      toast('Password changed. Other sessions were signed out.', 'success'); cur.value = nw.value = nw2.value = '';
    })));
    const crmCard = await crmSettings();
    clear(view).append(
      pageHead('Settings'),
      crmCard,
      el('div.card', [
        el('h3', { text: 'Google Gemini' }),
        el('p.small.muted', ['Get a key from ', el('a', { href: 'https://aistudio.google.com/apikey', target: '_blank', rel: 'noopener', text: 'Google AI Studio' }), '. It is stored encrypted on the server and never sent to browsers.']),
        el('div', { text: s.gemini_configured ? `Status: configured (${s.gemini_key_hint}, from ${s.gemini_key_source === 'env' ? '.env file' : 'admin settings'})` : 'Status: not configured', class: s.gemini_configured ? 'alert success' : 'alert warn' }),
        el('div.grid-3', [field('API key', key, 'Leave blank to keep the current key'), field('Model', model, 'e.g. gemini-3.8-flash or gemini-3.1-pro-preview'), field('Fallback dollar rate (₹ per $1)', rate, 'The rate is fetched automatically every day (today ₹' + s.fx_today.usd_inr + ', ' + s.fx_today.source + '). This value is used only for days with no fetched rate.')]),
        el('div.row', [save, test, s.gemini_key_source === 'admin' ? el('button.btn.danger', { type: 'button', text: 'Remove stored key', onclick: handle(async () => {
          await api('/api/admin/settings', { method: 'PUT', body: { gemini_key: '' } }); route();
        }) }) : null]),
      ]),
      el('div.card', [
        el('h3', { text: 'Change admin password' }),
        el('div.grid-3', [field('Current password', cur), field('New password (min 10)', nw), field('Repeat new password', nw2)]),
        pw,
      ]),
    );
  }

  async function crmSettings() {
    const c = await api('/api/admin/crm');
    const ips = el('textarea', { rows: 3, value: c.ips, placeholder: 'One IP address per line (empty = any address)' });
    const hook = el('input', { type: 'url', value: c.webhook, placeholder: 'https://crm.example.com/kl/webhook' });
    const sm = {
      host: el('input', { type: 'text', value: c.smtp.host, placeholder: 'smtp.gmail.com' }),
      port: el('input', { type: 'number', value: c.smtp.port || 587 }),
      user: el('input', { type: 'text', value: c.smtp.user, autocomplete: 'off' }),
      pass: el('input', { type: 'password', placeholder: c.smtp.pass_set ? 'saved (leave blank to keep)' : '', autocomplete: 'new-password' }),
      from: el('input', { type: 'text', value: c.smtp.from, placeholder: 'KL Admissions <admissions@kluniversity.in>' }),
    };
    const sms = el('input', { type: 'text', placeholder: c.sms_set ? 'saved (leave blank to keep)' : 'https://gateway/send?to={mobile}&msg={message}' });
    const save = el('button.btn', { type: 'button', text: 'Save CRM settings' });
    save.addEventListener('click', handle(() => withBusy(save, async () => {
      const b = { ips: ips.value, webhook: hook.value, smtp: { host: sm.host.value, port: sm.port.value, user: sm.user.value, from: sm.from.value, pass: sm.pass.value } };
      if (sms.value) b.sms_url = sms.value;
      await api('/api/admin/crm', { method: 'PUT', body: b });
      toast('CRM settings saved', 'success'); route();
    })));
    const keyBtn = el('button.btn.purple', { type: 'button', text: c.configured ? 'Rotate API key' : 'Generate API key' });
    keyBtn.addEventListener('click', handle(async () => {
      if (c.configured && !(await confirmBox('Rotate API key', 'The current key stops working at once. Give the new key and secret to Edmission.', 'Rotate', 'danger'))) return;
      const k = await api('/api/admin/crm/credentials', { method: 'POST' });
      modal({ title: 'Partner API credentials', body: [
        el('p', { text: 'Copy both now: they are shown only once. Share them with Edmission over a secure channel, not by email.' }),
        field('API key (Authorization: Bearer …)', el('input', { type: 'text', value: k.key, readonly: true })),
        field('Signing secret (HMAC-SHA256)', el('input', { type: 'text', value: k.secret, readonly: true })),
      ], actions: [{ label: 'Done', onClick: (close) => { close(); route(); } }] });
    }));
    const testHook = el('button.btn.secondary', { type: 'button', text: 'Test webhook' });
    testHook.addEventListener('click', handle(() => withBusy(testHook, async () => { await api('/api/admin/crm/webhook-test', { method: 'POST' }); toast('Webhook answered OK', 'success'); })));
    const mailTo = el('input', { type: 'email', placeholder: 'your email' });
    const testMail = el('button.btn.secondary', { type: 'button', text: 'Send test email' });
    testMail.addEventListener('click', handle(() => withBusy(testMail, async () => { await api('/api/admin/crm/email-test', { method: 'POST', body: { to: mailTo.value } }); toast('Test email sent', 'success'); })));
    const retry = el('button.btn.secondary.sm', { type: 'button', text: 'Retry failed deliveries', onclick: handle(async () => { const r = await api('/api/admin/crm/outbox/retry', { method: 'POST' }); toast(`${r.requeued} requeued`, 'success'); route(); }) });
    return el('div.card', [
      el('h3', { text: 'CRM integration (Edmission)' }),
      el('div', { text: c.configured ? `API enabled · key …${c.key_hint} created ${fmtDate(c.key_created)}` : 'API not enabled: generate a key', class: c.configured ? 'alert success' : 'alert warn' }),
      el('p.small', ['Base URL: ', el('code', { text: c.base_url })]),
      el('div.row.mb', [keyBtn]),
      el('div.grid-2', [field('Allowed caller IPs', ips, 'Edmission\'s static outbound IPs. Empty = any IP (not recommended in production).'), field('Webhook URL for marks', hook, 'Signed with the same secret (X-KL-Signature).')]),
      el('h4', { text: 'Login codes (OTP)' }),
      el('div', { text: c.channels.email || c.channels.sms ? `Sending by ${[c.channels.email && 'email', c.channels.sms && 'SMS'].filter(Boolean).join(' and ')}` : 'No email or SMS set up: applicants cannot receive login codes', class: c.channels.email || c.channels.sms ? 'alert success' : 'alert warn' }),
      el('div.grid-3', [field('SMTP host', sm.host), field('Port', sm.port, '587 (STARTTLS) or 465 (SSL)'), field('From address', sm.from)]),
      el('div.grid-3', [field('SMTP user', sm.user), field('SMTP password', sm.pass), field('SMS gateway URL (optional)', sms, 'DLT-registered gateway; {mobile} and {message} are filled in.')]),
      el('div.row', [save, testHook, el('div.grow', mailTo), testMail]),
      el('h4.mt', { text: `Webhook deliveries: ${c.outbox.sent} sent · ${c.outbox.pending} waiting · ${c.outbox.failed} failed` }),
      c.failures.length ? el('div.table-wrap', el('table.table', [el('thead', el('tr', ['Event', 'Candidate', 'Tries', 'Last error'].map((h) => el('th', { text: h })))),
        el('tbody', c.failures.map((x) => el('tr', [el('td', { text: x.event }), el('td', { text: x.crm_id }), el('td', { text: x.tries }), el('td.small', { text: x.last_error || '' })])))])) : null,
      c.outbox.failed ? retry : null,
      el('details.mt', [el('summary', { text: `Recent API calls (${c.log.length})` }), el('div.table-wrap', el('table.table', [
        el('thead', el('tr', ['Time', 'Call', 'Status', 'IP', 'Error'].map((h) => el('th', { text: h })))),
        el('tbody', c.log.map((x) => el('tr', [el('td.small', { text: fmtDate(x.at) }), el('td.small', { text: `${x.method} ${x.path}` }), el('td', { text: x.status }), el('td.small', { text: x.ip }), el('td.small', { text: x.error || '' })]))),
      ]))]),
    ]);
  }

  boot();
}());
