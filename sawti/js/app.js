/* صوتي — تحويل النص العربي إلى كلام بصوت المستخدم عبر ElevenLabs.
   كل شيء يعمل داخل المتصفح: المفتاح والإعدادات في localStorage والمقاطع في IndexedDB. */
(() => {
  "use strict";

  const API = "https://api.elevenlabs.io/v1";
  const MAX_CHUNK = 2500;        // حد آمن لعدد الحروف في الطلب الواحد لكل النماذج
  const MAX_REC_SECONDS = 90;    // دقيقة تقريبًا تكفي للاستنساخ الفوري
  const HISTORY_LIMIT = 20;
  const DEFAULTS = { model: "eleven_multilingual_v2", stability: 0.5, similarity: 0.8, speed: 1 };

  const $ = (id) => document.getElementById(id);
  const store = {
    get: (k, d) => { try { const v = localStorage.getItem("sawti." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set: (k, v) => localStorage.setItem("sawti." + k, JSON.stringify(v)),
    del: (k) => localStorage.removeItem("sawti." + k),
  };

  const arNum = (n) => Number(n).toLocaleString("ar-EG");
  function setStatus(el, msg, kind) {
    el.textContent = msg || "";
    el.className = "status" + (kind ? " " + kind : "");
  }

  /* ---------------- ElevenLabs ---------------- */

  function explain(status, body) {
    const d = body && body.detail;
    const code = d && typeof d === "object" ? d.status : "";
    const msg = d && typeof d === "object" ? d.message : typeof d === "string" ? d : "";
    if (status === 401 && /quota/.test(code)) return "انتهى رصيد الحروف في حسابك على ElevenLabs.";
    if (status === 401 && /missing_permissions/.test(code)) return "المفتاح لا يملك الصلاحية المطلوبة. فعّل صلاحيات Text to Speech و Voices للمفتاح.";
    if (status === 401) return "مفتاح الـ API غير صحيح." + (msg ? " (" + msg + ")" : "");
    if (/can_not_use_instant_voice_cloning|subscription/.test(code)) return "باقتك الحالية لا تسمح باستنساخ الصوت. تحتاج باقة Starter أو أعلى.";
    if (/voice_limit_reached/.test(code)) return "وصلت للحد الأقصى من الأصوات في حسابك. احذف صوتًا قديمًا من موقع ElevenLabs.";
    if (/voice_not_found/.test(code)) return "الصوت المحفوظ لم يعد موجودًا في حسابك. اختر صوتًا آخر أو أنشئ نسخة جديدة.";
    if (status === 429) return "طلبات كثيرة في وقت قصير. انتظر قليلًا ثم حاول مرة أخرى.";
    return "خطأ من ElevenLabs (" + status + ")" + (msg ? ": " + msg : "");
  }

  async function api(path, opts = {}) {
    const key = store.get("key", "");
    if (!key) throw new Error("أضف مفتاح ElevenLabs أولًا من تبويب «صوتي».");
    let res;
    try {
      res = await fetch(API + path, { ...opts, headers: { "xi-api-key": key, ...(opts.headers || {}) } });
    } catch {
      throw new Error("تعذر الاتصال. تأكد من الإنترنت ثم حاول مرة أخرى.");
    }
    if (!res.ok) {
      let body = null;
      try { body = await res.json(); } catch { /* رد غير JSON */ }
      throw new Error(explain(res.status, body));
    }
    return res;
  }

  /* ---------------- تقسيم النص ---------------- */

  // يقسم النص الطويل عند نهايات الجمل حتى لا يتجاوز أي جزء حد النموذج.
  function splitText(text, max = MAX_CHUNK) {
    const sentences = text.match(/[^.!?؟؛\n]+[.!?؟؛\n]*/g) || [text];
    const chunks = [];
    let cur = "";
    for (let s of sentences) {
      while (s.length > max) {            // جملة واحدة أطول من الحد: اقطعها عند مسافة
        let cut = s.lastIndexOf(" ", max);
        if (cut < max / 2) cut = max;
        if (cur.trim()) { chunks.push(cur.trim()); cur = ""; }
        chunks.push(s.slice(0, cut).trim());
        s = s.slice(cut);
      }
      if ((cur + s).length > max && cur.trim()) { chunks.push(cur.trim()); cur = ""; }
      cur += s;
    }
    if (cur.trim()) chunks.push(cur.trim());
    return chunks;
  }

  /* ---------------- السجل (IndexedDB) ---------------- */

  function db() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open("sawti", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("clips", { keyPath: "id", autoIncrement: true });
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction("clips", mode);
      const out = fn(t.objectStore("clips"));
      t.oncomplete = () => resolve(out && out.result);
      t.onerror = () => reject(t.error);
    });
  }
  const clipsAll = () => tx("readonly", (s) => s.getAll());
  async function clipAdd(text, blob) {
    await tx("readwrite", (s) => s.add({ text, blob, at: Date.now() }));
    const all = await clipsAll();
    const extra = all.slice(0, Math.max(0, all.length - HISTORY_LIMIT));
    if (extra.length) await tx("readwrite", (s) => { extra.forEach((c) => s.delete(c.id)); });
  }

  const urls = [];
  async function renderHistory() {
    const list = $("historyList");
    urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
    list.textContent = "";
    let clips = [];
    try { clips = (await clipsAll()).reverse(); } catch { /* التخزين غير متاح */ }
    $("historyEmpty").classList.toggle("hidden", clips.length > 0);
    for (const c of clips) {
      const card = document.createElement("div");
      card.className = "card hitem";
      const p = document.createElement("p");
      p.textContent = c.text.length > 140 ? c.text.slice(0, 140) + "…" : c.text;
      const when = document.createElement("div");
      when.className = "small";
      when.textContent = new Date(c.at).toLocaleString("ar-EG");
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "none";
      const u = URL.createObjectURL(c.blob);
      urls.push(u);
      audio.src = u;
      const row = document.createElement("div");
      row.className = "row";
      const reuse = document.createElement("button");
      reuse.textContent = "✏️ استخدم النص";
      reuse.onclick = () => { $("text").value = c.text; updateCount(); showTab("speak"); };
      const del = document.createElement("button");
      del.textContent = "🗑️ حذف";
      del.onclick = async () => { await tx("readwrite", (s) => s.delete(c.id)); renderHistory(); };
      row.append(reuse, del);
      card.append(p, when, audio, row);
      list.append(card);
    }
  }

  /* ---------------- التبويبات ---------------- */

  function showTab(name) {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + name));
    document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    if (name === "history") renderHistory();
    window.scrollTo(0, 0);
  }
  document.querySelectorAll(".tabs button").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

  /* ---------------- تحويل النص ---------------- */

  let currentBlob = null;
  let currentUrl = null;

  function updateCount() {
    $("charCount").textContent = arNum($("text").value.length) + " حرف";
    store.set("draft", $("text").value);
  }
  $("text").addEventListener("input", updateCount);
  $("clearBtn").onclick = () => { $("text").value = ""; updateCount(); $("text").focus(); };
  $("pasteBtn").onclick = async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (t) { $("text").value += t; updateCount(); }
    } catch {
      setStatus($("speakStatus"), "لم يُسمح بالوصول للحافظة. الصق النص يدويًا داخل المربع.", "err");
    }
  };

  function refreshSetupNotice() {
    $("needSetup").classList.toggle("hidden", !!(store.get("key", "") && store.get("voiceId", "")));
  }

  $("speakBtn").onclick = async () => {
    const st = $("speakStatus");
    const text = $("text").value.trim();
    const voiceId = store.get("voiceId", "");
    if (!text) return setStatus(st, "اكتب نصًا أولًا.", "err");
    if (!store.get("key", "") || !voiceId) { refreshSetupNotice(); return setStatus(st, "جهّز صوتك أولًا من تبويب «صوتي».", "err"); }

    const s = { ...DEFAULTS, ...store.get("settings", {}) };
    const chunks = splitText(text);
    const parts = [];
    $("speakBtn").disabled = true;
    try {
      for (let i = 0; i < chunks.length; i++) {
        setStatus(st, chunks.length > 1 ? `جارٍ التحويل… (${arNum(i + 1)} من ${arNum(chunks.length)})` : "جارٍ التحويل…");
        const body = { text: chunks[i], model_id: s.model };
        if (s.model !== "eleven_v3") {
          body.voice_settings = { stability: s.stability, similarity_boost: s.similarity, speed: s.speed, use_speaker_boost: true };
        }
        const res = await api(`/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "audio/mpeg" },
          body: JSON.stringify(body),
        });
        parts.push(await res.arrayBuffer());
      }
      currentBlob = new Blob(parts, { type: "audio/mpeg" });
      if (currentUrl) URL.revokeObjectURL(currentUrl);
      currentUrl = URL.createObjectURL(currentBlob);
      $("player").src = currentUrl;
      $("resultCard").classList.remove("hidden");
      $("player").play().catch(() => { /* التشغيل التلقائي قد يُمنع */ });
      setStatus(st, "تم ✅", "ok");
      clipAdd(text, currentBlob).catch(() => { /* السجل اختياري */ });
    } catch (e) {
      setStatus(st, e.message, "err");
    } finally {
      $("speakBtn").disabled = false;
    }
  };

  const fileName = () => "sawti-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + ".mp3";
  $("downloadBtn").onclick = () => {
    if (!currentUrl) return;
    const a = document.createElement("a");
    a.href = currentUrl;
    a.download = fileName();
    document.body.append(a);
    a.click();
    a.remove();
  };
  $("shareBtn").onclick = async () => {
    if (!currentBlob) return;
    const file = new File([currentBlob], fileName(), { type: "audio/mpeg" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); } catch { /* أُلغيت المشاركة */ }
    } else {
      setStatus($("speakStatus"), "المشاركة غير مدعومة في هذا المتصفح. استخدم «حفظ الملف».", "err");
    }
  };

  /* ---------------- المفتاح والأصوات ---------------- */

  async function loadVoices() {
    const sel = $("voiceSelect");
    const res = await api("/voices");
    const { voices = [] } = await res.json();
    // أصوات المستخدم المستنسخة أولًا
    voices.sort((a, b) => (b.category === "cloned") - (a.category === "cloned"));
    sel.textContent = "";
    sel.append(new Option("— اختر —", ""));
    for (const v of voices) sel.append(new Option(v.name + (v.category === "cloned" ? " (صوتك)" : ""), v.voice_id));
    sel.value = store.get("voiceId", "");
    if (store.get("voiceId", "") && !sel.value) {
      store.del("voiceId");
      store.del("voiceName");
    }
    refreshVoiceInfo();
  }

  function refreshVoiceInfo() {
    const name = store.get("voiceName", "");
    $("voiceInfo").textContent = store.get("voiceId", "") ? "الصوت المستخدم الآن: " + (name || "—") : "لم يتم اختيار صوت بعد.";
    refreshSetupNotice();
  }

  $("saveKeyBtn").onclick = async () => {
    const st = $("keyStatus");
    const key = $("apiKey").value.trim();
    if (!key) return setStatus(st, "الصق المفتاح أولًا.", "err");
    const old = store.get("key", "");
    store.set("key", key);
    setStatus(st, "جارٍ التحقق…");
    try {
      await loadVoices();
      setStatus(st, "تم حفظ المفتاح ✅", "ok");
    } catch (e) {
      if (old) store.set("key", old); else store.del("key");
      setStatus(st, e.message, "err");
    }
    refreshSetupNotice();
  };

  $("voiceSelect").onchange = (e) => {
    const opt = e.target.selectedOptions[0];
    if (e.target.value) { store.set("voiceId", e.target.value); store.set("voiceName", opt.textContent); }
    else { store.del("voiceId"); store.del("voiceName"); }
    refreshVoiceInfo();
  };

  /* ---------------- تسجيل العينة ---------------- */

  let sample = null;        // Blob جاهز للرفع
  let sampleName = "sample.wav";
  let recorder = null;
  let recTimer = null;
  let sampleUrl = null;

  function setSample(blob, name) {
    sample = blob;
    sampleName = name;
    if (sampleUrl) URL.revokeObjectURL(sampleUrl);
    sampleUrl = URL.createObjectURL(blob);
    $("samplePlayer").src = sampleUrl;
    $("samplePlayer").classList.remove("hidden");
    refreshCloneBtn();
  }
  function refreshCloneBtn() {
    $("cloneBtn").disabled = !(sample && $("consent").checked);
  }
  $("consent").onchange = refreshCloneBtn;

  // يحوّل التسجيل (webm/mp4 حسب المتصفح) إلى WAV أحادي القناة يقبله ElevenLabs دائمًا.
  async function toWav(blob) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx({ sampleRate: 44100 });
    try {
      const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
      const n = buf.length;
      const mono = new Float32Array(n);
      for (let c = 0; c < buf.numberOfChannels; c++) {
        const d = buf.getChannelData(c);
        for (let i = 0; i < n; i++) mono[i] += d[i] / buf.numberOfChannels;
      }
      const out = new DataView(new ArrayBuffer(44 + n * 2));
      const w = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
      w(0, "RIFF"); out.setUint32(4, 36 + n * 2, true); w(8, "WAVEfmt ");
      out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
      out.setUint32(24, buf.sampleRate, true); out.setUint32(28, buf.sampleRate * 2, true);
      out.setUint16(32, 2, true); out.setUint16(34, 16, true);
      w(36, "data"); out.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) {
        const v = Math.max(-1, Math.min(1, mono[i]));
        out.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
      }
      return { blob: new Blob([out], { type: "audio/wav" }), seconds: buf.duration };
    } finally {
      ctx.close();
    }
  }

  const fmtTime = (s) => String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(Math.floor(s % 60)).padStart(2, "0");

  $("recBtn").onclick = async () => {
    const st = $("cloneStatus");
    if (recorder && recorder.state === "recording") return recorder.stop();
    if (!navigator.mediaDevices || !window.MediaRecorder) {
      return setStatus(st, "التسجيل غير مدعوم في هذا المتصفح. اختر ملفًا صوتيًا بدلًا من ذلك.", "err");
    }
    let stream;
    try {
      // إيقاف معالجات المتصفح يحافظ على طبيعة الصوت للاستنساخ
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } catch {
      return setStatus(st, "لم يُسمح باستخدام الميكروفون. اسمح به من إعدادات المتصفح ثم حاول مجددًا.", "err");
    }
    const chunks = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.onstop = async () => {
      clearInterval(recTimer);
      stream.getTracks().forEach((t) => t.stop());
      $("recBtn").classList.remove("recording");
      $("recBtn").textContent = "⏺️ أعد التسجيل";
      try {
        const { blob, seconds } = await toWav(new Blob(chunks, { type: recorder.mimeType }));
        setSample(blob, "my-voice.wav");
        setStatus(st, seconds < 30 ? "التسجيل قصير (" + arNum(Math.round(seconds)) + " ث). يُفضّل ٣٠ ثانية على الأقل لنتيجة أقرب لصوتك." : "تم التسجيل. استمع له ثم أنشئ النسخة.", seconds < 30 ? "err" : "ok");
      } catch {
        setStatus(st, "تعذرت معالجة التسجيل. حاول مرة أخرى أو اختر ملفًا صوتيًا.", "err");
      }
    };
    const start = Date.now();
    recorder.start();
    $("recBtn").classList.add("recording");
    $("recBtn").textContent = "⏹️ أوقف التسجيل";
    setStatus(st, "جارٍ التسجيل… اقرأ النص أعلاه.");
    $("recTime").textContent = "00:00";
    recTimer = setInterval(() => {
      const s = (Date.now() - start) / 1000;
      $("recTime").textContent = fmtTime(s);
      if (s >= MAX_REC_SECONDS && recorder.state === "recording") recorder.stop();
    }, 250);
  };

  $("fileInput").onchange = (e) => {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 10 * 1024 * 1024) return setStatus($("cloneStatus"), "الملف أكبر من ١٠ ميجابايت. اختر مقطعًا أقصر.", "err");
    setSample(f, f.name);
    setStatus($("cloneStatus"), "تم اختيار الملف.", "ok");
  };

  $("cloneBtn").onclick = async () => {
    const st = $("cloneStatus");
    if (!sample || !$("consent").checked) return;
    const form = new FormData();
    form.append("name", "صوتي — " + new Date().toLocaleDateString("ar-EG"));
    form.append("files", sample, sampleName);
    form.append("labels", JSON.stringify({ language: "ar" }));
    $("cloneBtn").disabled = true;
    setStatus(st, "جارٍ إنشاء نسخة صوتك…");
    try {
      const res = await api("/voices/add", { method: "POST", body: form });
      const { voice_id } = await res.json();
      store.set("voiceId", voice_id);
      store.set("voiceName", form.get("name"));
      await loadVoices().catch(() => refreshVoiceInfo());
      setStatus(st, "تم إنشاء نسخة صوتك ✅ اذهب إلى «تحويل» وجرّبها.", "ok");
    } catch (e) {
      setStatus(st, e.message, "err");
    } finally {
      refreshCloneBtn();
    }
  };

  /* ---------------- الإعدادات ---------------- */

  function loadSettingsUI() {
    const s = { ...DEFAULTS, ...store.get("settings", {}) };
    $("model").value = s.model;
    for (const k of ["stability", "similarity", "speed"]) {
      $(k).value = s[k];
      $(k + "Out").textContent = arNum(s[k]);
    }
  }
  function saveSettings() {
    store.set("settings", {
      model: $("model").value,
      stability: +$("stability").value,
      similarity: +$("similarity").value,
      speed: +$("speed").value,
    });
    loadSettingsUI();
  }
  ["model", "stability", "similarity", "speed"].forEach((k) => $(k).addEventListener("input", saveSettings));
  $("resetSettings").onclick = () => { store.del("settings"); loadSettingsUI(); };

  $("quotaBtn").onclick = async () => {
    const q = $("quota");
    q.textContent = "…";
    try {
      const d = await (await api("/user/subscription")).json();
      q.textContent = `استخدمت ${arNum(d.character_count)} من ${arNum(d.character_limit)} حرف — الباقة: ${d.tier}`;
    } catch (e) {
      q.textContent = e.message;
    }
  };

  $("forgetBtn").onclick = () => {
    if (!confirm("سيُحذف المفتاح والإعدادات والمقاطع المحفوظة من هذا الهاتف. نسخة صوتك تبقى في حسابك على ElevenLabs. متابعة؟")) return;
    Object.keys(localStorage).filter((k) => k.startsWith("sawti.")).forEach((k) => localStorage.removeItem(k));
    indexedDB.deleteDatabase("sawti");
    location.reload();
  };

  /* ---------------- البداية ---------------- */

  $("text").value = store.get("draft", "");
  updateCount();
  loadSettingsUI();
  refreshVoiceInfo();
  if (store.get("key", "")) {
    $("apiKey").value = store.get("key", "");
    loadVoices().catch(() => { /* سيظهر الخطأ عند أول استخدام */ });
  }
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});

  window.__sawti = { splitText }; // للاختبار
})();
