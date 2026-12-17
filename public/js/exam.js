(function () {
  const { api, el, clear, $, toast, modal } = KL;
  const LETTERS = 'ABCD';

  const S = {
    info: null, sections: [], secIdx: 0, qIdx: 0,
    answers: {}, marked: new Set(), visited: new Set(),
    deadline: 0, offset: 0, violations: 0, maxViolations: 0,
    started: false, submitting: false, done: false,
  };

  // ---------------- instructions ----------------
  async function init() {
    let info;
    try { info = await api('/api/student/exam'); } catch (e) {
      if (e.status === 401) { alert(e.message); location.href = '/'; return; }
      $('#iErr').textContent = e.message; $('#iErr').classList.remove('hidden'); $('#instrView').classList.remove('hidden');
      return;
    }
    if (info.attempt && info.attempt.status === 'submitted') { location.href = '/result.html'; return; }
    S.info = info;
    const t = info.test;
    clear($('#iTitle')).append(`${t.exam_code} · ${t.name}`, el('small', { text: t.description }));
    // Name-only (trial) candidates have no email or mobile; DOM append() would print null as text.
    clear($('#iCand')).append(...[
      el('b', { text: info.student.full_name }),
      info.student.email && el('br'), info.student.email,
      info.student.mobile && el('br'), info.student.mobile && `Mobile ${info.student.mobile}`,
    ].filter(Boolean));
    clear($('#iSecs')).append(
      ...t.sections.map((s) => el('tr', [el('td', { text: s.name }), el('td', { text: s.question_count })])),
      el('tr', [el('td', el('b', { text: 'Total' })), el('td', el('b', { text: t.sections.reduce((a, s) => a + s.question_count, 0) }))]),
    );
    $('#iMarks').textContent = `Duration ${t.duration_min} minutes · +${t.marks_correct} per correct answer · ${t.marks_wrong ? `−${t.marks_wrong} per wrong answer` : 'no negative marking'} · ${t.max_violations ? `exam closes on tab-switch / full-screen violation no. ${t.max_violations}` : 'violations are recorded'}`;
    $('#iText').textContent = t.instructions;
    const resuming = info.attempt && info.attempt.status === 'in_progress';
    $('#startBtn').textContent = resuming ? 'Resume exam' : 'Start exam';
    if (resuming) $('#iNote').textContent = 'Your exam is in progress. The timer has kept running.';
    else if (t.state !== 'open') $('#iNote').textContent = 'The exam window is not open yet. Wait for the invigilator.';
    S.proctored = t.proctor_mode === 'ai' || t.proctor_mode === 'browser';
    if (S.proctored && t.camera_optional && $('#camRule')) {
      $('#camRule').textContent = 'Do not switch off or cover the camera. If it stops, the exam continues without camera proctoring and this is recorded.';
    }
    if (S.proctored) {
      $('#iMarks').textContent += t.camera_optional
        ? ' · Proctored online when this computer has a working camera and microphone; without them you write a normal exam'
        : ' · Proctored online: camera and microphone stay on throughout';
    }
    $('#iAgree').addEventListener('change', updateStart);
    if (S.proctored) setupProctor();
    $('#startBtn').addEventListener('click', start);
    $('#procRetry').addEventListener('click', setupProctor);
    $('#logoutBtn').addEventListener('click', async () => { await api('/api/student/logout', { method: 'POST' }).catch(() => {}); location.href = '/'; });
    $('#instrView').classList.remove('hidden');
  }

  // ---------------- AI proctoring (online-from-home exams) ----------------
  // The exam can start only after the camera, microphone, face and single-display checks pass.
  let proctorOk = true;
  function updateStart() { $('#startBtn').disabled = !$('#iAgree').checked || !proctorOk; }
  const proctorApi = () => window.KLProctor || new Promise((r) => window.addEventListener('klproctor-ready', () => r(window.KLProctor), { once: true }));

  async function setupProctor() {
    proctorOk = false;
    S.noCamera = false;
    $('#procErr').className = 'alert error hidden';
    updateStart();
    $('#procCard').classList.remove('hidden');
    $('#procErr').classList.add('hidden');
    $('#procRetry').classList.add('hidden');
    $('#procHint').textContent = 'Starting camera…';
    document.querySelectorAll('#procList li').forEach((li) => { li.className = ''; });
    const P = await proctorApi();
    const mark = (k, state) => { document.querySelector(`#procList [data-k=${k}]`).className = state; };
    const r = await P.prepare($('#procVideo'), (x) => {
      mark('camera', x.camera ? 'ok' : x.error ? 'bad' : '');
      mark('mic', x.mic ? 'ok' : x.error ? 'bad' : '');
      mark('screen', x.screen ? 'ok' : 'bad');
      mark('face', x.face ? 'ok' : x.faces === undefined ? '' : 'wait');
      $('#procHint').textContent = x.error ? 'Camera not available'
        : x.face ? 'Camera ready' : x.faces === 0 ? 'Face not detected: sit in front of the camera'
          : x.faces > 1 ? 'Only you should be in the camera view' : 'Checking…';
    }, { lab: !!S.info.test.proctor_lab });
    proctorOk = r.camera && r.mic && r.face && r.screen;
    // Camera optional: no working camera / microphone on this computer -> the exam is written without the camera.
    if (!proctorOk && S.info.test.camera_optional && r.error) {
      S.noCamera = true;
      proctorOk = true;
      $('#procHint').textContent = 'No camera';
      $('#procErr').className = 'alert warn';
      $('#procErr').textContent = 'No working camera or microphone was found on this computer. You can still write the exam '
        + 'without camera proctoring; this is recorded. If this computer has a camera, allow it (lock icon in the address bar) and click "Check again".';
      $('#procErr').classList.remove('hidden');
      $('#procRetry').classList.remove('hidden');
      updateStart();
      return;
    }
    if (!proctorOk) {
      mark('face', r.face ? 'ok' : 'bad');
      $('#procErr').textContent = r.error
        || (!r.mic ? 'Microphone not available. Allow microphone access and check again.'
          : !r.screen ? 'A second display is connected. Disconnect it, then check again.'
            : 'We could not see exactly one face. Sit facing the camera in good light, alone, and check again.');
      $('#procErr').classList.remove('hidden');
      $('#procRetry').classList.remove('hidden');
    }
    updateStart();
  }

  async function enterFullscreen() {
    const d = document.documentElement;
    try {
      // Some embedded/mobile browsers never settle this promise, so don't wait on it forever.
      if (!document.fullscreenElement && d.requestFullscreen) {
        await Promise.race([d.requestFullscreen({ navigationUI: 'hide' }), new Promise((r) => setTimeout(r, 1500))]);
      }
    } catch { /* some mobile browsers do not support it; violations are still tracked */ }
    // Keyboard lock (Chrome / Edge on computers): in full screen the exam receives Esc, Alt+Tab, the Windows key and
    // other system keys instead of the browser / OS, so a single Esc no longer leaves full screen (the browser then
    // asks to press and HOLD Esc) and Alt+Tab / Windows key do not switch away.
    try { if (navigator.keyboard && navigator.keyboard.lock) await navigator.keyboard.lock(); } catch { /* not supported */ }
  }

  async function start() {
    const btn = $('#startBtn');
    btn.disabled = true;
    await enterFullscreen();
    try {
      await api('/api/student/start', { method: 'POST' });
      await loadPaper();
      if (S.proctored && S.started) {
        if (S.noCamera) api('/api/student/proctor/event', { method: 'POST', body: { kind: 'no_camera' } }).catch(() => {});
        else (await proctorApi()).begin(S.info);
      }
    } catch (e) {
      btn.disabled = false;
      $('#iErr').textContent = e.message; $('#iErr').classList.remove('hidden');
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    }
  }

  async function loadPaper() {
    const p = await api('/api/student/paper');
    if (p.submitted) { location.href = '/result.html'; return; }
    S.sections = p.sections;
    S.answers = Object.fromEntries(Object.entries(p.answers).map(([k, v]) => [Number(k), v]));
    S.marked = new Set(p.marked);
    S.visited = new Set(p.visited);
    S.deadline = Date.parse(p.deadline_at);
    S.offset = Date.parse(p.server_now) - Date.now();
    S.violations = p.violations;
    S.maxViolations = p.max_violations;
    S.awayOnce = p.away_once_sec || 0;
    S.awayTotal = p.away_total_sec || 0;
    S.awayUsed = p.away_used_sec || 0;
    S.marks = [p.marks_correct, p.marks_wrong];
    S.pauseSec = p.pause_seconds || 60;
    // Resume at the first question not yet visited.
    outer: for (let si = 0; si < S.sections.length; si++) {
      for (let qi = 0; qi < S.sections[si].questions.length; qi++) {
        if (!S.visited.has(S.sections[si].questions[qi].id)) { S.secIdx = si; S.qIdx = qi; break outer; }
      }
    }
    $('#instrView').classList.add('hidden');
    $('#examView').classList.remove('hidden');
    document.body.classList.add('exam');
    const t = S.info.test;
    clear($('#eTitle')).append(`${t.exam_code} · ${t.name}`, el('small', { text: `${S.sections.reduce((a, s) => a + s.questions.length, 0)} questions` }));
    clear($('#eCand')).append(...[el('b', { text: S.info.student.full_name }), S.info.student.email && el('br'), S.info.student.email].filter(Boolean));
    const wm = $('#wm');
    // Watermark: the exam name only (no candidate name, email or mobile on screen).
    const mark = t.name || t.exam_code;
    for (let i = 0; i < 40; i++) wm.appendChild(el('span', { text: mark }));
    S.started = true;
    buildTabs();
    show();
    setInterval(tick, 500);
    tick();
    updateViolInfo();
    armGuards();
    // Reloading the page does not end a pause.
    if (p.pause) showPause(p.pause, p.server_now);
  }

  // ---------------- rendering ----------------
  const cur = () => S.sections[S.secIdx].questions[S.qIdx];
  const status = (q) => {
    const a = S.answers[q.id] !== undefined;
    const m = S.marked.has(q.id);
    if (a && m) return 'am';
    if (m) return 'm';
    if (a) return 'a';
    if (S.visited.has(q.id)) return 'na';
    return 'nv';
  };

  function buildTabs() {
    clear($('#secTabs')).append(...S.sections.map((s, i) => el(`button${i === S.secIdx ? '.active' : ''}`, {
      type: 'button',
      onclick: () => { S.secIdx = i; S.qIdx = 0; show(); },
    }, [s.name, el('span.cnt', { text: `(${s.questions.filter((q) => S.answers[q.id] !== undefined).length}/${s.questions.length})` })])));
  }

  function show() {
    const sec = S.sections[S.secIdx];
    const q = cur();
    if (!S.visited.has(q.id)) { S.visited.add(q.id); save({ qid: q.id }); }
    const globalNo = S.sections.slice(0, S.secIdx).reduce((a, s) => a + s.questions.length, 0) + S.qIdx + 1;
    $('#qNo').textContent = `${sec.name} — Question ${S.qIdx + 1} of ${sec.questions.length}  (Q.${globalNo})`;
    $('#qMarks').textContent = `+${S.marks[0]}${S.marks[1] ? ` / −${S.marks[1]}` : ''}`;
    KLRender.rich($('#qText'), q.text);
    clear($('#qFig')).append(KLRender.diagram(q.diagram) || '');
    $('#opts').classList.toggle('structures', q.options_format === 'smiles');
    clear($('#opts')).append(...q.options.map((o, i) => el(`div.opt${S.answers[q.id] === i ? '.sel' : ''}`, {
      role: 'radio', tabindex: 0, 'aria-checked': String(S.answers[q.id] === i),
      onclick: () => choose(i),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(i); } },
    }, [el('span.l', { text: LETTERS[i] }), el('span.tx', KLRender.option(o, q.options_format))])));
    $('#markBtn').textContent = S.marked.has(q.id) ? 'Unmark & next' : 'Mark for review & next';
    $('#prevBtn').disabled = S.secIdx === 0 && S.qIdx === 0;
    $('#qScroll').scrollTop = 0;
    buildTabs();
    renderPalette();
  }

  function renderPalette() {
    const sec = S.sections[S.secIdx];
    $('#palTitle').textContent = sec.name;
    $('#palSub').textContent = `${sec.questions.length} questions in this section`;
    clear($('#pgrid')).append(...sec.questions.map((q, i) => el(`button.pbtn.st-${status(q)}${i === S.qIdx ? '.cur' : ''}`, {
      type: 'button', text: i + 1, title: `Question ${i + 1}`,
      onclick: () => { S.qIdx = i; show(); $('#palette').classList.remove('open'); },
    })));
    const counts = { a: 0, na: 0, nv: 0, m: 0, am: 0 };
    sec.questions.forEach((q) => { counts[status(q)]++; });
    $('#lgA').textContent = counts.a; $('#lgNA').textContent = counts.na; $('#lgNV').textContent = counts.nv;
    $('#lgM').textContent = counts.m; $('#lgAM').textContent = counts.am;
  }

  function choose(i) {
    if (paused()) return;
    const q = cur();
    S.answers[q.id] = i;
    save({ qid: q.id, answer: i });
    show();
  }

  function next() {
    const sec = S.sections[S.secIdx];
    if (S.qIdx < sec.questions.length - 1) S.qIdx++;
    else if (S.secIdx < S.sections.length - 1) { S.secIdx++; S.qIdx = 0; }
    else { toast('This is the last question. Review your answers or submit the exam.'); }
    show();
  }

  $('#nextBtn').addEventListener('click', next);
  $('#prevBtn').addEventListener('click', () => {
    if (S.qIdx > 0) S.qIdx--;
    else if (S.secIdx > 0) { S.secIdx--; S.qIdx = S.sections[S.secIdx].questions.length - 1; }
    show();
  });
  $('#clearBtn').addEventListener('click', () => {
    const q = cur();
    delete S.answers[q.id];
    save({ qid: q.id, answer: null });
    show();
  });
  $('#markBtn').addEventListener('click', () => {
    const q = cur();
    const m = !S.marked.has(q.id);
    if (m) S.marked.add(q.id); else S.marked.delete(q.id);
    save({ qid: q.id, marked: m });
    next();
  });
  $('#palBtn').addEventListener('click', () => $('#palette').classList.toggle('open'));
  // Phones: tapping outside the slide-in palette closes it.
  // The dimmed backdrop is the palette's ::before, so a tap on it targets the palette but lands outside its box.
  $('#palette').addEventListener('click', (e) => {
    const p = $('#palette');
    const r = p.getBoundingClientRect();
    if (e.target === p && (e.clientX < r.left || e.clientY < r.top)) p.classList.remove('open');
  });
  $('#submitBtn').addEventListener('click', confirmSubmit);
  $('#submitTopBtn').addEventListener('click', confirmSubmit);

  // ---------------- autosave (serialised, retried) ----------------
  const queue = [];
  let saving = false;
  function save(item) {
    queue.push(item);
    pump();
  }
  async function pump() {
    if (saving || !queue.length || S.done) return;
    saving = true;
    $('#saveState').textContent = 'Saving…';
    $('#saveState').style.color = 'var(--muted)';
    while (queue.length && !S.done) {
      try {
        await api('/api/student/answer', { method: 'POST', body: queue[0] });
        queue.shift();
      } catch (e) {
        if (e.status === 410) { S.done = true; location.href = '/result.html'; return; }
        if (e.status === 401) { alert(e.message); location.href = '/'; return; }
        if (e.status === 400) { queue.shift(); continue; }
        if (e.status === 423) {
          // Paused for a violation: keep the answer and send it when the pause ends.
          $('#saveState').textContent = '⏸ Paused';
          await new Promise((r) => setTimeout(r, Math.max(1500, (S.pausedUntil || 0) - (Date.now() + S.offset) + 800)));
          continue;
        }
        $('#saveState').textContent = '⚠ Offline — retrying…';
        $('#saveState').style.color = 'var(--kl-red)';
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
    saving = false;
    $('#saveState').textContent = '✓ Saved';
    $('#saveState').style.color = 'var(--green)';
  }
  async function flush(timeoutMs = 8000) {
    const until = Date.now() + timeoutMs;
    while ((queue.length || saving) && Date.now() < until) await new Promise((r) => setTimeout(r, 150));
  }

  // ---------------- timer ----------------
  function tick() {
    if (S.done) return;
    const left = Math.max(0, Math.floor((S.deadline - (Date.now() + S.offset)) / 1000));
    const h = Math.floor(left / 3600); const m = Math.floor((left % 3600) / 60); const s = left % 60;
    const p = (n) => String(n).padStart(2, '0');
    $('#timer').textContent = `${p(h)}:${p(m)}:${p(s)}`;
    $('#timer').classList.toggle('low', left <= 300);
    if (left === 300 && !S.warned5) { S.warned5 = true; toast('5 minutes remaining!', 'error'); }
    if (left <= 0) submit('time');
  }

  // ---------------- submit ----------------
  function confirmSubmit() {
    const rows = S.sections.map((s) => {
      const c = { a: 0, na: 0, nv: 0, m: 0, am: 0 };
      s.questions.forEach((q) => { c[status(q)]++; });
      return el('tr', [el('td', el('b', { text: s.name })), el('td', { text: s.questions.length }), el('td', { text: c.a + c.am }),
        el('td', { text: c.na }), el('td', { text: c.m + c.am }), el('td', { text: c.nv })]);
    });
    const unanswered = S.sections.reduce((a, s) => a + s.questions.filter((q) => S.answers[q.id] === undefined).length, 0);
    modal({
      title: 'Submit examination?',
      wide: true,
      body: [
        el('div.table-wrap', el('table.table.summary-table', [
          el('thead', el('tr', ['Section', 'Questions', 'Answered', 'Not answered', 'Marked for review', 'Not visited'].map((h) => el('th', { text: h })))),
          el('tbody', rows),
        ])),
        unanswered ? el('div.alert.warn.mt', { text: `You have ${unanswered} unanswered question(s).` }) : null,
        el('p.mt', { text: 'Once submitted you cannot change your answers. Are you sure?' }),
      ],
      actions: [
        { label: 'Go back & review', class: 'secondary' },
        { label: 'Yes, submit exam', class: 'green', onClick: (close) => { close(); submit('candidate'); } },
      ],
    });
  }

  async function submit(why) {
    if (S.submitting) return;
    S.submitting = true;
    const o = $('#fsOverlay');
    const auto = why === 'violations' || why === 'away';
    clear(o.querySelector('.box')).append(el('h2', { text: why === 'time' ? 'Time is up!' : auto ? 'Exam auto-submitted' : 'Submitting your exam…' }),
      el('p', { text: why === 'violations' ? 'You exceeded the allowed number of tab/window switches.'
        : why === 'away' ? 'You stayed away from the exam screen for too long.' : 'Saving your answers. Please do not close this window.' }), el('span.spinner'));
    o.classList.remove('hidden');
    await flush();
    S.done = true;
    if (window.KLProctor) window.KLProctor.stop();
    for (let i = 0; i < 5; i++) {
      try {
        if (!auto) await api('/api/student/submit', { method: 'POST' });
        break;
      } catch (e) {
        if (e.status === 410 || e.status === 401) break;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    location.replace('/result.html');
  }

  // ---------------- violation pause ----------------
  // Every detected violation freezes the exam screen for 30 s (90-minute exam) to 60 s (180-minute exam). The exam
  // clock keeps running, so the paused seconds come out of the candidate's time. The server keeps the pause, so a
  // reload does not end it, and it refuses answers until the pause is over.
  let pauseTimer = null;
  const paused = () => (S.pausedUntil || 0) > Date.now() + S.offset;

  function showPause(p, serverNow) {
    if (!p || !p.paused_until || S.done) return;
    if (serverNow) S.offset = Date.parse(serverNow) - Date.now();
    S.pausedUntil = Date.parse(p.paused_until);
    const sec = p.seconds || S.pauseSec;
    $('#pauseMsg').textContent = `Paused for ${sec} seconds due to ${p.reason} violation.`;
    const o = $('#pauseOverlay');
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    const step = () => {
      const left = Math.ceil((S.pausedUntil - (Date.now() + S.offset)) / 1000);
      if (left <= 0 || S.done) {
        clearInterval(pauseTimer);
        pauseTimer = null;
        o.classList.add('hidden');
        if (!S.done) pump();
        return;
      }
      $('#pauseCount').textContent = `${left}s`;
    };
    clearInterval(pauseTimer);
    o.classList.remove('hidden');
    step();
    pauseTimer = setInterval(step, 250);
  }

  async function requestPause(kind) {
    if (!S.started || S.done || S.submitting || paused()) return;
    try {
      const r = await api('/api/student/pause', { method: 'POST', body: { kind } });
      if (r.pause) showPause(r.pause, r.server_now);
    } catch (e) {
      if (e.status === 410) location.replace('/result.html');
    }
  }
  // Camera findings (proctor.js): a browser finding asks for a pause; an AI finding comes back already paused.
  window.addEventListener('klproctor-violation', (e) => requestPause(e.detail.kind));
  window.addEventListener('klproctor-paused', (e) => showPause(e.detail.pause, e.detail.server_now));

  // ---------------- anti-malpractice ----------------
  function updateViolInfo() {
    $('#violInfo').textContent = S.maxViolations
      ? `Violations: ${S.violations} — exam closes at ${S.maxViolations}`
      : `Violations recorded: ${S.violations}`;
  }

  // One trip away from the exam is one incident: leaving the app on a phone fires visibilitychange, blur and
  // fullscreenchange (often the last one only when the student comes back, seconds later). While the warning
  // screen is up, and for a short grace after the student returns, further events are not counted again.
  let incidentOpen = false;
  let graceUntil = 0;
  let incidentAt = 0;
  let awayTimer = null;
  let lastViolation = null;  // the violation to pause for once the candidate is back on the exam screen

  // Countdown on the warning screen: how long the candidate may stay away (once, and in all) before the exam closes.
  function awayText() {
    if (!S.maxViolations || !S.awayOnce) return '';
    const gone = Math.floor((Date.now() - incidentAt) / 1000);
    const left = Math.max(0, Math.min(S.awayOnce - gone, S.awayTotal - S.awayUsed - gone));
    return `Return within ${left} second(s), or your exam will be closed and submitted automatically.`;
  }

  async function returnToExam() {
    try {
      const r = await api('/api/student/return', { method: 'POST' });
      S.awayUsed = r.away_used_sec;
      if (r.auto_submitted) { submit('away'); return false; }
    } catch (e) {
      if (e.status === 410) { location.replace('/result.html'); return false; }
    }
    return true;
  }

  // Blocking warning screen; the student must tap the button to return to the exam.
  function showGuard(title, text) {
    const o = $('#fsOverlay');
    const timeLine = el('p', { style: 'font-weight:700;color:#ffe082', text: awayText() });
    clear(o.querySelector('.box')).append(
      el('h2', { text: `⚠ ${title}` }),
      el('p', { text }),
      timeLine,
      el('button.btn.lg', { type: 'button', text: 'Return to full screen & continue', onclick: async () => {
        await enterFullscreen();
        clearInterval(awayTimer);
        if (!(await returnToExam())) return;
        // Phones that refuse full screen must not leave the student stuck behind this screen.
        o.classList.add('hidden');
        incidentOpen = false;
        graceUntil = Date.now() + 3000;
        if (lastViolation) { const k = lastViolation; lastViolation = null; requestPause(k); }
      } }),
    );
    clearInterval(awayTimer);
    if (timeLine.textContent) awayTimer = setInterval(() => { timeLine.textContent = awayText(); }, 1000);
    o.classList.remove('hidden');
  }

  async function violation(type, msg) {
    if (!S.started || S.done || S.submitting) return;
    if (incidentOpen || Date.now() < graceUntil) return;
    incidentOpen = true;
    incidentAt = Date.now();
    lastViolation = type;
    showGuard('You left the exam screen', 'Recording…');
    try {
      const r = await api('/api/student/violation', { method: 'POST', body: { type } });
      S.violations = r.violations;
      updateViolInfo();
      if (r.auto_submitted) { submit('violations'); return; }
      if (r.max) {
        const left = r.max - r.violations;
        showGuard(left === 1 ? 'FINAL WARNING' : `Warning ${r.violations} of ${r.max - 1}`, `${msg} This has been recorded. ${left === 1
          ? 'If you leave the exam screen once more, your exam will be CLOSED and submitted automatically.'
          : `After ${left} more violation(s) your exam will be closed and submitted automatically.`}`);
      } else showGuard('Violation recorded', `${msg} This has been recorded and will be reported to the examiner.`);
    } catch (e) {
      if (e.status === 410) location.replace('/result.html');
      else showGuard('You left the exam screen', `${msg} Return to the exam now.`);
    }
  }

  function armGuards() {
    document.addEventListener('visibilitychange', () => { if (document.hidden) violation('tab_switch', 'You switched tab / minimised the window.'); });
    window.addEventListener('blur', () => setTimeout(() => { if (!document.hidden && !document.hasFocus()) violation('window_blur', 'You switched to another window.'); }, 300));
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement) violation('fullscreen_exit', 'You exited full-screen mode.');
    });
    ['copy', 'cut', 'paste', 'contextmenu', 'dragstart', 'selectstart', 'drop'].forEach((ev) => document.addEventListener(ev, (e) => e.preventDefault()));
    document.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      const blocked = k === 'f12' || k === 'printscreen'
        || ((e.ctrlKey || e.metaKey) && ['c', 'v', 'x', 'u', 's', 'p', 'a', 'f', 'r'].includes(k))
        || ((e.ctrlKey || e.metaKey) && e.shiftKey && ['i', 'j', 'c', 'k'].includes(k))
        || k === 'f5' || (e.altKey && k === 'arrowleft')
        // Caught by the keyboard lock in full screen: swallow them so nothing switches away.
        || k === 'escape' || k === 'meta' || k === 'os' || (e.altKey && (k === 'tab' || k === 'f4')) || (e.ctrlKey && (k === 'w' || k === 'tab'));
      if (blocked) {
        e.preventDefault();
        e.stopPropagation();
        if (k === 'printscreen' || (e.shiftKey && ['i', 'j', 'c'].includes(k)) || k === 'f12') violation('devtools', 'That key combination is not allowed.');
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && /^[1-4a-d]$/.test(k) && S.started && !paused() && !document.querySelector('.modal-backdrop')) {
        choose(/\d/.test(k) ? Number(k) - 1 : k.charCodeAt(0) - 97);
      }
    }, true);
    document.addEventListener('keyup', (e) => {
      if (e.key === 'PrintScreen' && navigator.clipboard) navigator.clipboard.writeText('').catch(() => {});
    });
    window.addEventListener('beforeunload', (e) => { if (!S.done) { e.preventDefault(); e.returnValue = ''; } });
    history.pushState(null, '', location.href);
    window.addEventListener('popstate', () => history.pushState(null, '', location.href));
    if (window.screen && window.screen.isExtended) toast('A second monitor is connected. Disconnect it — switching to it will be recorded as a violation.', 'error');
  }

  init();
}());
