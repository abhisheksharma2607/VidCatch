const $ = (id) => document.getElementById(id);
let tabId;

const fmtSize = (n) => !n ? "" : n > 1e9 ? (n / 1e9).toFixed(2) + " GB" : n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.round(n / 1e3) + " KB";
const host = (u) => { try { return new URL(u).host; } catch (_) { return ""; } };
const LABEL = { file: "FILE", hls: "HLS STREAM", blob: "PLAYER (RECORD)", dash: "DASH" };

async function load() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab.id;
  const list = (await chrome.runtime.sendMessage({ type: "getList", tabId })) || [];
  render(list.sort((a, b) => b.ts - a.ts));
}

function render(list) {
  const el = $("list");
  el.innerHTML = "";
  $("sub").textContent = list.length ? list.length + " video source(s) found" : "No videos found yet";
  if (!list.length) {
    el.innerHTML = '<div class="empty">Nothing detected yet.<br>Press <b>play</b> on the video, wait a few seconds, then press ↻.</div>';
    return;
  }
  for (const it of list) {
    const d = document.createElement("div");
    d.className = "item";
    const dur = it.duration ? " · " + Math.floor(it.duration / 60) + "m" + (it.duration % 60) + "s" : "";
    d.innerHTML = `<div class="top"><span class="tag ${it.kind}">${LABEL[it.kind] || it.kind}</span>
      <span class="small">${fmtSize(it.size)}${dur} ${host(it.url.startsWith("record:") ? it.page : it.url)}</span></div>
      <div class="url"></div><div class="btns"></div>`;
    d.querySelector(".url").textContent = it.kind === "blob" ? (it.title || "Video in player") : it.url;
    const btns = d.querySelector(".btns");

    const main = document.createElement("button");
    main.className = "p";
    if (it.kind === "blob") {
      main.textContent = "● Record & save";
      main.onclick = async () => {
        const r = await chrome.tabs.sendMessage(tabId, { type: "record", vid: it.vid }, { frameId: it.frameId });
        if (r && r.ok) window.close(); else $("msg").textContent = (r && r.error) || "Could not start recording";
      };
    } else if (it.kind === "dash") {
      main.textContent = "Not supported"; main.disabled = true;
    } else {
      main.textContent = it.kind === "hls" ? "⬇ Download stream" : "⬇ Download";
      main.onclick = async () => {
        const r = await chrome.runtime.sendMessage({ type: "download", item: it });
        if (r && r.ok) { $("msg").textContent = ""; main.textContent = "✓ Started"; }
        else $("msg").textContent = (r && r.error) || "Download failed";
      };
    }
    btns.appendChild(main);

    if (it.kind !== "blob") {
      const cp = document.createElement("button");
      cp.textContent = "Copy link";
      cp.onclick = () => navigator.clipboard.writeText(it.url).then(() => (cp.textContent = "Copied"));
      btns.appendChild(cp);
    }
    el.appendChild(d);
  }
}

$("refresh").onclick = load;
$("clear").onclick = async () => { await chrome.runtime.sendMessage({ type: "clear", tabId }); load(); };
load();
