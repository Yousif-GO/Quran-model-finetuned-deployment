(function() {
  const $ = (id) => document.getElementById(id);
  const statusEl = $("status");
  const startBtn = $("startBtn");
  const stopBtn = $("stopBtn");
  
  let stopRequested = false;
  let mediaStream = null;
  let audioContext = null;
  
  function setStatus(html) { statusEl.innerHTML = html; }
  
  function isReadingMode() {
    try { return document.body.classList.contains("reading-mode"); } catch { return false; }
  }
  
  // In reading mode, suppress verbose status text to maximize page space
  const originalSetStatus = setStatus;
  setStatus = function(html) {
    if (isReadingMode()) return;
    originalSetStatus(html);
  };
  
  // Reusable reference audio element (iOS-friendly)
  let refAudioEl = null;
  // Track matched words for progressive highlighting
  let matchedWordIndices = new Set();
  // Cache for Madina DB (for page lookup)
  let madinaDbPromise = null;
  let lastHighlightedEls = [];
  let revealedAyahSelectors = new Set();
  let currentPageRendered = null;
  let renderTick = 0;
  let globalManualStop = null;
  
  function updateFlowLights(state, scorePct) {
    try {
      const wrap = document.getElementById("flowLights");
      if (!wrap) return;
      const green = wrap.querySelector(".green");
      const yellow = wrap.querySelector(".yellow");
      const red = wrap.querySelector(".red");
      const label = document.getElementById("flowLabel");
      const sendBtn = document.getElementById("sendNowGlobal");
      [green, yellow, red].forEach(el => el && el.classList.remove("on"));
      let text = "Ready";
      if (state === "record" && green) { green.classList.add("on"); text = "Recording"; }
      else if (state === "processing" && yellow) { yellow.classList.add("on"); text = "Processing"; }
      else if (state === "listen" && red) { red.classList.add("on"); text = "Listen"; }
      else if (state === "score-good") { if (green) green.classList.add("on"); text = `Good job${scorePct ? ` — ${scorePct}%` : "!"}`; }
      else if (state === "score-repeat") { if (red) red.classList.add("on"); text = `Try again${scorePct ? ` — ${scorePct}%` : ""}`; }
      if (label) label.textContent = text;
      if (sendBtn) {
        // Show send button only during recording when manual stop is available
        sendBtn.style.display = (state === "record" && typeof globalManualStop === "function") ? "inline-block" : "none";
      }
    } catch {}
  }
  
  function fitMadinaPageToViewport() {
    try {
      const wrap = document.getElementById("madinaPageWrap");
      const scaleEl = document.getElementById("madinaPageScale");
      const pageEl = document.getElementById("madinaPage");
      if (!wrap || !scaleEl || !pageEl) return;
      // Reset scale to measure natural size
      scaleEl.style.transform = "scale(1)";
      // Force a reflow to get updated measurements
      const wrapRect = wrap.getBoundingClientRect();
      const pageRect = pageEl.getBoundingClientRect();
      if (pageRect.height <= 0 || pageRect.width <= 0) return;
      const pad = 8; // some breathing room
      const maxH = Math.max(0, wrapRect.height - pad);
      const maxW = Math.max(0, wrapRect.width - pad);
      const scale = Math.max(0.5, Math.min(maxH / pageRect.height, maxW / pageRect.width));
      scaleEl.style.transform = `scale(${scale})`;
    } catch {}
  }
  
  window.addEventListener("resize", () => {
    fitMadinaPageToViewport();
  });
  
  function isMemorizeMode() {
    try {
      const modeEl = document.getElementById("modeSelect");
      return modeEl && modeEl.value === "test";
    } catch { return false; }
  }
  
  function clearMemorizeMask() {
    try {
      const comp = document.getElementById("madinaPage");
      if (!comp) return;
      comp.querySelectorAll(".quran-madina-html-part.ink-invisible").forEach(el => {
        el.classList.remove("ink-invisible");
      });
    } catch {}
  }
  
  function applyMemorizeMask() {
    const comp = document.getElementById("madinaPage");
    if (!comp) return;
    // Hide all parts
    comp.querySelectorAll(".quran-madina-html-part").forEach(el => {
      el.classList.add("ink-invisible");
    });
    // Re-reveal previously revealed ayahs on this page
    revealedAyahSelectors.forEach((sel) => {
      comp.querySelectorAll(sel).forEach(el => el.classList.remove("ink-invisible"));
    });
  }
  
  function revealAyah(surah, ayah) {
    const sel = `.quran-madina-html-${zeroPad(surah,3)}-${zeroPad(ayah,3)}`;
    revealedAyahSelectors.add(sel);
    const comp = document.getElementById("madinaPage");
    if (!comp) return;
    comp.querySelectorAll(sel).forEach(el => el.classList.remove("ink-invisible"));
  }
  
  function zeroPad(num, places) {
    return String(num).padStart(3, "0");
  }
  
  function loadMadinaDb() {
    if (madinaDbPromise) return madinaDbPromise;
    const url = "https://www.unpkg.com/quran-madina-html/assets/db/Madina05-me_quran-16px.json";
    madinaDbPromise = fetch(url).then(r => r.json());
    return madinaDbPromise;
  }
  
  async function getPageForAyah(surah, ayah) {
    try {
      const db = await loadMadinaDb();
      // JSON has: [0]=sura title, [1]=basmala, so real ayah N -> index N+1
      const idx = Math.max(0, (ayah + 1));
      const suraObj = db.suras[surah - 1];
      if (!suraObj) return null;
      const ayaObj = suraObj.ayas[idx];
      return ayaObj ? ayaObj.p : null;
    } catch {
      return null;
    }
  }
  
  function highlightAyahOnPage(surah, ayah) {
    try {
      const comp = document.getElementById("madinaPage");
      if (!comp) return;
      // Remove previous highlight
      if (Array.isArray(lastHighlightedEls) && lastHighlightedEls.length) {
        lastHighlightedEls.forEach((el) => { try { el.classList.remove("ayah-highlight"); } catch {} });
        lastHighlightedEls = [];
      }
      const sel = `.quran-madina-html-${zeroPad(surah,3)}-${zeroPad(ayah,3)}`;
      // Try a few times to wait for render
      let tries = 0;
      const tryApply = () => {
        const els = comp.querySelectorAll(sel);
        if (els && els.length) {
          els.forEach((el) => el.classList.add("ayah-highlight"));
          lastHighlightedEls = Array.from(els);
        } else if (tries < 20) {
          tries += 1;
          setTimeout(tryApply, 50);
        }
      };
      tryApply();
      // Update small meta label
      const meta = document.getElementById("madinaPageMeta");
      if (meta) meta.textContent = `Surah ${surah}, Ayah ${ayah}`;
    } catch {}
  }
  
  async function renderMadinaPageForAyah(surah, ayah) {
    let comp = document.getElementById("madinaPage");
    if (!comp) return;
    const page = await getPageForAyah(surah, ayah);
    if (!page) return;
    // Only trigger a re-render when page changes
    let didReRender = false;
    if (String(page) !== String(currentPageRendered)) {
      currentPageRendered = String(page);
      // Replace the component entirely to avoid any residual/duplicate DOM
      try {
        const parent = comp.parentElement;
        if (parent) {
          const fresh = document.createElement("quran-madina-html");
          fresh.id = "madinaPage";
          parent.replaceChild(fresh, comp);
          comp = fresh;
        } else {
          // fallback: hard clear
          comp.innerHTML = "";
        }
        lastHighlightedEls = [];
      } catch {}
      // Force page render mode on the fresh element
      try { comp.removeAttribute("sura"); } catch {}
      try { comp.removeAttribute("aya"); } catch {}
      try { comp.removeAttribute("page_param"); } catch {}
      comp.setAttribute("page", String(page));
      didReRender = true;
    }
    // Highlight current ayah once rendered
    highlightAyahOnPage(surah, ayah);
    // Apply or clear memorize mask after render
    // If no re-render happened (same page), we can apply immediately
    if (!didReRender) {
      // Refit on same page too to handle rotations/resizes
      setTimeout(fitMadinaPageToViewport, 0);
      if (isMemorizeMode()) applyMemorizeMask();
      else clearMemorizeMask();
      return;
    }
    // If re-render happened, wait for DOM content of the component
    const myTick = ++renderTick;
    let tries = 0;
    const afterRender = () => {
      if (myTick !== renderTick) return; // stale
      if (tries++ > 20) return;
      const anyPart = comp.querySelector(".quran-madina-html-part");
      if (!anyPart) {
        setTimeout(afterRender, 50);
        return;
      }
      fitMadinaPageToViewport();
      if (isMemorizeMode()) applyMemorizeMask();
      else clearMemorizeMask();
    };
    afterRender();
  }
  
  // Surah names (value = surah number)
  const SURAH_LIST = [
    { n: 1, en: "Al-Fatihah", ar: "الفاتحة" },
    // { n: 2, en: "Al-Baqarah", ar: "البقرة" },
    // { n: 3, en: "Ali 'Imran", ar: "آل عمران" },
    // { n: 4, en: "An-Nisa'", ar: "النساء" },
    // { n: 5, en: "Al-Ma'idah", ar: "المائدة" },
    // { n: 6, en: "Al-An'am", ar: "الأنعام" },
    // { n: 7, en: "Al-A'raf", ar: "الأعراف" },
    // { n: 8, en: "Al-Anfal", ar: "الأنفال" },
    // { n: 9, en: "At-Tawbah", ar: "التوبة" },
    // { n: 10, en: "Yunus", ar: "يونس" },
    // { n: 11, en: "Hud", ar: "هود" },
    // { n: 12, en: "Yusuf", ar: "يوسف" },
    // { n: 13, en: "Ar-Ra'd", ar: "الرعد" },
    // { n: 14, en: "Ibrahim", ar: "إبراهيم" },
    // { n: 15, en: "Al-Hijr", ar: "الحجر" },
    // { n: 16, en: "An-Nahl", ar: "النحل" },
    // { n: 17, en: "Al-Isra'", ar: "الإسراء" },
    // { n: 18, en: "Al-Kahf", ar: "الكهف" },
    // { n: 19, en: "Maryam", ar: "مريم" },
    // { n: 20, en: "Ta-Ha", ar: "طه" },
    // { n: 21, en: "Al-Anbiya'", ar: "الأنبياء" },
    // { n: 22, en: "Al-Hajj", ar: "الحج" },
    // { n: 23, en: "Al-Mu'minun", ar: "المؤمنون" },
    // { n: 24, en: "An-Nur", ar: "النور" },
    // { n: 25, en: "Al-Furqan", ar: "الفرقان" },
    // { n: 26, en: "Ash-Shu'ara", ar: "الشعراء" },
    // { n: 27, en: "An-Naml", ar: "النمل" },
    // { n: 28, en: "Al-Qasas", ar: "القصص" },
    // { n: 29, en: "Al-'Ankabut", ar: "العنكبوت" },
    // { n: 30, en: "Ar-Rum", ar: "الروم" },
    // { n: 31, en: "Luqman", ar: "لقمان" },
    // { n: 32, en: "As-Sajdah", ar: "السجدة" },
    // { n: 33, en: "Al-Ahzab", ar: "الأحزاب" },
    // { n: 34, en: "Saba'", ar: "سبإ" },
    // { n: 35, en: "Fatir", ar: "فاطر" },
    { n: 36, en: "Ya-Sin", ar: "يس" },
    { n: 37, en: "As-Saffat", ar: "الصافات" },
    { n: 38, en: "Sad", ar: "ص" },
    { n: 39, en: "Az-Zumar", ar: "الزمر" },
    { n: 40, en: "Ghafir", ar: "غافر" },
    { n: 41, en: "Fussilat", ar: "فصلت" },
    { n: 42, en: "Ash-Shura", ar: "الشورى" },
    { n: 43, en: "Az-Zukhruf", ar: "الزخرف" },
    { n: 44, en: "Ad-Dukhan", ar: "الدخان" },
    { n: 45, en: "Al-Jathiyah", ar: "الجاثية" },
    { n: 46, en: "Al-Ahqaf", ar: "الأحقاف" },
    { n: 47, en: "Muhammad", ar: "محمد" },
    { n: 48, en: "Al-Fath", ar: "الفتح" },
    { n: 49, en: "Al-Hujurat", ar: "الحجرات" },
    { n: 50, en: "Qaf", ar: "ق" },
    { n: 51, en: "Adh-Dhariyat", ar: "الذاريات" },
    { n: 52, en: "At-Tur", ar: "الطور" },
    { n: 53, en: "An-Najm", ar: "النجم" },
    { n: 54, en: "Al-Qamar", ar: "القمر" },
    { n: 55, en: "Ar-Rahman", ar: "الرحمن" },
    { n: 56, en: "Al-Waqi'ah", ar: "الواقعة" },
    { n: 57, en: "Al-Hadid", ar: "الحديد" },
    { n: 58, en: "Al-Mujadila", ar: "المجادلة" },
    { n: 59, en: "Al-Hashr", ar: "الحشر" },
    { n: 60, en: "Al-Mumtahanah", ar: "الممتحنة" },
    { n: 61, en: "As-Saff", ar: "الصف" },
    { n: 62, en: "Al-Jumu'ah", ar: "الجمعة" },
    { n: 63, en: "Al-Munafiqun", ar: "المنافقون" },
    { n: 64, en: "At-Taghabun", ar: "التغابن" },
    { n: 65, en: "At-Talaq", ar: "الطلاق" },
    { n: 66, en: "At-Tahrim", ar: "التحريم" },
    { n: 67, en: "Al-Mulk", ar: "الملك" },
    { n: 68, en: "Al-Qalam", ar: "القلم" },
    { n: 69, en: "Al-Haqqah", ar: "الحاقة" },
    { n: 70, en: "Al-Ma'arij", ar: "المعارج" },
    { n: 71, en: "Nuh", ar: "نوح" },
    { n: 72, en: "Al-Jinn", ar: "الجن" },
    { n: 73, en: "Al-Muzzammil", ar: "المزمل" },
    { n: 74, en: "Al-Muddaththir", ar: "المدثر" },
    { n: 75, en: "Al-Qiyamah", ar: "القيامة" },
    { n: 76, en: "Al-Insan", ar: "الإنسان" },
    { n: 77, en: "Al-Mursalat", ar: "المرسلات" },
    { n: 78, en: "An-Naba'", ar: "النبأ" },
    { n: 79, en: "An-Nazi'at", ar: "النازعات" },
    { n: 80, en: "'Abasa", ar: "عبس" },
    { n: 81, en: "At-Takwir", ar: "التكوير" },
    { n: 82, en: "Al-Infitar", ar: "الإنفطار" },
    { n: 83, en: "Al-Mutaffifin", ar: "المطففين" },
    { n: 84, en: "Al-Inshiqaq", ar: "الانشقاق" },
    { n: 85, en: "Al-Buruj", ar: "البروج" },
    { n: 86, en: "At-Tariq", ar: "الطارق" },
    { n: 87, en: "Al-A'la", ar: "الأعلى" },
    { n: 88, en: "Al-Ghashiyah", ar: "الغاشية" },
    { n: 89, en: "Al-Fajr", ar: "الفجر" },
    { n: 90, en: "Al-Balad", ar: "البلد" },
    { n: 91, en: "Ash-Shams", ar: "الشمس" },
    { n: 92, en: "Al-Layl", ar: "الليل" },
    { n: 93, en: "Ad-Duha", ar: "الضحى" },
    { n: 94, en: "Ash-Sharh", ar: "الشرح" },
    { n: 95, en: "At-Tin", ar: "التين" },
    { n: 96, en: "Al-'Alaq", ar: "العلق" },
    { n: 97, en: "Al-Qadr", ar: "القدر" },
    { n: 98, en: "Al-Bayyinah", ar: "البينة" },
    { n: 99, en: "Az-Zalzalah", ar: "الزلزلة" },
    { n: 100, en: "Al-'Adiyat", ar: "العاديات" },
    { n: 101, en: "Al-Qari'ah", ar: "القارعة" },
    { n: 102, en: "At-Takathur", ar: "التكاثر" },
    { n: 103, en: "Al-'Asr", ar: "العصر" },
    { n: 104, en: "Al-Humazah", ar: "الهمزة" },
    { n: 105, en: "Al-Fil", ar: "الفيل" },
    { n: 106, en: "Quraysh", ar: "قريش" },
    { n: 107, en: "Al-Ma'un", ar: "الماعون" },
    { n: 108, en: "Al-Kawthar", ar: "الكوثر" },
    { n: 109, en: "Al-Kafirun", ar: "الكافرون" },
    { n: 110, en: "An-Nasr", ar: "النصر" },
    { n: 111, en: "Al-Masad", ar: "المسد" },
    { n: 112, en: "Al-Ikhlas", ar: "الإخلاص" },
    { n: 113, en: "Al-Falaq", ar: "الفلق" },
    { n: 114, en: "An-Nas", ar: "الناس" }
  ];
  
  // Add data usage notice footer
  (function addDataNotice() {
    try {
      // Mode selection UI
      const modeCard = document.createElement("div");
      modeCard.className = "card";
      modeCard.style.marginTop = "12px";
      const modeHtml = `
        <div class="row">
          <div>
            <label for="modeSelect">Mode</label>
            <select id="modeSelect" style="width:100%; padding:8px 10px; border:1px solid #e2e8f0; border-radius:8px;">
              <option value="recite">Recite & Learn (audio + text)</option>
              <option value="listen">Listen & Recite (audio only)</option>
              <option value="read">Read (text only)</option>
              <option value="test">Test Memorization (no audio, no text)</option>
            </select>
          </div>
        </div>
      `;
      modeCard.innerHTML = modeHtml;
  
      // Difficulty selection UI
      const diffCard = document.createElement("div");
      diffCard.className = "card";
      diffCard.style.marginTop = "12px";
      const diffHtml = `
        <div class="row">
          <div>
            <label for="difficultySelect">Difficulty</label>
            <select id="difficultySelect" style="width:100%; padding:8px 10px; border:1px solid #e2e8f0; border-radius:8px;">
              <option value="easy" selected>Easy (70%)</option>
              <option value="medium" >Medium (80%)</option>
              <option value="professional">Professional (90%)</option>
            </select>
          </div>
        </div>
      `;
      diffCard.innerHTML = diffHtml;
  
      // Reciter selection UI
      const reciterCard = document.createElement("div");
      reciterCard.className = "card";
      reciterCard.style.marginTop = "12px";
      reciterCard.innerHTML = `
        <div class="row">
          <div>
            <label for="reciterSelect">Reciter</label>
            <select id="reciterSelect" style="width:100%; padding:8px 10px; border:1px solid #e2e8f0; border-radius:8px;">
              <option value="Hudhaify_32kbps">Hudhaify (32kbps)</option>
            </select>
          </div>
        </div>
      `;
      // Populate reciters dynamically
      fetch("/api/reciters").then(r => r.json()).then(j => {
        const sel = reciterCard.querySelector("#reciterSelect");
        if (!sel) return;
        if (j && Array.isArray(j.reciters) && j.reciters.length) {
          const current = sel.value;
          sel.innerHTML = "";
          j.reciters.forEach(name => {
            const opt = document.createElement("option");
            opt.value = name;
            opt.textContent = name.replace(/_/g, " ");
            if (name === current) opt.selected = true;
            sel.appendChild(opt);
          });
        }
      }).catch(() => {});
  
      // Playback speed UI
      const speedCard = document.createElement("div");
      speedCard.className = "card";
      speedCard.style.marginTop = "12px";
      speedCard.innerHTML = `
        <div class="row">
          <div>
            <label for="speedSelect">Playback Speed</label>
            <select id="speedSelect" style="width:100%; padding:8px 10px; border:1px solid #e2e8f0; border-radius:8px;">
              <option value="1" selected>1x</option>
              <option value="1.5">1.5x</option>
              <option value="2">2x</option>
            </select>
          </div>
        </div>
      `;
  
      // Consent toggle UI
      const consentCard = document.createElement("div");
      consentCard.className = "card";
      consentCard.style.marginTop = "12px";
      const consentHtml = `
        <div style="display:flex; align-items:center; gap:10px;">
          <input id="saveConsent" type="checkbox" checked />
          <label for="saveConsent" style="user-select:none; cursor:pointer;">
            Allow saving recordings to help train and improve the model
          </label>
        </div>
      `;
      consentCard.innerHTML = consentHtml;
      const firstCard = document.querySelector(".container .card");
      // Build a single collapsible settings panel and move cards inside it
      const settingsPanel = document.createElement("details");
      settingsPanel.id = "settingsPanel";
      settingsPanel.open = true;
      settingsPanel.className = "card";
      const summary = document.createElement("summary");
      summary.style.fontWeight = "800";
      summary.style.cursor = "pointer";
      summary.textContent = "⚙️ Settings";
      settingsPanel.appendChild(summary);
      const settingsInner = document.createElement("div");
      // Move the primary inputs card into settings
      if (firstCard && firstCard.parentElement) {
        firstCard.parentElement.insertBefore(settingsPanel, firstCard);
        settingsInner.appendChild(firstCard);
      } else {
        document.body.appendChild(settingsPanel);
      }
      settingsInner.appendChild(modeCard);
      settingsInner.appendChild(diffCard);
      settingsInner.appendChild(reciterCard);
      settingsInner.appendChild(speedCard);
      settingsInner.appendChild(consentCard);
      settingsPanel.appendChild(settingsInner);
  
      const notice = document.createElement("div");
      notice.style.marginTop = "12px";
      notice.style.fontSize = "12px";
      notice.style.color = "#374151";
      notice.style.opacity = "0.8";
      notice.style.background = "#F3F4F6";
      notice.style.border = "1px solid #E5E7EB";
      notice.style.borderRadius = "8px";
      notice.style.padding = "8px 10px";
      notice.innerText = "Note: Non-identifying information and recordings may be saved to help train and enhance the model. Thank you.";
      document.body.appendChild(notice);
    } catch {}
  })();
  
  // Replace numeric Surah input with a select of named surahs
  (function upgradeSurahInputToSelect() {
    try {
      const input = document.getElementById("surah");
      if (!input) return;
      const current = parseInt(input.value || "1", 10);
      const select = document.createElement("select");
      select.id = "surah";
      select.style.width = "100%";
      select.style.padding = "8px 10px";
      select.style.border = "1px solid #e2e8f0";
      select.style.borderRadius = "8px";
      SURAH_LIST.forEach((s) => {
        const opt = document.createElement("option");
        opt.value = String(s.n);
        opt.textContent = `${s.n}. ${s.en} (${s.ar})`;
        if (s.n === current) opt.selected = true;
        select.appendChild(opt);
      });
      input.parentElement.replaceChild(select, input);
    } catch {}
  })();
  
  async function ensureMic() {
    if (!mediaStream) {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    if (!audioContext) {
      audioContext = new AudioContext();
    }
    return { mediaStream, audioContext };
  }
  
  async function playReference(url) {
    // Ensure AudioContext is resumed (iOS Safari)
    if (audioContext && audioContext.state !== "running") {
      try { await audioContext.resume(); } catch {}
    }
    if (!refAudioEl) {
      refAudioEl = new Audio();
      refAudioEl.playsInline = true;
      refAudioEl.preload = "auto";
      refAudioEl.crossOrigin = "anonymous";
      // keep in DOM
      const holder = document.createElement("div");
      holder.style.display = "none";
      holder.appendChild(refAudioEl);
      document.body.appendChild(holder);
    }
    // Resolve desired playback rate
    let rate = 1;
    try {
      const spEl = document.getElementById("speedSelect");
      rate = spEl ? Math.max(0.5, Math.min(3, parseFloat(spEl.value) || 1)) : 1;
    } catch {}
    // Helper to apply rate reliably across browsers (esp. iOS Safari)
    const applyRate = () => {
      try {
        refAudioEl.defaultPlaybackRate = rate;
        refAudioEl.playbackRate = rate;
        if ('preservesPitch' in refAudioEl) refAudioEl.preservesPitch = true;
        if ('mozPreservesPitch' in refAudioEl) refAudioEl.mozPreservesPitch = true;
        if ('webkitPreservesPitch' in refAudioEl) refAudioEl.webkitPreservesPitch = true;
      } catch {}
    };
    applyRate();
    return new Promise((resolve, reject) => {
      // Re-apply rate at key moments (some browsers reset on src change)
      refAudioEl.onloadedmetadata = () => applyRate();
      refAudioEl.oncanplay = () => applyRate();
      refAudioEl.onplaying = () => applyRate();
      refAudioEl.onratechange = () => {
        // If rate unexpectedly resets to ~1, try to re-apply once
        if (Math.abs(refAudioEl.playbackRate - rate) > 0.01) {
          applyRate();
        }
      };
      refAudioEl.onended = () => resolve();
      refAudioEl.onerror = (e) => reject(e);
      refAudioEl.src = url;
      refAudioEl.currentTime = 0;
      // Start playback, and re-apply rate shortly after play to catch iOS behavior
      refAudioEl.play().then(() => {
        setTimeout(applyRate, 50);
      }).catch(reject);
    });
  }
  
  function createSilenceDetector(stream, ctx) {
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    function hasSpeech() {
      analyser.getByteTimeDomainData(data);
      // Simple RMS threshold
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128.0;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      return rms > 0.02; // adjust if needed
    }
    return { hasSpeech };
  }
  
  async function recordUntilSilence(maxMs = 30000, silenceMs = 1500) {
    const { mediaStream, audioContext } = await ensureMic();
    // Resume context before recording (iOS)
    if (audioContext && audioContext.state !== "running") {
      try { await audioContext.resume(); } catch {}
    }
    const detector = createSilenceDetector(mediaStream, audioContext);
    const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
  
    // 1) Wait for user to start speaking (do not record yet)
    let waitStart = performance.now();
    let speechStarted = false;
    await new Promise((resolve) => {
      function loop() {
        if (stopRequested) return resolve();
        if (detector.hasSpeech()) {
          speechStarted = true;
          return resolve();
        }
        if (performance.now() - waitStart >= maxMs) return resolve();
        requestAnimationFrame(loop);
      }
      loop();
    });
    if (!speechStarted || stopRequested) {
      return new Blob([], { type: mimeType });
    }
  
    // 2) Start recording and stop after silence, manual send, or max duration
    const recorder = new MediaRecorder(mediaStream, { mimeType });
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  
    // Wire global "Send now" (near traffic lights) and Enter key for manual stop
    const sendNowGlobal = document.getElementById("sendNowGlobal");
    let manualTriggered = false;
    const keyHandler = (ev) => { if (ev.key === "Enter") handleManualSend(); };
    function handleManualSend() {
      if (manualTriggered) return;
      manualTriggered = true;
      stopNow();
    }
  
    let startedAt = performance.now();
    let lastSpeechAt = performance.now();
    let stopped = false;
    function stopNow() {
      if (stopped) return;
      stopped = true;
      try { window.removeEventListener("keydown", keyHandler); } catch {}
      try {
        if (sendNowGlobal) {
          sendNowGlobal.style.display = "none";
          sendNowGlobal.removeEventListener("click", handleManualSend);
        }
      } catch {}
      globalManualStop = null;
      try { recorder.stop(); } catch {}
    }
    // Expose stop function and show button
    globalManualStop = stopNow;
    if (sendNowGlobal) {
      try { sendNowGlobal.style.display = "inline-block"; } catch {}
      try { sendNowGlobal.addEventListener("click", handleManualSend, { once: false }); } catch {}
    }
    try { window.addEventListener("keydown", keyHandler); } catch {}
  
    recorder.start(); // no timeslice -> single non-stream blob
  
    await new Promise((resolve) => {
      function loop() {
        if (stopped) return resolve();
        if (stopRequested) { stopNow(); return resolve(); }
        const now = performance.now();
        if (detector.hasSpeech()) lastSpeechAt = now;
        const silentFor = now - lastSpeechAt;
        const elapsed = now - startedAt;
        if (silentFor >= silenceMs || elapsed >= maxMs) {
          stopNow();
          resolve();
        } else {
          requestAnimationFrame(loop);
        }
      }
      loop();
    });
  
    await new Promise((r) => recorder.onstop = r);
    return new Blob(chunks, { type: mimeType });
  }
  
  async function practice() {
    stopRequested = false;
    startBtn.style.display = "none";
    stopBtn.style.display = "inline-block";
    const surah = parseInt($("surah").value, 10);
    let startAyah = parseInt($("startAyah").value, 10);
    let endAyah = parseInt($("endAyah").value, 10);
    const maxAttempts = parseInt($("maxAttempts").value, 10);
  
    // Resolve end ayah if 0 by probing forward until not found; fallback to 10
    if (endAyah === 0) {
      let probe = startAyah;
      while (probe < startAyah + 50) { // basic cap
        const res = await fetch(`/api/quran-text?surah=${surah}&ayah=${probe}`);
        if (res.status !== 200) break;
        probe += 1;
      }
      endAyah = probe - 1;
    }
  
    for (let ayah = startAyah; ayah <= endAyah; ayah++) {
      if (stopRequested) break;
      let attempt = 1;
      let passed = false;
      const modeEl = document.getElementById("modeSelect");
      const mode = modeEl ? modeEl.value : "recite";
      const showText = !(mode === "test" || mode === "listen");
      const playAudio = (mode === "recite" || mode === "listen");
  
      while (!passed && attempt <= maxAttempts) {
        if (stopRequested) break;
        const infoRes = await fetch(`/api/quran-text?surah=${surah}&ayah=${ayah}`);
        if (infoRes.status !== 200) { setStatus("❌ Ayah not found"); break; }
        const info = await infoRes.json();
  
        // Render Madina page and highlight current ayah
        renderMadinaPageForAyah(surah, ayah);
  
        if (playAudio) {
          updateFlowLights("listen");
          setStatus(`
            <div><strong>📖 Surah ${surah}, Ayah ${ayah}</strong> — Attempt ${attempt}/${maxAttempts}</div>
            ${showText ? `<div style="margin-top:8px">${info.display_text || ""}</div>` : ""}
            <div style="margin-top:12px">🔊 LISTEN: Playing reference audio...</div>
          `);
          try {
            const reciterEl = document.getElementById("reciterSelect");
            const reciter = reciterEl ? encodeURIComponent(reciterEl.value) : "Hudhaify_32kbps";
            await playReference(`/api/reference-audio?surah=${surah}&ayah=${ayah}&reciter=${reciter}`);
          } catch {
            // On iOS, autoplay may be blocked; continue to record instead of aborting
            setStatus(`
              <div><strong>📖 Surah ${surah}, Ayah ${ayah}</strong> — Attempt ${attempt}/${maxAttempts}</div>
              ${showText ? `<div style="margin-top:8px">${info.display_text || ""}</div>` : ""}
              <div style="margin-top:12px">⚠️ Couldn’t autoplay. Skipping listen step, proceed to record.</div>
            `);
          }
        }
  
        updateFlowLights("record");
        setStatus(`
          <div><strong>📖 Surah ${surah}, Ayah ${ayah}</strong> — Attempt ${attempt}/${maxAttempts}</div>
          ${showText ? `<div style="margin-top:8px">${info.display_text || ""}</div>` : ""}
          <div style="margin-top:12px">${mode === "test" ? "🧠 RECITE FROM MEMORY: " : "🎤 RECORD: "}Waiting for speech... (auto-starts) and auto-stops after silence.</div>
        `);
        const recBlob = await recordUntilSilence();
        if (!recBlob || recBlob.size === 0) {
          if (stopRequested) break;
          setStatus(`
            <div><strong>📖 Surah ${surah}, Ayah ${ayah}</strong> — Attempt ${attempt}/${maxAttempts}</div>
            ${showText ? `<div style="margin-top:8px">${info.display_text || ""}</div>` : ""}
            <div style="margin-top:12px">⚠️ No speech detected. Please try again.</div>
          `);
          attempt += 1;
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        if (stopRequested) break;
  
        updateFlowLights("processing");
        setStatus(`
          <div><strong>📖 Surah ${surah}, Ayah ${ayah}</strong> — Attempt ${attempt}/${maxAttempts}</div>
          ${showText ? `<div style="margin-top:8px">${info.display_text || ""}</div>` : ""}
          <div style="margin-top:12px">🔄 PROCESSING: Analyzing your recitation...</div>
        `);
        const form = new FormData();
        form.append("audio", recBlob, "rec.webm");
        form.append("surah", String(surah));
        form.append("ayah", String(ayah));
        const consentEl = document.getElementById("saveConsent");
        const saveVal = consentEl && consentEl.checked ? "1" : "0";
        form.append("save", saveVal);
        const diffEl = document.getElementById("difficultySelect");
        let thr = 0.8; // default medium
        if (diffEl) {
          if (diffEl.value === "easy") thr = 0.7;
          else if (diffEl.value === "professional") thr = 0.9;
          else thr = 0.8;
        }
        form.append("threshold", String(thr));
  
        const trRes = await fetch("/api/transcribe", { method: "POST", body: form });
        if (trRes.status !== 200) {
          const err = await trRes.json().catch(() => ({}));
          setStatus("❌ Error: " + (err.error || trRes.status));
          break;
        }
        const data = await trRes.json();
        passed = !!data.passed;
        const pct = (data.similarity * 100).toFixed(1);
        const missed = Array.isArray(data.missed_words) ? data.missed_words : [];
        const missedHtml = missed.length
          ? `<div style="margin-top:10px"><strong>Missed words:</strong> <span style="color:#991b1b">${missed.join(' • ')}</span></div>`
          : `<div style="margin-top:10px; color:#047857"><strong>All key words detected.</strong></div>`;
        setStatus(`
          <div><strong>📖 Surah ${surah}, Ayah ${ayah}</strong> — Attempt ${attempt}/${maxAttempts}</div>
          ${showText ? `<div style="margin-top:8px"><em>Reference</em>: ${data.display_text || ""}</div>` : ""}
          <div style="margin-top:12px" class="${passed ? "pass" : "fail"}">
            ${passed ? "✅" : "❌"} Similarity: ${pct}% ${data.bismillah_optional ? "(bismillah optional)" : ""}
          </div>
          ${missedHtml}
        `);
        updateFlowLights(passed ? "score-good" : "score-repeat", pct);
        if (passed && isMemorizeMode()) {
          revealAyah(surah, ayah);
        }
        await new Promise((r) => setTimeout(r, 1200));
        if (!passed) attempt += 1;
      }
      if (stopRequested) break;
    }
  
    if (!stopRequested) setStatus("🎉 Range completed!");
    updateFlowLights(null);
    startBtn.style.display = "inline-block";
    stopBtn.style.display = "none";
  }
  
  startBtn.addEventListener("click", async () => {
    stopRequested = false;
    try {
      await ensureMic(); // unlock mic and audio on first gesture
      // Collapse settings after first start
      const panel = document.getElementById("settingsPanel");
      if (panel) panel.open = false;
      // Reset memorize state if in memorize mode
      if (isMemorizeMode()) {
        revealedAyahSelectors = new Set();
        applyMemorizeMask();
      } else {
        clearMemorizeMask();
      }
      // Reset page render state to avoid any duplication across sessions/surah changes
      currentPageRendered = null;
      renderTick = 0;
      lastHighlightedEls = [];
      updateFlowLights(null);
      // Initial fit (in case page is already rendered)
      setTimeout(fitMadinaPageToViewport, 0);
      // Enter immersive reading mode
      try { document.body.classList.add("reading-mode"); } catch {}
      practice();
    } catch (e) {
      setStatus("❌ Could not access microphone: " + e);
    }
  });
  stopBtn.addEventListener("click", () => { stopRequested = true; });
  
  // Back button exits reading mode (and stops current run). Ensure wiring even if added after script.
  (function wireBackButtonLazy(){
    try {
      function attach() {
        const back = document.getElementById("backBtn");
        if (!back || back._wired) return false;
        back.addEventListener("click", () => {
          stopRequested = true;
          try { document.body.classList.remove("reading-mode"); } catch {}
          // Reset page render state on exit to avoid duplication on next start
          currentPageRendered = null;
          renderTick = 0;
          lastHighlightedEls = [];
          revealedAyahSelectors = new Set();
          globalManualStop = null;
          updateFlowLights(null);
          // Show buttons appropriately
          startBtn.style.display = "inline-block";
          stopBtn.style.display = "none";
          // Refit after UI changes
          setTimeout(fitMadinaPageToViewport, 0);
          // Refresh to first load page for a clean reset
          try { window.location.reload(); } catch {}
        });
        back._wired = true;
        return true;
      }
      if (!attach()) {
        document.addEventListener("DOMContentLoaded", () => attach());
        // Retry a few times in case DOM is modified after load
        let tries = 0;
        const t = setInterval(() => { if (attach() || (++tries > 20)) clearInterval(t); }, 100);
      }
    } catch {}
  })();
  })();