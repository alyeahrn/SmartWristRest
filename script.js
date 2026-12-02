/* Smart Wrist-Rest dashboard  (stage 1)
 *
 * Flow in this stage:
 *  1. Not Connected  -> press "Connect to Smart Wrist" -> Connected
 *  2. Press Start (Work Mode) -> timer runs, hand status starts at green (Safe)
 *  3. Yellow (Getting tired) -> small notification in the bottom-right corner
 *  4. Red (Tired)            -> "It's Time for Break" pop-up
 *
 * Pop-ups while the user is in another app: the page also sends a system notification
 * (Notification API). A browser tab cannot draw a window on top of other apps by itself.
 *
 * Real data: set CONFIG.wsUrl (WebSocket) or call SmartWristRest.onData({...}).
 * Expected JSON: { left_pressure, right_pressure, fatigue_score, massage_status: "ON" | "OFF" }
 *
 * Red pop-up: X -> "we'll notify you again in 10 minutes"; Wrist Massage -> 1 minute pulsing rings;
 * Finger Exercise -> 1 minute, 4 automatic steps of 15 s with a soft chime on every step change.
 * Pause stops the countdown; Done unlocks when the timer reaches zero (CONFIG.doneOnlyWhenFinished).
 * The work timer pauses during a rest and resumes afterwards.
 */
