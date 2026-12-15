const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", currentKeyword: 0, currentPage: 1, results: {}, windowId: null };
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
    const totalSteps = scanState.keywords.length * MAX_PAGES;
    const currentStep = scanState.currentKeyword * MAX_PAGES + (scanState.currentPage - 1);
    sendResponse({
      active: scanState.active,
      trackerId: scanState.trackerId,
      current: scanState.currentKeyword,
      total: scanState.keywords.length,
      keyword: scanState.keywords[scanState.currentKeyword] || "",
      page: scanState.currentPage,
      totalSteps,
      currentStep,
      queueRemaining: scanQueue.length,
    });
  }
  if (msg.type === "AMAZON_RESULTS") {
    handleAmazonResults(msg.results, msg.page, sender.tab.id);
    sendResponse({ ok: true });
  }
  return false;
});

let onFinishCallback = null;

async function startScan(msg, onFinish) {
  if (scanState.active) return;
  onFinishCallback = onFinish || null;
  const { trackerId, keywords, asins, marketplace } = msg;
  console.log("[RR] Scanning:", trackerId, keywords.length, "keywords in hidden window");

  scanState = { active: true, trackerId, keywords, asins, marketplace, currentKeyword: 0, currentPage: 1, results: {}, windowId: null };

  try { await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" }); } catch (e) {}

  // Create a minimized window - invisible to user
  chrome.windows.create({
    url: "about:blank",
    state: "minimized",
    focused: false,
    width: 400,
    height: 300,
  }, (win) => {
    if (chrome.runtime.lastError) {
      console.error("[RR] Window error:", chrome.runtime.lastError.message);
      // Fallback: scan in current window with inactive tabs
      scanState.windowId = null;
      scanNextPage();
      return;
    }
    scanState.windowId = win.id;
    // Remove the about:blank tab
    if (win.tabs && win.tabs[0]) {
      chrome.tabs.remove(win.tabs[0].id, () => {});
    }
    scanNextPage();
  });
}

function scanNextPage() {
  if (scanState.currentKeyword >= scanState.keywords.length) {
    finishScan();
    return;
  }

  const keyword = scanState.keywords[scanState.currentKeyword];

  // Skip remaining pages if all ASINs found
  if (scanState.currentPage > 1) {
    const found = scanState.results[keyword] || [];
    const upperAsins = scanState.asins.map(a => a.toUpperCase());
    if (upperAsins.every(a => found.some(r => r.asin === a))) {
      console.log(`[RR] All ASINs found for "${keyword}" - skip remaining pages`);
      scanState.currentKeyword++;
      scanState.currentPage = 1;
      setTimeout(scanNextPage, 300);
      return;
    }
  }

  const url = `https://www.${scanState.marketplace}/s?k=${encodeURIComponent(keyword)}&page=${scanState.currentPage}`;
  console.log(`[RR] "${keyword}" pg ${scanState.currentPage}/${MAX_PAGES} (kw ${scanState.currentKeyword + 1}/${scanState.keywords.length})`);

  const opts = { url, active: false };
  if (scanState.windowId) opts.windowId = scanState.windowId;

  chrome.tabs.create(opts, (tab) => {
    if (chrome.runtime.lastError) {
      console.error("[RR] Tab error:", chrome.runtime.lastError.message);
      moveToNextPage();
      return;
    }
    scanState._tabId = tab.id;
    setTimeout(() => {
      if (scanState._tabId === tab.id && scanState.active) {
        console.log(`[RR] Timeout: "${keyword}" pg ${scanState.currentPage}`);
        try { chrome.tabs.remove(tab.id); } catch (e) {}
        moveToNextPage();
      }
    }, 15000);
  });
}

function moveToNextPage() {
  if (scanState.currentPage < MAX_PAGES) {
    scanState.currentPage++;
  } else {
    scanState.currentKeyword++;
    scanState.currentPage = 1;
  }
  const delay = 800 + Math.random() * 1200;
  setTimeout(scanNextPage, delay);
}

function handleAmazonResults(results, page, tabId) {
  const keyword = scanState.keywords[scanState.currentKeyword];
  if (!keyword) return;

  if (!scanState.results[keyword]) scanState.results[keyword] = [];
  scanState.results[keyword] = scanState.results[keyword].concat(results);

  console.log(`[RR] ${results.length} results for "${keyword}" pg ${page} (total: ${scanState.results[keyword].length})`);
  scanState._tabId = null;
  try { chrome.tabs.remove(tabId); } catch (e) {}
  moveToNextPage();
}

async function finishScan() {
  // Close hidden window
  if (scanState.windowId) {
    try { chrome.windows.remove(scanState.windowId); } catch (e) {}
    scanState.windowId = null;
  }

  console.log("[RR] Done:", scanState.trackerId, Object.keys(scanState.results).length, "keywords");
  const payload = { trackerId: scanState.trackerId, asins: scanState.asins, results: scanState.results, scannedAt: new Date().toISOString() };

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(`${API_BASE}/api/submit-scan/${scanState.trackerId}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      const text = await resp.text();
      try { console.log("[RR] Submitted:", JSON.parse(text)); } catch (e) { console.log("[RR] Response (non-JSON):", text.substring(0, 100)); }
      if (resp.ok) break;
      if (attempt < 3) await new Promise(r => setTimeout(r, 5000));
    } catch (e) {
      console.error("[RR] Submit error (attempt " + attempt + "):", e.message);
      if (attempt < 3) await new Promise(r => setTimeout(r, 5000));
    }
  }

  scanState.active = false;
  if (onFinishCallback) { const cb = onFinishCallback; onFinishCallback = null; cb(); }
}
