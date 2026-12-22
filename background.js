// VidCatch - background service worker
// Sniffs media network requests, stores them per tab (in storage.session so it
// survives service-worker sleep), and performs downloads.

const SEGMENT_RE = /\.(ts|m4s|aac|vtt|srt|webvtt|key)(\?|#|$)/i;
const MEDIA_EXT_RE = /\.(mp4|webm|m4v|mov|mkv|avi|flv|3gp|m3u8|mpd)(\?|#|$)/i;
const HLS_CT_RE = /^(application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/(x-)?mpegurl)/i;
const DASH_CT_RE = /^application\/dash\+xml/i;
const MIN_FILE_SIZE = 30 * 1024; // ignore tiny files (ads, pixels, previews)

// ---- tiny serial queue so concurrent events don't overwrite each other ----
let chain = Promise.resolve();
function queue(fn) {
  chain = chain.then(fn).catch((e) => console.warn("[vdl]", e));
  return chain;
}

const key = (tabId) => "tab_" + tabId;

async function getList(tabId) {
  const r = await chrome.storage.session.get(key(tabId));
  return r[key(tabId)] || [];
}

async function setList(tabId, list) {
  await chrome.storage.session.set({ [key(tabId)]: list });
  try {
    await chrome.action.setBadgeText({ tabId, text: list.length ? String(list.length) : "" });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#e11d48" });
  } catch (_) {}
}

function kindFromUrl(url, ct) {
  if (/\.m3u8(\?|#|$)/i.test(url) || HLS_CT_RE.test(ct || "")) return "hls";
  if (/\.mpd(\?|#|$)/i.test(url) || DASH_CT_RE.test(ct || "")) return "dash";
  return "file";
}

async function addItem(tabId, item) {
  if (tabId == null || tabId < 0) return;
  const list = await getList(tabId);
  const existing = list.find((i) => i.url === item.url);
  if (existing) {
    // refresh size info if we learned more
    if (item.size && (!existing.size || item.size > existing.size)) existing.size = item.size;
    await setList(tabId, list);
    return;
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    item.title = item.title || tab.title || "video";
    item.page = item.page || tab.url || "";
  } catch (_) {}
  item.ts = Date.now();
  list.push(item);
  if (list.length > 60) list.shift();
  await setList(tabId, list);
}

// ---- clear list on a real page navigation ----
chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.type === "main_frame") queue(() => setList(d.tabId, []));
  },
  { urls: ["<all_urls>"], types: ["main_frame"] }
);

chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove(key(tabId)));

// ---- network sniffer ----
chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    const url = d.url || "";
    if (!/^https?:/i.test(url)) return;
    if (SEGMENT_RE.test(url.split("?")[0] + (url.includes("?") ? "?" : ""))) return;

    const h = {};
    for (const x of d.responseHeaders || []) h[x.name.toLowerCase()] = x.value;
    const ct = (h["content-type"] || "").split(";")[0].trim();

    const isMedia =
      d.type === "media" ||
      MEDIA_EXT_RE.test(url) ||
      /^video\//i.test(ct) ||
      HLS_CT_RE.test(ct) ||
      DASH_CT_RE.test(ct);
    if (!isMedia) return;
    if (/^(image|text\/html|text\/css|application\/javascript)/i.test(ct)) return;

    let size = 0;
    const cr = /\/(\d+)\s*$/.exec(h["content-range"] || "");
    if (cr) size = parseInt(cr[1], 10);
    else if (h["content-length"]) size = parseInt(h["content-length"], 10) || 0;

    const kind = kindFromUrl(url, ct);
    if (kind === "file" && size && size < MIN_FILE_SIZE) return;

    queue(() =>
      addItem(d.tabId, {
        url,
        kind,
        size,
        mime: ct,
        page: d.documentUrl || d.initiator || "",
        frameId: d.frameId,
      })
    );
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// ---- Referer / Origin spoofing for requests made by this extension ----
// Many CDNs refuse requests that don't look like they came from the original page.
async function setReferer(ref) {
  const remove = [1, 2];
  if (!ref) {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: remove });
    return;
  }
  let origin;
  try { origin = new URL(ref).origin; } catch (_) { return; }
  const initiatorDomains = [chrome.runtime.id];
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: remove,
    addRules: [
      {
        id: 1, priority: 1,
        action: { type: "modifyHeaders", requestHeaders: [{ header: "referer", operation: "set", value: ref }] },
        condition: { urlFilter: "|http", initiatorDomains, resourceTypes: ["xmlhttprequest", "other", "media"] },
      },
      {
        id: 2, priority: 1,
        action: { type: "modifyHeaders", requestHeaders: [{ header: "origin", operation: "set", value: origin }] },
        condition: { urlFilter: "|http", initiatorDomains, resourceTypes: ["xmlhttprequest"] },
      },
    ],
  });
}

function safeName(s) {
  return (s || "video")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || "video";
}

function extFor(item) {
  const m = /\.(mp4|webm|m4v|mov|mkv|avi|flv|3gp)(\?|#|$)/i.exec(item.url);
  if (m) return m[1].toLowerCase();
  if (/webm/i.test(item.mime || "")) return "webm";
  return "mp4";
}

async function startDownload(item) {
  if (item.kind === "hls") {
    const u =
      chrome.runtime.getURL("hls.html") +
      "?u=" + encodeURIComponent(item.url) +
      "&r=" + encodeURIComponent(item.page || "") +
      "&t=" + encodeURIComponent(item.title || "video");
    await chrome.tabs.create({ url: u });
    return { ok: true };
  }
  if (item.kind === "dash") {
    return { ok: false, error: "DASH (.mpd) streams are not supported. Try the 'Record' option or yt-dlp." };
  }
  await setReferer(item.page);
  return new Promise((resolve) => {
    chrome.downloads.download(
      { url: item.url, filename: safeName(item.title) + "." + extFor(item), saveAs: false },
      (id) => {
        if (chrome.runtime.lastError || id === undefined) {
          resolve({ ok: false, error: (chrome.runtime.lastError && chrome.runtime.lastError.message) || "Download failed" });
        } else resolve({ ok: true, id });
      }
    );
  });
}

// ---- messages from content script / popup / hls page ----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case "dom": {
        const tabId = sender.tab && sender.tab.id;
        for (const it of msg.items || []) {
          await queue(() =>
            addItem(tabId, { ...it, frameId: sender.frameId, title: msg.title, page: msg.page })
          );
        }
        sendResponse({ ok: true });
        break;
      }
      case "getList": {
        const tabId = msg.tabId != null ? msg.tabId : sender.tab && sender.tab.id;
        await chain;
        sendResponse(await getList(tabId));
        break;
      }
      case "download":
        sendResponse(await startDownload(msg.item));
        break;
      case "setReferer":
        await setReferer(msg.ref);
        sendResponse({ ok: true });
        break;
      case "clear":
        await queue(() => setList(msg.tabId, []));
        sendResponse({ ok: true });
        break;
      default:
        sendResponse(null);
    }
  })();
  return true; // async response
});
