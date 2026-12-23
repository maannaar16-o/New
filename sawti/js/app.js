/* صوتي — تحويل النص العربي إلى كلام بصوت المستخدم، مجانًا.
   يعتمد على نموذج Chatterbox Multilingual المفتوح المصدر عبر مساحة Gradio على Hugging Face.
   عيّنة الصوت والمقاطع في IndexedDB، والإعدادات في localStorage. */
(() => {
  "use strict";

  const DEFAULT_SPACE = "https://resembleai-chatterbox-multilingual-tts.hf.space";
  const FN = "/generate_tts_audio";
  const MAX_CHUNK = 280;         // المساحة تقطع أي نص بعد ٣٠٠ حرف
  const SAMPLE_SECONDS = 30;     // النموذج يكتفي بثوانٍ قليلة من العيّنة
  const RATE = 24000;            // معدل العيّنة الذي يخرجه النموذج
  const GAP_SECONDS = 0.3;       // وقفة قصيرة بين الأجزاء
  const SEED = 20260;            // بذرة ثابتة ليبقى الصوت متسقًا بين الأجزاء
  const HISTORY_LIMIT = 20;
  const DEFAULTS = { exaggeration: 0.5, pace: 0.5 };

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

  /* ---------------- الصوتيات ---------------- */

  function audioCtx() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    return new Ctx({ sampleRate: RATE });
  }

  // يفك أي ملف صوتي إلى عيّنات أحادية القناة بمعدل RATE.
  async function decodeMono(arrayBuffer) {
    const ctx = audioCtx();
    try {
      const buf = await ctx.decodeAudioData(arrayBuffer);
      const mono = new Float32Array(buf.length);
      for (let c = 0; c < buf.numberOfChannels; c++) {
        const d = buf.getChannelData(c);
        for (let i = 0; i < buf.length; i++) mono[i] += d[i] / buf.numberOfChannels;
      }
      return mono;
    } finally {
      ctx.close();
    }
  }

  function encodeWav(samples) {
    const n = samples.length;
    const out = new DataView(new ArrayBuffer(44 + n * 2));
    const w = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
    w(0, "RIFF"); out.setUint32(4, 36 + n * 2, true); w(8, "WAVEfmt ");
    out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
    out.setUint32(24, RATE, true); out.setUint32(28, RATE * 2, true);
    out.setUint16(32, 2, true); out.setUint16(34, 16, true);
    w(36, "data"); out.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      const v = Math.max(-1, Math.min(1, samples[i]));
      out.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
    }
    return new Blob([out], { type: "audio/wav" });
  }

  /* ---------------- خادم الصوت (Gradio) ---------------- */

  const spaceBase = () => store.get("space", DEFAULT_SPACE).replace(/\/+$/, "") + "/gradio_api";
  function authHeaders() {
    const t = store.get("token", "");
    return t ? { Authorization: "Bearer " + t } : {};
  }

  function explain(msg) {
    const m = String(msg || "");
    if (/quota|runs limit/i.test(m)) {
      return store.get("token", "")
        ? "انتهت حصتك المجانية اليوم على Hugging Face. تتجدد بعد ٢٤ ساعة."
        : "انتهت الحصة المجانية اليوم بدون حساب. أضف رمز Hugging Face المجاني من تبويب «صوتي» لحصة أكبر، أو حاول غدًا.";
    }
    if (/token|unauthorized|401/i.test(m)) return "رمز Hugging Face غير صحيح. راجعه في تبويب «صوتي» أو احذفه.";
    if (/gpu|aborted|timeout|busy/i.test(m)) return "الخادم المجاني مشغول الآن. انتظر قليلًا ثم حاول مرة أخرى.";
    return "تعذر التحويل" + (m ? ": " + m : ". حاول مرة أخرى بعد قليل.");
  }

  async function call(url, opts = {}) {
    let res;
    try {
      res = await fetch(url, { ...opts, headers: { ...authHeaders(), ...(opts.headers || {}) } });
    } catch {
      throw new Error("تعذر الاتصال بالخادم. تأكد من الإنترنت ثم حاول مرة أخرى.");
    }
    if (res.status === 401 || res.status === 403) throw new Error(explain("401"));
    if (res.status === 503 || res.status === 502) throw new Error("الخادم المجاني يستيقظ الآن أو متوقف مؤقتًا. حاول بعد دقيقة.");
    if (!res.ok) throw new Error(explain("HTTP " + res.status));
    return res;
  }

  // يرفع عيّنة الصوت ويعيد مسارها على الخادم.
  async function uploadSample(blob) {
    const form = new FormData();
    form.append("files", blob, "my-voice.wav");
    const res = await call(spaceBase() + "/upload", { method: "POST", body: form });
    const paths = await res.json();
    if (!Array.isArray(paths) || !paths[0]) throw new Error(explain("upload"));
    return paths[0];
  }

  // يولّد جزءًا واحدًا عبر طابور Gradio ويعيد رابط ملف الصوت الناتج.
  async function generate(text, samplePath, s) {
    const session = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const data = [text, "ar", { path: samplePath, meta: { _type: "gradio.FileData" } }, s.exaggeration, 0.8, SEED, s.pace];
    await call(spaceBase() + "/queue/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data, api_name: FN, fn_index: await fnIndex(), session_hash: session }),
    });

    const res = await call(spaceBase() + "/queue/data?session_hash=" + session);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, i).split("\n").find((l) => l.startsWith("data:"));
        buf = buf.slice(i + 2);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line.slice(5)); } catch { continue; }
        if (ev.msg === "process_completed") {
          reader.cancel().catch(() => {});
          const out = ev.output || {};
          if (!ev.success || !out.data || !out.data[0]) throw new Error(explain(out.error || ev.title));
          const f = out.data[0];
          return f.url || spaceBase() + "/file=" + f.path;
        }
        if (ev.msg === "unexpected_error") throw new Error(explain(ev.message));
      }
    }
    throw new Error(explain("انقطع الاتصال قبل اكتمال التحويل"));
  }

  // رقم الدالة داخل المساحة (يُقرأ مرة واحدة من إعداداتها).
  let fnIndexCache = null;
  async function fnIndex() {
    if (fnIndexCache && fnIndexCache.base === spaceBase()) return fnIndexCache.id;
    const cfg = await (await call(spaceBase().replace(/\/gradio_api$/, "") + "/config")).json();
    const dep = (cfg.dependencies || []).find((d) => "/" + d.api_name === FN);
    if (!dep) throw new Error("عنوان الخادم لا يشغّل نموذج Chatterbox المتوقع. راجعه في الإعدادات.");
    fnIndexCache = { base: spaceBase(), id: dep.id };
    return dep.id;
  }

  /* ---------------- تقسيم النص ---------------- */

  // يقسم النص عند نهايات الجمل ثم الفواصل ثم المسافات حتى لا يتجاوز أي جزء حد الخادم.
  function splitText(text, max = MAX_CHUNK) {
    const sentences = text.match(/[^.!?؟؛\n]+[.!?؟؛\n]*/g) || [text];
    const chunks = [];
    let cur = "";
    const flush = () => { if (cur.trim()) chunks.push(cur.trim()); cur = ""; };
    for (let s of sentences) {
      while (s.length > max) {
        let cut = Math.max(s.lastIndexOf("،", max), s.lastIndexOf(",", max)) + 1;
        if (cut < max / 3) cut = s.lastIndexOf(" ", max);
        if (cut < max / 3) cut = max;
        flush();
        chunks.push(s.slice(0, cut).trim());
        s = s.slice(cut);
      }
      if ((cur + s).length > max) flush();
      cur += s;
    }
    flush();
    return chunks.filter(Boolean);
  }

  /* ---------------- التخزين (IndexedDB) ---------------- */

  function db() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open("sawti", 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains("clips")) d.createObjectStore("clips", { keyPath: "id", autoIncrement: true });
        if (!d.objectStoreNames.contains("voice")) d.createObjectStore("voice");
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  async function tx(name, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(name, mode);
      const out = fn(t.objectStore(name));
      t.oncomplete = () => { d.close(); resolve(out && out.result); };
      t.onerror = () => { d.close(); reject(t.error); };
    });
  }
  const voiceGet = () => tx("voice", "readonly", (s) => s.get("sample"));
  const voiceSet = (blob) => tx("voice", "readwrite", (s) => s.put(blob, "sample"));
  const clipsAll = () => tx("clips", "readonly", (s) => s.getAll());
  async function clipAdd(text, blob) {
    await tx("clips", "readwrite", (s) => s.add({ text, blob, at: Date.now() }));
    const all = await clipsAll();
    const extra = all.slice(0, Math.max(0, all.length - HISTORY_LIMIT));
    if (extra.length) await tx("clips", "readwrite", (s) => { extra.forEach((c) => s.delete(c.id)); });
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
      del.onclick = async () => { await tx("clips", "readwrite", (s) => s.delete(c.id)); renderHistory(); };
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

  let voice = null;         // عيّنة الصوت المعتمدة (Blob)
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

  function refreshVoiceInfo() {
    $("voiceInfo").textContent = voice ? "✅ عيّنة صوتك محفوظة وجاهزة. يمكنك تسجيل عيّنة جديدة لاستبدالها." : "لم تُحفظ عيّنة صوت بعد.";
    $("needSetup").classList.toggle("hidden", !!voice);
  }

  $("speakBtn").onclick = async () => {
    const st = $("speakStatus");
    const text = $("text").value.trim();
    if (!text) return setStatus(st, "اكتب نصًا أولًا.", "err");
    if (!voice) return setStatus(st, "سجّل عيّنة صوتك أولًا من تبويب «صوتي».", "err");

    const s = { ...DEFAULTS, ...store.get("settings", {}) };
    const chunks = splitText(text);
    const parts = [];
    $("speakBtn").disabled = true;
    try {
      setStatus(st, "جارٍ إرسال عيّنة صوتك…");
      const samplePath = await uploadSample(voice);
      for (let i = 0; i < chunks.length; i++) {
        setStatus(st, chunks.length > 1 ? `جارٍ التحويل… (${arNum(i + 1)} من ${arNum(chunks.length)})` : "جارٍ التحويل… قد يستغرق نصف دقيقة");
        const url = await generate(chunks[i], samplePath, s);
        parts.push(await decodeMono(await (await call(url)).arrayBuffer()));
      }
      // ضم الأجزاء في ملف واحد مع وقفة قصيرة بينها
      const gap = Math.round(GAP_SECONDS * RATE);
      const total = parts.reduce((n, p) => n + p.length, 0) + gap * (parts.length - 1);
      const all = new Float32Array(total);
      let off = 0;
      for (const p of parts) { all.set(p, off); off += p.length + gap; }
      currentBlob = encodeWav(all);
      if (currentUrl) URL.revokeObjectURL(currentUrl);
      currentUrl = URL.createObjectURL(currentBlob);
      $("player").src = currentUrl;
      $("resultCard").classList.remove("hidden");
      $("player").play().catch(() => { /* التشغيل التلقائي قد يُمنع */ });
      setStatus(st, "تم ✅", "ok");
      clipAdd(text, currentBlob).catch(() => { /* السجل اختياري */ });
    } catch (e) {
      const done = parts.length ? ` (اكتمل ${arNum(parts.length)} من ${arNum(chunks.length)} أجزاء قبل التوقف)` : "";
      setStatus(st, e.message + done, "err");
    } finally {
      $("speakBtn").disabled = false;
    }
  };

  const fileName = () => "sawti-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + ".wav";
  // داخل تطبيق أندرويد: التنزيل والمشاركة يمران عبر جسر SawtiNative
  const native = window.SawtiNative || null;
  async function toBase64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  $("downloadBtn").onclick = async () => {
    if (!currentUrl) return;
    if (native) return native.save(await toBase64(currentBlob), fileName());
    const a = document.createElement("a");
    a.href = currentUrl;
    a.download = fileName();
    document.body.append(a);
    a.click();
    a.remove();
  };
  $("shareBtn").onclick = async () => {
    if (!currentBlob) return;
    if (native) return native.share(await toBase64(currentBlob), fileName());
    const file = new File([currentBlob], fileName(), { type: "audio/wav" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); } catch { /* أُلغيت المشاركة */ }
    } else {
      setStatus($("speakStatus"), "المشاركة غير مدعومة في هذا المتصفح. استخدم «حفظ الملف».", "err");
    }
  };

  /* ---------------- عيّنة الصوت ---------------- */

  let pending = null;       // عيّنة مسجلة لم تُعتمد بعد
  let recorder = null;
  let recTimer = null;
  let sampleUrl = null;

  function showSample(blob) {
    if (sampleUrl) URL.revokeObjectURL(sampleUrl);
    sampleUrl = URL.createObjectURL(blob);
    $("samplePlayer").src = sampleUrl;
    $("samplePlayer").classList.remove("hidden");
  }
  function refreshSaveBtn() {
    $("saveVoiceBtn").disabled = !(pending && $("consent").checked);
  }
  $("consent").onchange = refreshSaveBtn;

  // يحوّل أي تسجيل أو ملف إلى WAV أحادي قصير يقبله الخادم دائمًا.
  async function prepareSample(blob) {
    const mono = await decodeMono(await blob.arrayBuffer());
    const seconds = mono.length / RATE;
    const st = $("cloneStatus");
    pending = encodeWav(mono.subarray(0, SAMPLE_SECONDS * RATE));
    showSample(pending);
    refreshSaveBtn();
    if (seconds < 8) setStatus(st, "العيّنة قصيرة (" + arNum(Math.round(seconds)) + " ث). سجّل ١٥ ثانية على الأقل لنتيجة أقرب لصوتك.", "err");
    else setStatus(st, "استمع للعيّنة، ثم أكّد أنها صوتك واعتمدها.", "ok");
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
      // إيقاف معالجات المتصفح يحافظ على طبيعة الصوت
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
        await prepareSample(new Blob(chunks, { type: recorder.mimeType }));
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
      if (s >= SAMPLE_SECONDS && recorder.state === "recording") recorder.stop();
    }, 250);
  };

  $("fileInput").onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 50 * 1024 * 1024) return setStatus($("cloneStatus"), "الملف كبير جدًا. اختر مقطعًا أقصر.", "err");
    try {
      await prepareSample(f);
    } catch {
      setStatus($("cloneStatus"), "تعذرت قراءة هذا الملف الصوتي. جرّب ملفًا آخر.", "err");
    }
  };

  $("saveVoiceBtn").onclick = async () => {
    const st = $("cloneStatus");
    if (!pending || !$("consent").checked) return;
    try {
      await voiceSet(pending);
      voice = pending;
      refreshVoiceInfo();
      setStatus(st, "تم حفظ عيّنة صوتك ✅ اذهب إلى «تحويل» وجرّبها.", "ok");
    } catch {
      setStatus(st, "تعذر حفظ العيّنة على الهاتف. تأكد أن المتصفح ليس في وضع التصفح الخفي.", "err");
    }
  };

  /* ---------------- الرمز والخادم والإعدادات ---------------- */

  $("saveTokenBtn").onclick = () => {
    const t = $("hfToken").value.trim();
    if (!t) { store.del("token"); return setStatus($("keyStatus"), "حُذف الرمز. سيعمل التطبيق بالحصة المجانية بدون حساب.", "ok"); }
    if (!/^hf_[A-Za-z0-9]{20,}$/.test(t)) return setStatus($("keyStatus"), "الرمز يبدأ عادة بـ hf_ — تأكد من نسخه كاملًا.", "err");
    store.set("token", t);
    setStatus($("keyStatus"), "تم حفظ الرمز ✅", "ok");
  };

  $("saveSpaceBtn").onclick = () => {
    const st = $("spaceStatus");
    const v = $("space").value.trim();
    if (!v) { store.del("space"); $("space").value = DEFAULT_SPACE; return setStatus(st, "أُعيد العنوان الافتراضي.", "ok"); }
    let u;
    try { u = new URL(v); } catch { return setStatus(st, "العنوان غير صحيح.", "err"); }
    if (u.protocol !== "https:" || !u.hostname.endsWith(".hf.space")) return setStatus(st, "العنوان يجب أن يكون بالشكل https://الاسم.hf.space", "err");
    store.set("space", u.origin);
    $("space").value = u.origin;
    setStatus(st, "تم الحفظ ✅", "ok");
  };

  function loadSettingsUI() {
    const s = { ...DEFAULTS, ...store.get("settings", {}) };
    for (const k of ["exaggeration", "pace"]) {
      $(k).value = s[k];
      $(k + "Out").textContent = arNum(s[k]);
    }
  }
  ["exaggeration", "pace"].forEach((k) => $(k).addEventListener("input", () => {
    store.set("settings", { exaggeration: +$("exaggeration").value, pace: +$("pace").value });
    loadSettingsUI();
  }));
  $("resetSettings").onclick = () => { store.del("settings"); loadSettingsUI(); };

  $("forgetBtn").onclick = () => {
    if (!confirm("ستُحذف عيّنة صوتك والرمز والإعدادات والمقاطع المحفوظة من هذا الهاتف. متابعة؟")) return;
    Object.keys(localStorage).filter((k) => k.startsWith("sawti.")).forEach((k) => localStorage.removeItem(k));
    const r = indexedDB.deleteDatabase("sawti");
    r.onsuccess = r.onerror = r.onblocked = () => location.reload();
  };

  /* ---------------- البداية ---------------- */

  store.del("key"); store.del("voiceId"); store.del("voiceName"); // بقايا النسخة السابقة
  $("text").value = store.get("draft", "");
  $("hfToken").value = store.get("token", "");
  $("space").value = store.get("space", DEFAULT_SPACE);
  updateCount();
  loadSettingsUI();
  refreshVoiceInfo();
  voiceGet().then((b) => { voice = b || null; refreshVoiceInfo(); if (voice) showSample(voice); }).catch(() => {});
  if (!native && "serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});

  window.__sawti = { splitText }; // للاختبار
})();
