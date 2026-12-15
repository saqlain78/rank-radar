const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", currentKeyword: 0, currentPage: 1, results: {}, windowId: null };
let tabKeywordMap = {};
let scanQueue = [];

chrome.runtime.onStartup.addListener(() => autoScanAll());
chrome.runtime.onInstalled.addListener(() => autoScanAll());

async function autoScanAll() {
  const data = await chrome.storage.local.get("trackers");
  const trackers = data.trackers || [];
  if (!trackers.length) return;

  for (const t of trackers) {
    try {
      const resp = await fetch(`${API_BASE}/api/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: t.name, marketplace: t.marketplace, asins: t.asins.join(","), keywords: t.keywords.join("\n") }),
      });
      if (resp.ok) t.trackerId = (await resp.json()).id;
    } catch (e) {}
  }
  await chrome.storage.local.set({ trackers });
  scanQueue = trackers.map(t => ({ trackerId: t.trackerId, keywords: t.keywords, asins: t.asins, marketplace: t.marketplace }));
  scanNext();
}

function scanNext() {
  if (!scanQueue.length) return;
  startScan(scanQueue.shift(), () => scanNext());
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "START_SCAN") {
    sendResponse({ ok: true });
    startScan(msg);
  }
  if (msg.type === "GET_STATUS") {
    sendResponse({
      active: scanState.active,
      trackerId: scanState.trackerId,
      current: scanState.currentKeyword,
      total: scanState.keywords.length,
      keyword: scanState.keywords[scanState.currentKeyword] || "",
      page: scanState.currentPage,
      totalSteps: scanState.keywords.length * MAX_PAGES,
      currentStep: scanState.currentKeyword * MAX_PAGES + (scanState.currentPage - 1),
      queueRemaining: scanQueue.length,
    });
  }
  if (msg.type === "AMAZON_RESULTS") {
    handleAmazonResults(msg.results, msg.page, sender.tab.id);
    sendResponse({ ok: true });
  }
  return true;
});

let onFinishCallback = null;
let pendingTab = null;

async function startScan(msg, onFinish) {
  if (scanState.active) return;
  onFinishCallback = onFinish || null;
  const { trackerId, keywords, asins, marketplace } = msg;
  console.log("[RR] Scanning:", trackerId, keywords.length, "keywords");

  scanState = { active: true, trackerId, keywords, asins, marketplace, currentKeyword: 0, currentPage: 1, results: {}, windowId: null };
  tabKeywordMap = {};
  pendingTab = null;

  try { await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" }); } catch (e) {}

  // Create incognito window, then minimize - invisible to user
  chrome.windows.create({
    url: "about:blank",
    incognito: true,
    focused: false,
  }, (win) => {
    if (chrome.runtime.lastError) {
      console.log("[RR] Incognito failed, trying normal window:", chrome.runtime.lastError.message);
      // Fallback: normal window
      chrome.windows.create({ url: "about:blank", focused: false }, (win2) => {
        if (chrome.runtime.lastError || !win2) {
          console.log("[RR] All window creation failed, using current window");
          scanNextPage();
          return;
        }
        scanState.windowId = win2.id;
        chrome.windows.update(win2.id, { state: "minimized" }, () => {
          console.log("[RR] Normal window minimized:", win2.id);
          scanNextPage();
        });
      });
      return;
    }
    scanState.windowId = win.id;
    chrome.windows.update(win.id, { state: "minimized" }, () => {
      console.log("[RR] Incognito window minimized:", win.id);
      scanNextPage();
    });
  });
}

function scanNextPage() {
  if (!scanState.active) return;
  if (scanState.currentKeyword >= scanState.keywords.length) { finishScan(); return; }

  const keyword = scanState.keywords[scanState.currentKeyword];
  const page = scanState.currentPage;

  if (page > 1) {
    const found = scanState.results[keyword] || [];
    const upper = scanState.asins.map(a => a.toUpperCase());
    if (upper.every(a => found.some(r => r.asin === a))) {
      console.log(`[RR] All ASINs found for "${keyword}" - skipping`);
      scanState.currentKeyword++;
      scanState.currentPage = 1;
      setTimeout(scanNextPage, 300);
      return;
    }
  }

  const url = `https://www.${scanState.marketplace}/s?k=${encodeURIComponent(keyword)}&page=${page}`;
  console.log(`[RR] "${keyword}" pg ${page}/${MAX_PAGES} (kw ${scanState.currentKeyword + 1}/${scanState.keywords.length})`);

  const opts = { url, active: false };
  if (scanState.windowId) opts.windowId = scanState.windowId;

  chrome.tabs.create(opts, (tab) => {
    if (chrome.runtime.lastError) {
      const errMsg = chrome.runtime.lastError.message;
      console.error("[RR] Tab error:", errMsg);
      // If window gone, clear it and retry in current window
      if (errMsg.includes("No window")) {
        scanState.windowId = null;
        chrome.tabs.create({ url, active: false }, (tab2) => {
          if (chrome.runtime.lastError) { advanceScan(); return; }
          setupTabWatcher(tab2, keyword, page);
        });
        return;
      }
      advanceScan();
      return;
    }
    setupTabWatcher(tab, keyword, page);
  });
}

function setupTabWatcher(tab, keyword, page) {
  tabKeywordMap[tab.id] = keyword;
  pendingTab = tab.id;
  setTimeout(() => {
    if (pendingTab === tab.id && scanState.active) {
      console.log(`[RR] Timeout: "${keyword}" pg ${page}`);
      delete tabKeywordMap[tab.id];
      chrome.tabs.remove(tab.id, () => chrome.runtime.lastError);
      advanceScan();
    }
  }, 20000);
}

let advancing = false;
function advanceScan() {
  if (advancing) return;
  advancing = true;
  if (scanState.currentPage < MAX_PAGES) {
    scanState.currentPage++;
  } else {
    scanState.currentKeyword++;
    scanState.currentPage = 1;
  }
  const delay = 800 + Math.random() * 1200;
  setTimeout(() => { advancing = false; scanNextPage(); }, delay);
}

function handleAmazonResults(results, page, tabId) {
  const keyword = tabKeywordMap[tabId];
  if (!keyword) {
    console.log("[RR] Results from unknown tab", tabId, "- ignoring");
    chrome.tabs.remove(tabId, () => chrome.runtime.lastError);
    return;
  }

  if (!scanState.results[keyword]) scanState.results[keyword] = [];
  scanState.results[keyword] = scanState.results[keyword].concat(results);

  console.log(`[RR] ${results.length} results for "${keyword}" pg ${page} (total: ${scanState.results[keyword].length})`);

  delete tabKeywordMap[tabId];
  pendingTab = null;
  chrome.tabs.remove(tabId, () => chrome.runtime.lastError);
  advanceScan();
}

async function finishScan() {
  if (scanState.windowId) {
    chrome.windows.remove(scanState.windowId, () => chrome.runtime.lastError);
    scanState.windowId = null;
  }

  const kwCount = Object.keys(scanState.results).length;
  const totalResults = Object.values(scanState.results).reduce((s, arr) => s + arr.length, 0);
  console.log("[RR] Done:", scanState.trackerId, kwCount, "keywords,", totalResults, "total results");

  if (totalResults === 0) {
    console.error("[RR] WARNING: 0 results collected! Content script may not be running.");
  }

  const payload = { trackerId: scanState.trackerId, asins: scanState.asins, results: scanState.results, scannedAt: new Date().toISOString() };

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(`${API_BASE}/api/submit-scan/${scanState.trackerId}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      const text = await resp.text();
      try { console.log("[RR] Submitted:", JSON.parse(text)); } catch (e) { console.log("[RR] Response:", text.substring(0, 200)); }
      if (resp.ok) break;
      if (attempt < 3) await new Promise(r => setTimeout(r, 5000));
    } catch (e) {
      console.error("[RR] Submit attempt " + attempt + ":", e.message);
      if (attempt < 3) await new Promise(r => setTimeout(r, 5000));
    }
  }

  scanState.active = false;
  if (onFinishCallback) { const cb = onFinishCallback; onFinishCallback = null; cb(); }
}