(() => {
  'use strict';

  const FAST = new URLSearchParams(location.search).has('fast'); // ?fast = timers 10x faster (testing only)
  const K = FAST ? 0.1 : 1;
  const CONFIG = {
    wsUrl: null,                    // e.g. 'ws://192.168.4.1:81'  (null = built-in simulator)
    remindMs: 10 * 60 * 1000 * K,   // break pop-up comes back this long after pressing X (while still red)
    toastMs: 8000,                  // how long the yellow notification stays
    score: { yellow: 40, red: 75 }, // fatigue_score thresholds (examples, confirm with the team)
    adc: { yellow: 500, red: 1500 },// per-hand pressure thresholds (brief: normal 200-1500, excessive >1500)
    autoRate: 1.8,                  // simulator: score points per second while working
    massageSeconds: Math.round(60 * K),
    exerciseSeconds: Math.round(60 * K), // split into 4 equal steps (15 s each)
    doneOnlyWhenFinished: true,     // false = Done can be pressed at any time
    massageDrop: 30,                // simulator: score drop after a massage
    exerciseDrop: 30,               // simulator: score drop after an exercise
    steps: [
      { art: 'fist',   text: 'Open and close your fist slowly' },
      { art: 'pray',   text: 'Press your palms together' },
      { art: 'rotate', text: 'Rotate your wrists' },
      { art: 'shake',  text: 'Shake your hands loosely' },
    ],
  };

  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, '0');
  const hms = (s) => `${pad(Math.floor(s / 3600))} : ${pad(Math.floor((s % 3600) / 60))} : ${pad(s % 60)}`;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const LABEL = { green: 'Safe', yellow: 'Getting tired', red: 'Tired' };
  const levelFromScore = (s) => (s >= CONFIG.score.red ? 'red' : s >= CONFIG.score.yellow ? 'yellow' : 'green');
  const levelFromAdc = (v) => (v >= CONFIG.adc.red ? 'red' : v >= CONFIG.adc.yellow ? 'yellow' : 'green');

  const S = {
    connected: false, connecting: false, live: false,
    working: false, workSeconds: 0,
    score: 0, left: 0, right: 0,
    autoRun: true, yellowShown: false, redShown: false, remindAt: null,
    rest: null,   // { type, paused, remaining, total, step }
    socket: null,
  };

  const el = {
    connChip: $('connChip'), connectRow: $('connectRow'), connectBtn: $('connectBtn'),
    gauge: $('gauge'), gaugeFill: $('gaugeFill'), scoreNum: $('scoreNum'),
    workChip: $('workChip'), workTimer: $('workTimer'), startStop: $('startStopBtn'),
    massageBtn: $('massageBtn'), exerciseBtn: $('exerciseBtn'),
    toast: $('toast'), brk: $('dlgBreak'), notRest: $('dlgNotRest'), massage: $('dlgMassage'), exercise: $('dlgExercise'), restDone: $('dlgRestDone'), workDone: $('dlgWorkDone'), live: $('live'),
  };

  function setChip(chip, tone, text) {
    chip.dataset.tone = tone;
    chip.querySelector('span').textContent = text;
  }

  /* ---------- Rendering ---------- */
  function render() {
    const showData = S.connected && (S.working || el.workDone.open);   // heatmap readings and the gauge appear after Start
    const level = levelFromScore(S.score);

    setChip(el.connChip, S.connected ? 'green' : 'red', S.connected ? 'Connected' : S.connecting ? 'Connecting…' : 'Not Connected');
    el.connectRow.hidden = S.connected;
    el.connectBtn.disabled = S.connecting;
    el.connectBtn.textContent = S.connecting ? 'Connecting…' : 'Connect to Smart Wrist';

    for (const [side, val] of [['L', S.left], ['R', S.right]]) {
      const hl = showData ? levelFromAdc(val) : (S.connected ? 'ready' : 'idle');
      $('panel' + side).dataset.level = hl;
      $('read' + side).hidden = !showData;
      if (showData) { setChip($('chip' + side), hl, LABEL[hl]); $('adc' + side).textContent = Math.round(val); }
    }

    el.gauge.dataset.level = showData ? level : 'idle';
    el.gaugeFill.setAttribute('stroke-dasharray', `${showData ? clamp(S.score, 0, 100) : 0} 100`);
    el.scoreNum.textContent = showData ? Math.round(S.score) : 0;

    setChip(el.workChip, S.working ? (S.rest ? 'yellow' : 'green') : 'red', S.working ? (S.rest ? 'Paused' : 'On') : 'Off');
    el.workTimer.textContent = hms(S.workSeconds);
    el.startStop.disabled = !S.connected;
    el.startStop.textContent = S.working ? 'Stop' : 'Start';
    el.startStop.classList.toggle('stop', S.working);
    el.massageBtn.disabled = !S.connected || !!S.rest;
    el.exerciseBtn.disabled = !S.connected || !!S.rest;
  }

  function announce(msg) { el.live.textContent = ''; setTimeout(() => { el.live.textContent = msg; }, 50); }

  /* ---------- Notifications (visible even when the user is in another app) ---------- */
  const baseTitle = document.title;
  let flashTimer = null;
  function systemNotify(title, body, sticky) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (!document.hidden) return; // the page itself is visible, no need to duplicate
    try {
      const n = new Notification(title, { body, tag: 'smart-wrist-rest', requireInteraction: !!sticky });
      n.onclick = () => { window.focus(); n.close(); };
    } catch (_) { /* some browsers only allow notifications from a service worker */ }
  }
  function flashTitle(text) {
    clearInterval(flashTimer);
    if (!document.hidden) return;
    let on = false;
    flashTimer = setInterval(() => { on = !on; document.title = on ? text : baseTitle; }, 1000);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { clearInterval(flashTimer); document.title = baseTitle; }
  });

  let toastTimer = null;
  function showToast() {
    el.toast.hidden = false; el.toast.classList.remove('out'); void el.toast.offsetWidth; el.toast.classList.add('in');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, CONFIG.toastMs);
    announce('Ease up a little. Relax your wrist!');
    systemNotify('Smart Wrist-Rest', 'Ease up a little. Relax your wrist!', false);
    flashTitle('Relax your wrist');
  }
  function hideToast() { el.toast.classList.remove('in'); el.toast.hidden = true; }

  function showBreak() {
    if (!el.brk.open) el.brk.showModal();
    announce("It's time for a break.");
    systemNotify("It's Time for Break", 'Your wrist is tired. Choose Wrist Massage or Exercise.', true);
    flashTitle("It's Time for Break");
  }
  function closeBreak() { if (el.brk.open) el.brk.close(); }
  const anyOpen = () => [el.brk, el.notRest, el.massage, el.exercise, el.restDone, el.workDone].some((d) => d.open);
  const closeAll = () => [el.brk, el.notRest, el.massage, el.exercise, el.restDone, el.workDone].forEach((d) => { if (d.open) d.close(); });

  /* ---------- Level events ---------- */
  function checkEvents() {
    if (!S.connected || !S.working || S.rest) return;
    const level = levelFromScore(S.score);
    if (level === 'green') { S.yellowShown = false; S.redShown = false; S.remindAt = null; hideToast(); }
    if (level !== 'red') { S.redShown = false; S.remindAt = null; closeBreak(); if (el.notRest.open) el.notRest.close(); }

    if (level === 'yellow' && !S.yellowShown) { S.yellowShown = true; showToast(); }
    if (level === 'red' && !S.redShown) {
      S.redShown = true; S.yellowShown = true; hideToast(); showBreak();
    }
    if (level === 'red' && S.remindAt && Date.now() >= S.remindAt && !anyOpen()) { S.remindAt = null; showBreak(); }
  }

  /* ---------- Actions ---------- */
  const remindText = () => FAST ? `We’ll notify you again in ${Math.round(CONFIG.remindMs / 1000)} seconds (test mode)` : `We’ll notify you again in ${Math.round(CONFIG.remindMs / 60000)} minutes`;
  $('breakX').addEventListener('click', () => {
    closeBreak(); S.remindAt = Date.now() + CONFIG.remindMs;
    $('notRestText').textContent = remindText();
    if (!el.notRest.open) el.notRest.showModal();
  });
  el.brk.addEventListener('cancel', (e) => { e.preventDefault(); $('breakX').click(); });
  $('notRestX').addEventListener('click', () => el.notRest.close());
  [el.massage, el.exercise, el.restDone, el.workDone].forEach((d) => d.addEventListener('cancel', (e) => e.preventDefault())); // only Done closes them

  /* Soft chime (Web Audio, no sound file needed) */
  let audio = null;
  function chime() {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
      const t = audio.currentTime;
      [[660, 0], [880, 0.16]].forEach(([f, d]) => {
        const o = audio.createOscillator(), g = audio.createGain();
        o.type = 'sine'; o.frequency.value = f; o.connect(g); g.connect(audio.destination);
        g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.07, t + d + 0.04); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.7);
        o.start(t + d); o.stop(t + d + 0.75);
      });
    } catch (_) { /* audio not available */ }
  }

  /* Exercise illustrations come from exercise-art.js (exported from Figma) */
  const ART = { fist: () => EX_ART.fist, pray: () => EX_ART.pray, rotate: () => EX_ART.rotate, shake: () => EX_ART.shake };

  /* ---------- Rest sessions ---------- */
  const mmss = (s) => `${pad(Math.floor(s / 60))} : ${pad(s % 60)}`;
  const msShort = (s) => `${Math.floor(s / 60)} : ${pad(s % 60)}`;
  const stepOf = (r) => Math.min(CONFIG.steps.length - 1, Math.floor(((r.total - r.remaining) / r.total) * CONFIG.steps.length));

  function showStep(withChime) {
    const r = S.rest, st = CONFIG.steps[r.step];
    $('exStep').textContent = `Step ${r.step + 1}/${CONFIG.steps.length}`;
    $('exText').textContent = st.text;
    $('exArt').innerHTML = ART[st.art]();
    if (withChime) chime();
  }
  function paintRest() {
    const r = S.rest; if (!r) return;
    if (r.type === 'massage') {
      $('massageCount').textContent = mmss(r.remaining);
      $('massageDone').disabled = CONFIG.doneOnlyWhenFinished && r.remaining > 0;
    } else {
      $('exCount').textContent = msShort(r.remaining);
      $('exDone').disabled = CONFIG.doneOnlyWhenFinished && r.remaining > 0;
    }
  }

  function startRest(type) {
    closeAll(); hideToast(); S.remindAt = null;
    const total = type === 'massage' ? CONFIG.massageSeconds : CONFIG.exerciseSeconds;
    S.rest = { type, paused: false, remaining: total, total, step: 0 };
    if (type === 'massage') {
      $('massagePause').textContent = 'Pause'; $('rings').classList.remove('paused');
      el.massage.showModal(); sendCommand('massage_start');
    } else {
      $('exPause').textContent = 'Pause'; $('exArt').classList.remove('paused');
      showStep(false); el.exercise.showModal(); sendCommand('exercise_start');
    }
    paintRest(); render();
  }

  function togglePause() {
    const r = S.rest; if (!r) return;
    r.paused = !r.paused;
    const label = r.paused ? 'Resume' : 'Pause';
    if (r.type === 'massage') { $('massagePause').textContent = label; $('rings').classList.toggle('paused', r.paused); sendCommand(r.paused ? 'massage_pause' : 'massage_resume'); }
    else { $('exPause').textContent = label; $('exArt').classList.toggle('paused', r.paused); }
  }

  function finishRest() {
    const r = S.rest; if (!r) return;
    sendCommand(r.type === 'massage' ? 'massage_stop' : 'exercise_stop');
    S.rest = null;
    if (!S.live) {
      S.score = Math.max(0, S.score - (r.type === 'massage' ? CONFIG.massageDrop : CONFIG.exerciseDrop));
      S.autoRun = true; refreshPressure();      // the simulator starts climbing again
    }
    const lv = levelFromScore(S.score);          // no repeat pop-ups right after a rest
    S.yellowShown = lv !== 'green'; S.redShown = lv === 'red';
    S.remindAt = lv === 'red' ? Date.now() + CONFIG.remindMs : null;
    closeAll(); el.restDone.showModal(); render();
    window.dispatchEvent(new CustomEvent('smartwrist:rest-done', { detail: { type: r.type } }));
  }
  $('restDoneBack').addEventListener('click', () => { el.restDone.close(); render(); });

  function finishWork() {
    S.working = false; S.rest = null;
    hideToast(); closeAll();
    $('spentTime').textContent = hms(S.workSeconds);
    el.workDone.showModal(); render();
  }
  $('workDoneBack').addEventListener('click', () => disconnect()); // back to the very first screen

  $('massagePause').addEventListener('click', togglePause);
  $('exPause').addEventListener('click', togglePause);
  $('massageDone').addEventListener('click', finishRest);
  $('exDone').addEventListener('click', finishRest);
  document.querySelectorAll('[data-rest]').forEach((b) => b.addEventListener('click', () => startRest(b.dataset.rest)));

  el.startStop.addEventListener('click', () => {
    if (S.working) { finishWork(); return; }
    S.working = true; checkEvents(); render();
  });
  el.connectBtn.addEventListener('click', connectDevice);

  function sendCommand(cmd) {
    // Web -> ESP32. Replace with the command format agreed with the hardware team.
    if (S.socket && S.socket.readyState === 1) S.socket.send(JSON.stringify({ command: cmd }));
    else console.info('[command]', cmd);
  }

  /* ---------- Connection ---------- */
  function connectDevice() {
    if (S.connected || S.connecting) return;
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); // needs a user click
    S.connecting = true; render();
    if (CONFIG.wsUrl) {
      const ws = new WebSocket(CONFIG.wsUrl);
      S.socket = ws;
      ws.onopen = () => { S.connecting = false; S.connected = true; render(); announce('Connected to Smart Wrist'); };
      ws.onmessage = (m) => { try { onData(JSON.parse(m.data)); } catch (_) { /* ignore bad frames */ } };
      ws.onclose = () => disconnect();
      ws.onerror = () => { S.connecting = false; render(); };
    } else {
      setTimeout(() => { S.connecting = false; S.connected = true; refreshPressure(); render(); announce('Connected to Smart Wrist'); }, 1000);
    }
  }

  function disconnect() {
    if (S.socket) { try { S.socket.close(); } catch (_) { /* noop */ } S.socket = null; }
    Object.assign(S, { connected: false, connecting: false, live: false, working: false, workSeconds: 0, score: 0, autoRun: true, yellowShown: false, redShown: false, remindAt: null });
    hideToast(); closeAll(); S.rest = null; render();
  }

  /* ---------- Real data entry point ---------- */
  function onData(d) {
    S.live = true; S.connected = true; S.connecting = false;
    S.left = Number(d.left_pressure) || 0;
    S.right = Number(d.right_pressure) || 0;
    S.score = clamp(Number(d.fatigue_score) || 0, 0, 100);
    render(); checkEvents();
  }

  /* ---------- Simulator ---------- */
  function refreshPressure() {
    const s = S.score, noise = () => (Math.random() - 0.5) * 16;
    S.left = 250 + s * 3.5 + noise();
    S.right = 250 + s * 3 + Math.max(0, s - 40) * 25 + noise();
  }

  setInterval(() => {
    if (!S.connected) return;
    if (S.working && !S.rest) S.workSeconds += 1;
    if (S.rest && !S.rest.paused && S.rest.remaining > 0) {
      S.rest.remaining -= 1;
      if (S.rest.type === 'exercise') { const n = stepOf(S.rest); if (n !== S.rest.step) { S.rest.step = n; showStep(true); } }
      paintRest();
    }
    if (!S.live) {
      if (S.working && !S.rest && S.autoRun && S.score < CONFIG.score.red + 6) S.score = Math.min(100, S.score + CONFIG.autoRate);
      refreshPressure();
    }
    render(); checkEvents();
  }, 1000);

  /* ---------- Demo controls (safe to delete) ---------- */
  const demoToggle = $('demoToggle'), demoBody = $('demoBody');
  demoToggle.addEventListener('click', () => {
    demoBody.hidden = !demoBody.hidden; demoToggle.setAttribute('aria-expanded', String(!demoBody.hidden));
  });
  const SET = { green: 30, yellow: 58, red: 87 };
  document.querySelectorAll('[data-demo]').forEach((b) => b.addEventListener('click', () => {
    const k = b.dataset.demo;
    if (k in SET) {
      if (!S.connected) return;
      S.live = false; S.autoRun = false; S.score = SET[k]; refreshPressure(); render(); checkEvents();
    } else if (k === 'auto') {
      if (S.connected) { S.autoRun = true; S.score = 0; S.yellowShown = false; S.redShown = false; refreshPressure(); render(); }
    } else if (k === 'disconnect') disconnect();
  }));

  window.SmartWristRest = { onData, sendCommand, config: CONFIG, state: S };
  render();
})();
