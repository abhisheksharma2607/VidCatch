// HLS (.m3u8) downloader. Supports master playlists, AES-128 encrypted streams,
// and fMP4 (EXT-X-MAP). DRM-protected (SAMPLE-AES / Widevine / FairPlay) is NOT supported.
const params = new URLSearchParams(location.search);
const srcUrl = params.get("u");
const ref = params.get("r") || "";
const title = params.get("t") || "video";
const $ = (id) => document.getElementById(id);
const log = (m) => ($("log").textContent = m);
const fail = (m) => { $("err").textContent = "Error: " + m; $("go").disabled = false; };

$("src").textContent = srcUrl;
let cachedText = null;

async function getText(u) {
  const r = await fetch(u, { credentials: "include" });
  if (!r.ok) throw new Error("HTTP " + r.status + " while loading " + u);
  return r.text();
}
async function getBuf(u, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(u, { credentials: "include" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.arrayBuffer();
    } catch (e) { last = e; await new Promise((s) => setTimeout(s, 600 * (i + 1))); }
  }
  throw new Error("Failed to fetch " + u + " (" + last.message + ")");
}

function parseAttrs(s) {
  const o = {}; const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g; let m;
  while ((m = re.exec(s))) o[m[1]] = m[2].replace(/^"|"$/g, "");
  return o;
}
const abs = (u, base) => new URL(u, base).href;

function parseMaster(text, base) {
  const lines = text.split(/\r?\n/), out = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("#EXT-X-STREAM-INF:")) {
      const a = parseAttrs(lines[i].slice(18));
      let j = i + 1; while (j < lines.length && (!lines[j].trim() || lines[j].startsWith("#"))) j++;
      if (lines[j]) out.push({ url: abs(lines[j].trim(), base), bw: +a.BANDWIDTH || 0, res: a.RESOLUTION || "" });
    }
  }
  return out.sort((x, y) => y.bw - x.bw);
}

function parseMedia(text, base) {
  const lines = text.split(/\r?\n/);
  let seq = 0, key = null, map = null; const segs = [];
  for (const raw of lines) {
    const l = raw.trim();
    if (l.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = parseInt(l.split(":")[1], 10) || 0;
    else if (l.startsWith("#EXT-X-KEY:")) {
      const a = parseAttrs(l.slice(11));
      if (a.METHOD === "NONE") key = null;
      else if (a.METHOD !== "AES-128" || (a.KEYFORMAT && a.KEYFORMAT !== "identity"))
        throw new Error("This stream is DRM-protected (" + a.METHOD + (a.KEYFORMAT ? ", " + a.KEYFORMAT : "") + "). It can't be downloaded.");
      else key = { uri: abs(a.URI, base), iv: a.IV || null };
    } else if (l.startsWith("#EXT-X-MAP:")) map = abs(parseAttrs(l.slice(11)).URI, base);
    else if (l && !l.startsWith("#")) segs.push({ url: abs(l, base), key, seq: seq++ });
  }
  return { segs, map, live: !text.includes("#EXT-X-ENDLIST") };
}

const keyCache = new Map();
async function getKey(uri) {
  if (!keyCache.has(uri)) {
    keyCache.set(uri, getBuf(uri).then((b) => crypto.subtle.importKey("raw", b, "AES-CBC", false, ["decrypt"])));
  }
  return keyCache.get(uri);
}
function ivFor(seg) {
  const iv = new Uint8Array(16);
  if (seg.key.iv) {
    const hex = seg.key.iv.replace(/^0x/i, "").padStart(32, "0");
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else new DataView(iv.buffer).setUint32(12, seg.seq);
  return iv;
}

async function fetchSeg(seg) {
  let buf = await getBuf(seg.url);
  if (seg.key) buf = await crypto.subtle.decrypt({ name: "AES-CBC", iv: ivFor(seg) }, await getKey(seg.key.uri), buf);
  return buf;
}

const safe = (s) => s.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "video";

async function run(playlistUrl) {
  $("go").disabled = true; $("err").textContent = "";
  try {
    const text = playlistUrl === srcUrl && cachedText ? cachedText : await getText(playlistUrl);
    const { segs, map, live } = parseMedia(text, playlistUrl);
    if (!segs.length) throw new Error("Playlist has no segments.");
    const parts = new Array(segs.length + (map ? 1 : 0));
    let offset = 0;
    if (map) { parts[0] = new Blob([await getBuf(map)]); offset = 1; }
    let done = 0, bytes = 0, next = 0;
    $("pg").hidden = false; $("pg").max = segs.length;
    if (live) log("Live stream detected: downloading what is available right now…");
    const worker = async () => {
      while (next < segs.length) {
        const i = next++;
        const buf = await fetchSeg(segs[i]);
        parts[i + offset] = new Blob([buf]);
        bytes += buf.byteLength; done++;
        $("pg").value = done;
        log("Downloaded " + done + " / " + segs.length + " segments (" + (bytes / 1e6).toFixed(1) + " MB)");
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    const isMp4 = !!map;
    const blob = new Blob(parts, { type: isMp4 ? "video/mp4" : "video/mp2t" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = safe(title) + (isMp4 ? ".mp4" : ".ts");
    document.body.appendChild(a); a.click();
    log("Done ✓  Saved " + a.download + " (" + (blob.size / 1e6).toFixed(1) + " MB)");
    $("go").disabled = false;
  } catch (e) { fail(e.message); }
}

(async () => {
  try {
    await chrome.runtime.sendMessage({ type: "setReferer", ref });
    cachedText = await getText(srcUrl);
    const sel = $("q"); sel.innerHTML = "";
    if (cachedText.includes("#EXT-X-STREAM-INF")) {
      const v = parseMaster(cachedText, srcUrl);
      v.forEach((x, i) => {
        const o = document.createElement("option");
        o.value = x.url;
        o.textContent = (x.res || "Quality " + (i + 1)) + (x.bw ? "  (" + Math.round(x.bw / 1000) + " kbps)" : "") + (i === 0 ? "  – best" : "");
        sel.appendChild(o);
      });
      log("Choose a quality and press Start.");
    } else {
      const o = document.createElement("option"); o.value = srcUrl; o.textContent = "Original"; sel.appendChild(o);
      log("Ready.");
    }
    $("go").disabled = false;
    $("go").onclick = () => run(sel.value);
  } catch (e) { fail(e.message); }
})();
