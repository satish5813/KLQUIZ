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
    route();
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
    clear(view).append(head, summary, capacityCard(s), phasesCard(s), syllabusCard(s));
  }

  function capacityCard(s) {
    const allNeed = s.capacity.map((c) => Math.max(0, c.needed_all - c.used - c.free));
    const rows = s.capacity.map((c, i) => el('tr', [
      el('td', { text: c.section }),
      el('td.num', { text: c.per_paper }),
      el('td.num', { text: c.per_phase }),
      el('td.num', { text: c.approved }),
      el('td.num', { text: c.used }),
      el('td.num', { text: c.free }),
      el(`td.num.${c.phases_possible > 0 ? 'ok' : 'short'}`, { text: c.phases_possible }),
      el(`td.num.${allNeed[i] ? 'short' : 'ok'}`, { text: allNeed[i] ? `${allNeed[i]} more` : 'Enough' }),
    ]));
    const sec = el('select', s.sections.map((x) => el('option', { value: x.name, text: x.name })));
    const short = s.capacity.findIndex((c, i) => allNeed[i] > 0);
    if (short >= 0) sec.value = s.capacity[short].section;
    const count = el('input', { type: 'number', min: 1, max: 50, value: 25 });
    const diff = el('select', [['easy', 'Easy'], ['medium', 'Medium'], ['hard', 'Hard']].map(([val, t]) => el('option', { value: val, text: t, selected: val === 'medium' })));
    const out = el('div.small.mt');
    const btn = el('button.btn.purple', { type: 'button', text: 'Generate with AI' });
    btn.addEventListener('click', handle(() => withBusy(btn, async () => {
      clear(out).append(el('span.muted', { text: 'Writing questions from the syllabus, then solving each one again to check the answer key… this can take a minute or two.' }));
      const r = await api(`${API}/series/${s.id}/generate`, { method: 'POST', body: { section: sec.value, count: Number(count.value), difficulty: diff.value } });
      clear(out).append(
        el('div', { text: `${r.added} of ${r.requested} ${sec.value} MCQs added to the Question Bank for review (status: pending).` }),
        r.check_failed ? el('div.muted', { text: `${r.check_failed} dropped by the answer check${r.reasons.length ? ` (e.g. ${[...new Set(r.reasons)].slice(0, 3).join('; ')})` : ''}.` }) : null,
        r.format_rejected ? el('div.muted', { text: `${r.format_rejected} dropped by the format checks.` }) : null,
        el('div.muted', { text: `AI cost of this run: ₹${r.cost_inr}${r.cost_per_question_inr !== null ? ` (₹${r.cost_per_question_inr} per accepted question, writing + answer check)` : ''}.` }),
        el('div', ['Approve them in ', el('a', { href: `/admin/#/bank`, target: '_blank', rel: 'noopener', text: 'Admin → Question Bank' }), ' (filter: pending). Only approved questions go into papers.']),
      );
    })));
    return el('div.card.mt', [
      el('div.card-title', { text: 'Question bank for this offline exam' }),
      el('div.table-wrap', el('table.table.off-cap', [
        el('thead', el('tr', [['Subject'], ['Per paper', 1], ['Per phase', 1], ['Approved in bank', 1], ['Used in papers', 1], ['Unused', 1], ['Phases possible', 1], ['For all phases', 1]]
          .map(([h, n]) => el(`th${n ? '.num' : ''}`, { text: h })))),
        el('tbody', rows),
      ])),
      el('div.off-note.muted', { text: 'Only approved questions not used in any other set or phase of this offline exam are taken. Questions seen by the fewest online candidates are taken first.' }),
      el('div.card-title.mt', { text: 'Add questions with AI (MCQs only)' }),
      el('p.small.muted', { text: 'Gemini writes new 4-option MCQs from this subject\'s syllabus. Each question passes the formula/diagram checks and an independent answer check (solved again without the key); any question whose answer does not match, or that has more than one or no correct option, is dropped. New questions wait in the Question Bank for review.' }),
      el('div.row', [field('Subject', sec), field('How many (max 50)', count), field('Difficulty', diff), el('div.field', [el('label', { text: ' ' }), btn])]),
      out,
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
      if (p.built) {
        const f = el(`button.btn.sm.${p.final ? 'secondary' : 'green'}`, { type: 'button', text: p.final ? 'Unlock' : 'Mark final (printed)' });
        f.addEventListener('click', handle(async () => {
          const msg = p.final ? `Unlock Phase ${p.phase}? It can then be rebuilt, and its frozen copy is discarded.` : `Mark Phase ${p.phase} as final? Its papers are frozen exactly as they are now: later edits in the question bank do not change them, and the phase cannot be rebuilt until it is unlocked.`;
          if (!(await confirmBox(p.final ? 'Unlock phase' : 'Mark phase final', msg, p.final ? 'Unlock' : 'Mark final', p.final ? 'danger' : 'green'))) return;
          await api(`${API}/series/${s.id}/phases/${p.phase}/final`, { method: 'POST', body: { final: !p.final } });
          route();
        }));
        acts.append(f);
      }
      box.append(acts);
      return box;
    });
    return el('div.card.mt', [
      el('div.card-title', { text: 'Phases and sets' }),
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
