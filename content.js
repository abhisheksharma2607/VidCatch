// VidCatch - content script (runs in every frame)
(() => {
  if (window.__vdlLoaded) return;
  window.__vdlLoaded = true;

  let idCounter = 0;
  let recorder = null;

  const send = (msg) =>
    new Promise((res) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          void chrome.runtime.lastError;
          res(r);
        });
      } catch (_) { res(null); }
    });

  // ---------- UI (shadow DOM so page CSS can't break it) ----------
  let host, root, btn, bar, toastEl;
  function ensureUI() {
    if (host) return;
    host = document.createElement("div");
    host.style.cssText = "all:initial;position:fixed;z-index:2147483647;right:16px;bottom:16px;";
    root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        *{box-sizing:border-box;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
        .row{display:flex;gap:6px;align-items:center}
        button{cursor:pointer;border:1px solid #444;background:#111;color:#fff;border-radius:8px;padding:9px 13px;font-size:13px}
        button:hover{background:#2b2b2b}
        .x{padding:9px 9px;background:#222;color:#aaa}
        .bar{display:none;background:#b91c1c;color:#fff;border-radius:8px;padding:9px 13px;font-size:13px;margin-bottom:6px}
        .bar button{margin-left:8px;background:#fff;color:#b91c1c;border:0;padding:5px 9px}
        .toast{display:none;background:#111;color:#fff;border:1px solid #444;border-radius:8px;padding:8px 12px;font-size:12px;margin-bottom:6px;max-width:260px}
      </style>
      <div class="toast" id="toast"></div>
      <div class="bar" id="bar"><span id="rt">Recording…</span><button id="stop">Stop &amp; save</button></div>
      <div class="row" id="main" style="display:none">
        <button id="dl">⬇ Download video</button><button class="x" id="hide" title="Hide">✕</button>
      </div>`;
    btn = root.getElementById("main");
    bar = root.getElementById("bar");
    toastEl = root.getElementById("toast");
    root.getElementById("dl").onclick = quickDownload;
    root.getElementById("hide").onclick = () => { btn.style.display = "none"; host.dataset.hidden = "1"; };
    root.getElementById("stop").onclick = () => recorder && recorder.stop();
    (document.documentElement || document.body).appendChild(host);
  }

  let toastTimer;
  function toast(text, ms = 4000) {
    ensureUI();
    toastEl.textContent = text;
    toastEl.style.display = "block";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.style.display = "none"), ms);
  }

  // ---------- scanning ----------
  function scan() {
    const vids = [...document.querySelectorAll("video")];
    const items = [];
    for (const v of vids) {
      if (!v.dataset.vdlId) v.dataset.vdlId = "v" + ++idCounter + "_" + Math.random().toString(36).slice(2, 6);
      const w = v.clientWidth, h = v.clientHeight;
      if (w < 120 || h < 70) continue; // ignore tiny/hidden preview videos
      const srcs = new Set([v.currentSrc, v.src]);
      v.querySelectorAll("source").forEach((s) => srcs.add(s.src));
      let hasBlob = false;
      for (const s of srcs) {
        if (!s) continue;
        if (s.startsWith("blob:") || s.startsWith("mediastream:")) hasBlob = true;
        else if (/^https?:/i.test(s)) {
          items.push({ url: s, kind: /\.m3u8(\?|#|$)/i.test(s) ? "hls" : "file", size: 0, vid: v.dataset.vdlId });
        }
      }
      // video with no usable direct URL (MSE/blob) -> offer recording
      if (hasBlob || (!v.currentSrc && !v.src && v.readyState > 0)) {
        items.push({
          url: "record:" + location.href + "#" + v.dataset.vdlId,
          kind: "blob", size: 0, vid: v.dataset.vdlId,
          duration: isFinite(v.duration) ? Math.round(v.duration) : 0,
        });
      }
    }
    if (items.length || vids.length) {
      send({ type: "dom", items, title: document.title, page: location.href });
    }
    if (vids.some((v) => v.clientWidth >= 120 && v.clientHeight >= 70)) {
      ensureUI();
      if (!host.dataset.hidden) btn.style.display = "flex";
    }
  }

  let scanTimer;
  const scanSoon = () => { clearTimeout(scanTimer); scanTimer = setTimeout(scan, 600); };

  new MutationObserver(scanSoon).observe(document.documentElement, { childList: true, subtree: true });
  for (const ev of ["loadedmetadata", "play", "playing", "durationchange"]) {
    document.addEventListener(ev, scanSoon, true);
  }
  scan();
  setInterval(scan, 5000);

  // ---------- quick download from the floating button ----------
  async function quickDownload() {
    const list = (await send({ type: "getList" })) || [];
    const files = list.filter((i) => i.kind === "file").sort((a, b) => (b.size || 0) - (a.size || 0));
    const hls = list.filter((i) => i.kind === "hls").sort((a, b) => b.ts - a.ts);
    const pick = files[0] || hls[0];
    if (pick) {
      const r = await send({ type: "download", item: pick });
      toast(r && r.ok ? (pick.kind === "hls" ? "Opening stream downloader…" : "Download started") : "Failed: " + ((r && r.error) || "unknown"));
      return;
    }
    const local = [...document.querySelectorAll("video[data-vdl-id]")].find((v) => v.clientWidth >= 120);
    if (local) {
      const r = startRecord(local.dataset.vdlId);
      if (!r.ok) toast(r.error);
      return;
    }
    toast("No downloadable source found yet. Press play, then try again or open the extension popup.");
  }

  // ---------- recording fallback (for blob/MSE players) ----------
  function startRecord(vid) {
    const v = document.querySelector('video[data-vdl-id="' + vid + '"]');
    if (!v) return { ok: false, error: "Video not found in this frame." };
    if (recorder) return { ok: false, error: "Already recording." };
    const cap = v.captureStream || v.mozCaptureStream;
    if (!cap) return { ok: false, error: "This browser can't capture the video." };
    let stream;
    try { stream = cap.call(v); } catch (e) { return { ok: false, error: "Capture blocked: " + e.message }; }
    const mime = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"].find((m) => MediaRecorder.isTypeSupported(m));
    const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    const chunks = [];
    const startedAt = Date.now();
    mr.ondataavailable = (e) => e.data && e.data.size && chunks.push(e.data);
    const tick = setInterval(() => {
      const s = Math.round((Date.now() - startedAt) / 1000);
      root.getElementById("rt").textContent = "● Recording " + Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
    }, 500);
    mr.onstop = () => {
      clearInterval(tick);
      v.removeEventListener("ended", onEnd);
      bar.style.display = "none";
      recorder = null;
      if (!chunks.length) return toast("Nothing was recorded.");
      const blob = new Blob(chunks, { type: "video/webm" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = (document.title || "video").replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 80) + ".webm";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
      toast("Recording saved.");
    };
    const onEnd = () => mr.state !== "inactive" && mr.stop();
    v.addEventListener("ended", onEnd);
    ensureUI();
    bar.style.display = "block";
    mr.start(1000);
    recorder = mr;
    v.play().catch(() => {});
    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
    if (msg.type === "record") sendResponse(startRecord(msg.vid));
    else if (msg.type === "stopRecord") { recorder && recorder.stop(); sendResponse({ ok: true }); }
    return false;
  });
})();
