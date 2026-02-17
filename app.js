/* Eye-Gaze Learning MVP Prototype
   - WebGazer.js for gaze predictions
   - Dwell-click + (optional) stability gate
   - Lessons + Quiz + Simple training game
*/

(function(){
  // ---------- Helpers ----------
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function median(arr){
    if(!arr.length) return null;
    const s = [...arr].sort((a,b)=>a-b);
    const mid = Math.floor(s.length/2);
    return (s.length % 2) ? s[mid] : Math.round((s[mid-1] + s[mid]) / 2);
  }

  function now(){ return performance.now(); }

  function setScreen(id){
    $$(".screen").forEach(s => s.classList.remove("active"));
    $(id).classList.add("active");
  }

  function toast(msg, ms=1200){
    const el = $("#toast");
    if(!el) return;
    el.textContent = msg;
    el.style.display = "block";
    clearTimeout(toast._t);
    toast._t = setTimeout(()=> el.style.display="none", ms);
  }

  // ---------- State ----------
  const Storage = {
    get(key, fallback){
      try{
        const v = localStorage.getItem(key);
        return v ? JSON.parse(v) : fallback;
      }catch{ return fallback; }
    },
    set(key, value){
      localStorage.setItem(key, JSON.stringify(value));
    }
  };

  const S = {
    gazeEnabled: false,
    gazePaused: false,
    calibrated: false,

    // live gaze
    gaze: { x: window.innerWidth/2, y: window.innerHeight/2, valid:false, t:0 },
    gazeEMA: { x: window.innerWidth/2, y: window.innerHeight/2 },
    emaAlpha: 0.22,

    // focus/dwell
    dwellMs: Storage.get("dwellMs", 1000),
    stableRequired: Storage.get("stableRequired", true),
    stablePx: Storage.get("stablePx", 35),
    autoDwell: Storage.get("autoDwell", true),
    debug: Storage.get("debug", false),

    hoverTarget: null,
    hoverSince: 0,
    hoverStartPoint: null,
    cooldownUntil: 0,

    // for stability check
    trail: [],
    trailMax: 10,

    // auto dwell data
    clickTimes: Storage.get("clickTimes", []), // stores dwell durations (ms)
    lastMedian: Storage.get("lastMedian", null),

    // content progress
    progress: Storage.get("progress", {
      lessons: {} // id -> { pagesDone, quizDone, score }
    }),

    // lesson state
    currentLesson: null,
    pageIndex: 0,

    // quiz state
    qIndex: 0,
    qChosen: null,
    qCorrect: 0,

    // game
    gameRunning: false,
    score: 0,
    timeLeft: 30,
    gameTimer: null
  };

  // ---------- UI refs ----------
  const gazePointer = $("#gazePointer");
  const camPill = $("#camPill");
  const calPill = $("#calPill");
  const dwellPill = $("#dwellPill");
  const pauseBtn = $("#pauseBtn");
  const recalBtn = $("#recalBtn");

  // ---------- Status pills ----------
  function renderStatus(){
    camPill.textContent = `Камера: ${S.gazeEnabled ? (S.gazePaused ? "пауза" : "ON") : "OFF"}`;
    camPill.style.borderColor = S.gazeEnabled ? (S.gazePaused ? "rgba(255,255,255,.14)" : "rgba(61,220,151,.35)") : "rgba(255,107,107,.35)";
    calPill.textContent = `Калібровка: ${S.calibrated ? "OK" : "ні"}`;
    dwellPill.textContent = `Dwell: ${S.dwellMs}мс`;
  }

  // ---------- WebGazer init ----------
  async function startWebGazer(){
    if(!window.webgazer){
      alert("WebGazer не завантажився. Перевірте інтернет/доступ до webgazer.cs.brown.edu або підключіть бібліотеку локально.");
      return;
    }

    // Restore preferences
    webgazer.saveDataAcrossSessions(true);
    webgazer.applyKalmanFilter(true);
    webgazer.showVideo(S.debug);
    webgazer.showFaceOverlay(false);
    webgazer.showFaceFeedbackBox(S.debug);
    webgazer.showPredictionPoints(S.debug);

    // Main gaze callback
    webgazer.setGazeListener(function(data, elapsed){
      if(!data){
        S.gaze.valid = false;
        return;
      }
      S.gaze.valid = true;
      S.gaze.t = elapsed || now();

      // Smooth with EMA for UI interactions
      const ax = S.emaAlpha;
      S.gazeEMA.x = S.gazeEMA.x + ax * (data.x - S.gazeEMA.x);
      S.gazeEMA.y = S.gazeEMA.y + ax * (data.y - S.gazeEMA.y);

      S.gaze.x = S.gazeEMA.x;
      S.gaze.y = S.gazeEMA.y;

      // maintain trail for stability
      S.trail.push({x:S.gaze.x, y:S.gaze.y});
      if(S.trail.length > S.trailMax) S.trail.shift();
    });

    await webgazer.begin();
    S.gazeEnabled = true;
    S.gazePaused = false;
    renderStatus();
  }

  function stopWebGazer(){
    try{
      if(window.webgazer){
        webgazer.clearGazeListener();
        webgazer.end();
      }
    }catch(e){}
    S.gazeEnabled = false;
    S.gazePaused = false;
    renderStatus();
  }

  function togglePause(){
    if(!S.gazeEnabled) return;
    S.gazePaused = !S.gazePaused;
    if(S.gazePaused){
      webgazer.pause();
      gazePointer.style.opacity = 0;
      clearHover();
      pauseBtn.textContent = "▶";
    }else{
      webgazer.resume();
      pauseBtn.textContent = "⏸";
    }
    renderStatus();
  }

  // ---------- Calibration ----------
  const calGrid = $("#calGrid");
  const btnCalDone = $("#btnCalDone");

  function calPoints(){
    // 9 points in relative coordinates
    const xs = [0.14, 0.50, 0.86];
    const ys = [0.18, 0.50, 0.82];
    const pts = [];
    let idx = 1;
    for(const y of ys){
      for(const x of xs){
        pts.push({x, y, n: idx++});
      }
    }
    return pts;
  }

  function addTrainingPoint(px, py){
    // Best effort: call recordScreenPosition if available; fallback: dispatch a click event
    try{
      if(window.webgazer && typeof webgazer.recordScreenPosition === "function"){
        webgazer.recordScreenPosition(px, py, "click");
        return true;
      }
    }catch(e){}
    try{
      const evt = new MouseEvent("click", {clientX: px, clientY: py, bubbles:true, cancelable:true});
      window.dispatchEvent(evt);
      return true;
    }catch(e){}
    return false;
  }

  function buildCalibrationUI(){
    calGrid.innerHTML = "";
    const rect = calGrid.getBoundingClientRect();
    const pts = calPoints();

    pts.forEach((p, i)=>{
      const dot = document.createElement("button");
      dot.className = "calDot";
      dot.type = "button";
      dot.dataset.gaze = "true";
      dot.dataset.cal = "true";
      dot.dataset.done = "false";
      dot.dataset.idx = String(i);
      dot.innerHTML = `<span>${p.n}</span><div class="dwellOverlay"></div>`;
      dot.style.left = `calc(${p.x*100}% - 37px)`;
      dot.style.top  = `calc(${p.y*100}% - 37px)`;
      calGrid.appendChild(dot);
    });

    btnCalDone.disabled = true;
    S.calibrated = false;
    renderStatus();
  }

  function clearCalibrationModel(){
    try{
      if(window.webgazer) webgazer.clearData();
    }catch(e){}
    // also clear our progress ring states
    $$(".calDot").forEach(d=>{
      d.classList.remove("done");
      d.dataset.done = "false";
    });
    btnCalDone.disabled = true;
    S.calibrated = false;
    renderStatus();
  }

  function finishCalibration(){
    // In WebGazer, calibration improves with more interactions; we mark calibrated for UX.
    S.calibrated = true;
    Storage.set("calibrated", true);
    renderStatus();
    setScreen("#screen-home");
    renderProgress();
  }

  function markCalDoneIfAll(){
    const allDone = $$(".calDot").every(d => d.dataset.done === "true");
    if(allDone){
      btnCalDone.disabled = false;
      S.calibrated = true;
      renderStatus();
      toast("Калібровка зібрана ✅", 1300);
    }
  }

  // ---------- Dwell-click engine ----------
  function clearHover(){
    if(S.hoverTarget){
      S.hoverTarget.classList.remove("gazeFocus");
      const ov = S.hoverTarget.querySelector(".dwellOverlay");
      if(ov) ov.classList.remove("active");
      S.hoverTarget.style.removeProperty("--dwell-rot");
    }
    S.hoverTarget = null;
    S.hoverSince = 0;
    S.hoverStartPoint = null;
  }

  function getGazeTarget(x,y){
    let el = document.elementFromPoint(x, y);
    if(!el) return null;
    // Ignore gaze pointer itself
    if(el.id === "gazePointer") return null;
    // Walk up to a gaze-enabled element
    while(el && el !== document.body){
      if(el.dataset && el.dataset.gaze === "true" && !el.disabled) return el;
      el = el.parentElement;
    }
    return null;
  }

  function trailStd(){
    const t = S.trail;
    if(t.length < 4) return {sx:999, sy:999};
    const mx = t.reduce((a,p)=>a+p.x,0)/t.length;
    const my = t.reduce((a,p)=>a+p.y,0)/t.length;
    const vx = t.reduce((a,p)=>a+(p.x-mx)*(p.x-mx),0)/t.length;
    const vy = t.reduce((a,p)=>a+(p.y-my)*(p.y-my),0)/t.length;
    return {sx: Math.sqrt(vx), sy: Math.sqrt(vy)};
  }

  function isStable(){
    if(!S.stableRequired) return true;
    const {sx, sy} = trailStd();
    return (sx <= S.stablePx && sy <= S.stablePx);
  }

  function clickTarget(el){
    if(!el) return;
    // cooldown to avoid double fires
    const t = now();
    if(t < S.cooldownUntil) return;
    S.cooldownUntil = t + 650;

    // measure dwell duration for auto-adapt
    const dwellDur = t - S.hoverSince;
    if(dwellDur > 0 && dwellDur < 4000){
      S.clickTimes.push(Math.round(dwellDur));
      if(S.clickTimes.length > 60) S.clickTimes.shift();
      Storage.set("clickTimes", S.clickTimes);
      const m = median(S.clickTimes);
      S.lastMedian = m;
      Storage.set("lastMedian", m);

      if(S.autoDwell && m){
        const newDwell = clamp(Math.round(0.8*S.dwellMs + 0.2*(m*1.10)), 500, 2000);
        S.dwellMs = newDwell;
        Storage.set("dwellMs", S.dwellMs);
        syncSettingsUI();
      }
    }

    // perform click
    try{ el.click(); }catch(e){}
  }

  function stepDwell(){
    if(!S.gazeEnabled || S.gazePaused) return;

    // pointer
    if(S.gaze.valid){
      gazePointer.style.opacity = 1;
      const x = clamp(S.gaze.x, 0, window.innerWidth);
      const y = clamp(S.gaze.y, 0, window.innerHeight);
      gazePointer.style.left = x + "px";
      gazePointer.style.top  = y + "px";
    }else{
      gazePointer.style.opacity = 0;
      clearHover();
      return;
    }

    const t = now();
    if(t < S.cooldownUntil) return;

    const target = getGazeTarget(S.gaze.x, S.gaze.y);

    if(target !== S.hoverTarget){
      clearHover();
      if(target){
        S.hoverTarget = target;
        S.hoverTarget.classList.add("gazeFocus");
        S.hoverSince = t;
        S.hoverStartPoint = {x:S.gaze.x, y:S.gaze.y};
        // ensure overlay exists
        let ov = target.querySelector(".dwellOverlay");
        if(!ov){
          ov = document.createElement("div");
          ov.className = "dwellOverlay";
          target.appendChild(ov);
        }
        ov.classList.add("active");
      }
      return;
    }

    if(!target) return;

    // stability gate
    const stable = isStable();
    const ov = target.querySelector(".dwellOverlay");
    if(ov){
      if(!stable){
        // show subtle feedback: keep outline, reset dwell progress slowly
        S.hoverSince = t; // reset dwell if unstable
        target.style.setProperty("--dwell-rot", "0deg");
        return;
      }
      const prog = clamp((t - S.hoverSince) / S.dwellMs, 0, 1);
      target.style.setProperty("--dwell-rot", `${prog*360}deg`);
      // In addition, we can pulse overlay by toggling opacity in CSS; kept minimal
      ov.style.opacity = String(0.25 + 0.55*prog);
      if(prog >= 1){
        // Special handling: calibration dots -> add multiple samples
        if(target.dataset && target.dataset.cal === "true" && target.dataset.done === "false"){
          const r = target.getBoundingClientRect();
          const cx = Math.round(r.left + r.width/2);
          const cy = Math.round(r.top + r.height/2);
          // add several samples to regression
          for(let i=0;i<6;i++){
            addTrainingPoint(cx, cy);
          }
          target.dataset.done = "true";
          target.classList.add("done");
          toast(`Точка ${target.textContent.trim()} ✅`, 800);
          markCalDoneIfAll();
          // small cooldown
          S.cooldownUntil = t + 450;
          clearHover();
          return;
        }

        clickTarget(target);
        clearHover();
      }
    }
  }

  function animationLoop(){
    try{ stepDwell(); }catch(e){}
    requestAnimationFrame(animationLoop);
  }

  // ---------- Lessons ----------
  const lessonsList = $("#lessonsList");
  const lessonTitle = $("#lessonTitle");
  const lessonBody = $("#lessonBody");
  const pageDots = $("#pageDots");
  const lessonKicker = $("#lessonKicker");

  function renderLessonsList(){
    lessonsList.innerHTML = "";
    window.LESSONS.forEach(lesson=>{
      const pr = S.progress.lessons[lesson.id] || {};
      const pagesDone = pr.pagesDone || 0;
      const quizDone = pr.quizDone || false;
      const score = pr.score ?? null;

      const item = document.createElement("div");
      item.className = "lessonItem";
      item.innerHTML = `
        <div class="left">
          <div class="title">${lesson.title}</div>
          <div class="meta">Рівень: ${lesson.level} • Сторінок: ${lesson.pages.length} • Квіз: ${lesson.quiz.length} пит.</div>
          <div class="meta">Прогрес: стор. ${pagesDone}/${lesson.pages.length} ${quizDone ? "• квіз ✅" : ""} ${score!==null ? `• ${score}%` : ""}</div>
        </div>
        <div class="right">
          <button class="primary big" data-gaze="true" data-open="${lesson.id}">Відкрити</button>
        </div>
      `;
      lessonsList.appendChild(item);
    });

    // attach open handlers
    $$("[data-open]").forEach(btn=>{
      btn.addEventListener("click", ()=>{
        const id = btn.dataset.open;
        openLesson(id);
      });
    });
  }

  function openLesson(id){
    const lesson = window.LESSONS.find(l=>l.id===id);
    if(!lesson) return;
    S.currentLesson = lesson;
    S.pageIndex = 0;
    lessonKicker.textContent = `Урок • ${lesson.level}`;
    lessonTitle.textContent = lesson.title;
    setScreen("#screen-lesson");
    renderLessonPage();
  }

  function renderLessonPage(){
    const l = S.currentLesson;
    if(!l) return;
    const page = l.pages[S.pageIndex];
    lessonBody.innerHTML = page.html;

    // dots
    pageDots.innerHTML = "";
    for(let i=0;i<l.pages.length;i++){
      const d = document.createElement("div");
      d.className = "dot" + (i===S.pageIndex ? " active" : "");
      pageDots.appendChild(d);
    }

    // mark progress
    const pr = S.progress.lessons[l.id] || {pagesDone:0, quizDone:false, score:null};
    pr.pagesDone = Math.max(pr.pagesDone||0, S.pageIndex+1);
    S.progress.lessons[l.id] = pr;
    Storage.set("progress", S.progress);
    renderProgress();

    $("#prevPage").disabled = (S.pageIndex === 0);
    $("#nextPage").textContent = (S.pageIndex === l.pages.length-1) ? "Фініш →" : "Далі →";
  }

  function renderProgress(){
    const total = window.LESSONS.length;
    const done = window.LESSONS.filter(l => (S.progress.lessons[l.id]||{}).quizDone).length;
    $("#progressText").textContent = `Квізи пройдено: ${done}/${total}`;
  }

  // ---------- Quiz ----------
  function startQuiz(){
    const l = S.currentLesson;
    if(!l) return;
    S.qIndex = 0;
    S.qCorrect = 0;
    S.qChosen = null;
    $("#quizTitle").textContent = l.title;
    setScreen("#screen-quiz");
    renderQuizQ();
  }

  function renderQuizQ(){
    const l = S.currentLesson;
    const q = l.quiz[S.qIndex];
    $("#quizQ").textContent = q.q;
    $("#quizMeta").textContent = `Питання ${S.qIndex+1}/${l.quiz.length}`;
    $("#quizNext").disabled = true;
    S.qChosen = null;

    const opts = $("#quizOpts");
    opts.innerHTML = "";
    q.opts.forEach((txt, idx)=>{
      const b = document.createElement("button");
      b.className = "opt big";
      b.dataset.gaze = "true";
      b.textContent = txt;
      b.addEventListener("click", ()=>{
        if(S.qChosen !== null) return;
        S.qChosen = idx;
        const correct = (idx === q.a);
        if(correct){
          b.classList.add("good");
          S.qCorrect += 1;
          toast("Правильно ✅", 900);
        }else{
          b.classList.add("bad");
          // mark correct too
          opts.querySelectorAll("button").forEach((bb, j)=>{
            if(j===q.a) bb.classList.add("good");
          });
          toast("Є помилка. Спробуй далі 🙂", 1100);
        }
        $("#quizNext").disabled = false;
      });
      opts.appendChild(b);
    });
  }

  function quizNext(){
    const l = S.currentLesson;
    if(S.qIndex < l.quiz.length-1){
      S.qIndex += 1;
      renderQuizQ();
      return;
    }
    // finish
    const pct = Math.round((S.qCorrect / l.quiz.length) * 100);
    const pr = S.progress.lessons[l.id] || {pagesDone:0, quizDone:false, score:null};
    pr.quizDone = true;
    pr.score = pct;
    S.progress.lessons[l.id] = pr;
    Storage.set("progress", S.progress);
    renderProgress();
    toast(`Квіз завершено: ${pct}% 🎉`, 1600);
    setTimeout(()=> setScreen("#screen-lesson"), 250);
  }

  // ---------- Game ----------
  const arena = $("#arena");
  const target = $("#target");
  const scoreEl = $("#score");
  const timeEl = $("#timeLeft");

  function randPos(){
    const r = arena.getBoundingClientRect();
    const size = 92;
    const pad = 12;
    const x = Math.floor(pad + Math.random() * (r.width - size - pad*2));
    const y = Math.floor(pad + Math.random() * (r.height - size - pad*2));
    return {x,y};
  }

  function placeTarget(){
    const {x,y} = randPos();
    target.style.left = x + "px";
    target.style.top  = y + "px";
  }

  function startGame(){
    if(S.gameRunning) return;
    S.gameRunning = true;
    S.score = 0;
    S.timeLeft = 30;
    scoreEl.textContent = "0";
    timeEl.textContent = String(S.timeLeft);
    placeTarget();

    clearInterval(S.gameTimer);
    S.gameTimer = setInterval(()=>{
      S.timeLeft -= 1;
      timeEl.textContent = String(S.timeLeft);
      if(S.timeLeft <= 0){
        endGame();
      }
    }, 1000);
  }

  function endGame(){
    S.gameRunning = false;
    clearInterval(S.gameTimer);
    toast(`Фініш! Очки: ${S.score}`, 1800);
  }

  target.addEventListener("click", ()=>{
    if(!S.gameRunning) return;
    S.score += 1;
    scoreEl.textContent = String(S.score);
    placeTarget();
  });

  // ---------- Settings UI ----------
  function syncSettingsUI(){
    $("#dwellRange").value = String(S.dwellMs);
    $("#dwellValue").textContent = `${S.dwellMs} мс`;
    $("#stableToggle").checked = !!S.stableRequired;
    $("#stablePx").value = String(S.stablePx);
    $("#autoToggle").checked = !!S.autoDwell;
    $("#autoMedian").textContent = S.lastMedian ? `${S.lastMedian} мс` : "—";
    $("#debugToggle").checked = !!S.debug;

    Storage.set("dwellMs", S.dwellMs);
    Storage.set("stableRequired", S.stableRequired);
    Storage.set("stablePx", S.stablePx);
    Storage.set("autoDwell", S.autoDwell);
    Storage.set("debug", S.debug);
    renderStatus();
  }

  // ---------- Event wiring ----------
  function wire(){
    renderStatus();
    syncSettingsUI();

    // Consent
    $("#btnConsent").addEventListener("click", async ()=>{
      await startWebGazer();
      setScreen("#screen-calibration");
      buildCalibrationUI();
    });

    $("#btnDemoNoCam").addEventListener("click", ()=>{
      // No camera mode: still allow mouse, hide gaze pointer
      stopWebGazer();
      setScreen("#screen-home");
      renderLessonsList();
      renderProgress();
      toast("Демо режим без камери", 1200);
    });

    // Calibration buttons
    $("#btnCalReset").addEventListener("click", ()=>{
      clearCalibrationModel();
      buildCalibrationUI();
    });
    $("#btnCalSkip").addEventListener("click", ()=>{
      S.calibrated = true;
      renderStatus();
      setScreen("#screen-home");
      renderLessonsList();
      renderProgress();
    });
    $("#btnCalDone").addEventListener("click", finishCalibration);

    // Topbar controls
    pauseBtn.addEventListener("click", togglePause);
    recalBtn.addEventListener("click", ()=>{
      if(!S.gazeEnabled){
        setScreen("#screen-calibration");
        buildCalibrationUI();
        return;
      }
      try{ webgazer.clearData(); }catch(e){}
      setScreen("#screen-calibration");
      buildCalibrationUI();
      toast("Повторна калібровка", 1000);
    });

    // Menu nav
    $("#goLessons").addEventListener("click", ()=>{
      renderLessonsList();
      setScreen("#screen-lessons");
    });
    $("#goGame").addEventListener("click", ()=>{
      setScreen("#screen-game");
      placeTarget();
    });
    $("#goSettings").addEventListener("click", ()=>{
      setScreen("#screen-settings");
      syncSettingsUI();
    });

    $("#backHome1").addEventListener("click", ()=> setScreen("#screen-home"));
    $("#backHome2").addEventListener("click", ()=> setScreen("#screen-home"));
    $("#backHome3").addEventListener("click", ()=> setScreen("#screen-home"));

    // Lesson player
    $("#exitLesson").addEventListener("click", ()=> setScreen("#screen-lessons"));
    $("#prevPage").addEventListener("click", ()=>{
      S.pageIndex = Math.max(0, S.pageIndex-1);
      renderLessonPage();
    });
    $("#nextPage").addEventListener("click", ()=>{
      const l = S.currentLesson;
      if(!l) return;
      if(S.pageIndex < l.pages.length-1){
        S.pageIndex += 1;
        renderLessonPage();
      }else{
        // finished pages -> start quiz
        toast("Сторінки пройдено. Можна перейти до квізу 🧠", 1400);
      }
    });
    $("#startQuiz").addEventListener("click", startQuiz);

    // Quiz
    $("#exitQuiz").addEventListener("click", ()=> setScreen("#screen-lesson"));
    $("#quizNext").addEventListener("click", quizNext);

    // Game
    $("#startGame").addEventListener("click", startGame);

    // Settings
    $("#dwellRange").addEventListener("input", (e)=>{
      S.dwellMs = Number(e.target.value);
      syncSettingsUI();
    });
    $("#dwellReset").addEventListener("click", ()=>{
      S.dwellMs = 1000;
      syncSettingsUI();
    });

    $("#stableToggle").addEventListener("change", (e)=>{
      S.stableRequired = e.target.checked;
      syncSettingsUI();
    });
    $("#stablePx").addEventListener("change", (e)=>{
      S.stablePx = clamp(Number(e.target.value)||35, 10, 80);
      syncSettingsUI();
    });

    $("#autoToggle").addEventListener("change", (e)=>{
      S.autoDwell = e.target.checked;
      syncSettingsUI();
    });
    $("#autoClear").addEventListener("click", ()=>{
      S.clickTimes = [];
      S.lastMedian = null;
      Storage.set("clickTimes", []);
      Storage.set("lastMedian", null);
      syncSettingsUI();
      toast("Статистика очищена", 900);
    });

    $("#debugToggle").addEventListener("change", (e)=>{
      S.debug = e.target.checked;
      syncSettingsUI();
      if(S.gazeEnabled){
        webgazer.showVideo(S.debug);
        webgazer.showFaceFeedbackBox(S.debug);
        webgazer.showPredictionPoints(S.debug);
      }
    });

    $("#btnRestartGaze").addEventListener("click", async ()=>{
      if(!window.webgazer){
        toast("WebGazer не доступний", 1000);
        return;
      }
      try{
        webgazer.end();
      }catch(e){}
      await startWebGazer();
      toast("Gaze перезапущено", 900);
    });

    // Re-render lists after returning home
    $("#screen-home").addEventListener("click", ()=> {
      // no-op; reserved
    });

    // Initial render
    renderLessonsList();
    renderProgress();
  }

  // ---------- Boot ----------
  window.addEventListener("load", ()=>{
    wire();
    requestAnimationFrame(animationLoop);
    renderStatus();
  });

})();
