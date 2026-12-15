const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", currentKeyword: 0, currentPage: 1, results: {} };
let tabKeywordMap = {};
let scanQueue = [];

chrome.runtime.onStartup.addListener(() => autoScanAll());

async function autoScanAll() {
  const data = await chrome.storage.local.get("trackers");
  const trackers = data.trackers || [];
  if (!trackers.length) return;

  // Re-create trackers on server (handles DB resets) but use existing IDs
  for (const t of trackers) {
    if (!t.trackerId) continue;
    try {
      await fetch(`${API_BASE}/api/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: t.trackerId, name: t.name, marketplace: t.marketplace, asins: t.asins.join(","), keywords: t.keywords.join("\n") }),
      });
    } catch (e) {}
  }
  scanQueue = trackers.filter(t => t.trackerId).map(t => ({
    trackerId: t.trackerId, keywords: t.keywords, asins: t.asins, marketplace: t.marketplace
  }));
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

  scanState = { active: true, trackerId, keywords, asins, marketplace, currentKeyword: 0, currentPage: 1, results: {} };
  tabKeywordMap = {};
  pendingTab = null;

  try { await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" }); } catch (e) {}

  scanNextPage();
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

  function tryCreateTab(retries) {
    chrome.tabs.create({ url, active: false }, (tab) => {
      if (chrome.runtime.lastError) {
        const err = chrome.runtime.lastError.message;
        if (retries > 0 && (err.includes("cannot be edited") || err.includes("dragging"))) {
          setTimeout(() => tryCreateTab(retries - 1), 2000);
          return;
        }
        console.error("[RR] Tab error:", err);
        advanceScan();
        return;
      }
    tabKeywordMap[tab.id] = keyword;
    pendingTab = tab.id;
    setTimeout(() => {
      if (pendingTab === tab.id && scanState.active) {
        console.log(`[RR] Timeout: "${keyword}" pg ${page}`);
        delete tabKeywordMap[tab.id];
        chrome.tabs.remove(tab.id, () => chrome.runtime.lastError);
        advanceScan();
      }
    }, 15000);
    });
  }
  tryCreateTab(3);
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
  const kwCount = Object.keys(scanState.results).length;
  const totalResults = Object.values(scanState.results).reduce((s, arr) => s + arr.length, 0);
  console.log("[RR] Scan complete:", scanState.trackerId, kwCount, "keywords,", totalResults, "total results");

  const payload = { trackerId: scanState.trackerId, asins: scanState.asins, results: scanState.results, scannedAt: new Date().toISOString() };

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(`${API_BASE}/api/submit-scan/${scanState.trackerId}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      const text = await resp.text();
      console.log("[RR] Submit response:", text.substring(0, 200));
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
