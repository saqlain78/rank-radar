const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", currentKeyword: 0, currentPage: 1, results: {} };
let scanQueue = [];

chrome.runtime.onStartup.addListener(() => {
  console.log("[RR] Chrome started - auto scanning all trackers");
  autoScanAll();
});

chrome.runtime.onInstalled.addListener(() => {
  console.log("[RR] Extension installed/updated - auto scanning all trackers");
  autoScanAll();
});

async function autoScanAll() {
  const data = await chrome.storage.local.get("trackers");
  const trackers = data.trackers || [];
  if (trackers.length === 0) return;

  console.log("[RR] Auto-scanning", trackers.length, "trackers");

  for (const t of trackers) {
    try {
      const resp = await fetch(`${API_BASE}/api/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: t.name, marketplace: t.marketplace, asins: t.asins.join(","), keywords: t.keywords.join("\n") }),
      });
      if (resp.ok) { const result = await resp.json(); t.trackerId = result.id; }
    } catch (e) {
      console.error("[RR] Re-create failed:", t.name, e.message);
    }
  }
  await chrome.storage.local.set({ trackers });

  scanQueue = trackers.map(t => ({ trackerId: t.trackerId, keywords: t.keywords, asins: t.asins, marketplace: t.marketplace }));
  scanNext();
}

function scanNext() {
  if (scanQueue.length === 0) { console.log("[RR] All trackers scanned!"); return; }
  startScan(scanQueue.shift(), () => scanNext());
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "START_SCAN") {
    sendResponse({ ok: true });
    startScan(msg);
  }
  if (msg.type === "GET_STATUS") {
    const kw = scanState.currentKeyword;
    const total = scanState.keywords.length;
    sendResponse({
      active: scanState.active,
      trackerId: scanState.trackerId,
      current: kw,
      total,
      keyword: scanState.keywords[kw] || "",
      page: scanState.currentPage,
      totalSteps: total * MAX_PAGES,
      currentStep: kw * MAX_PAGES + (scanState.currentPage - 1),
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
  console.log("[RR] Scanning:", trackerId, keywords.length, "kws,", asins.length, "ASINs");

  scanState = { active: true, trackerId, keywords, asins, marketplace, currentKeyword: 0, currentPage: 1, results: {} };

  try { await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" }); } catch (e) {}
  scanNextPage();
}

function allAsinsFound(keyword) {
  const found = scanState.results[keyword] || [];
  return scanState.asins.every(a => found.some(r => r.asin === a.toUpperCase()));
}

function scanNextPage() {
  if (scanState.currentKeyword >= scanState.keywords.length) { finishScan(); return; }

  const keyword = scanState.keywords[scanState.currentKeyword];

  // Skip remaining pages if all ASINs already found for this keyword
  if (scanState.currentPage > 1 && allAsinsFound(keyword)) {
    console.log(`[RR] All ASINs found for "${keyword}" - skipping remaining pages`);
    scanState.currentKeyword++;
    scanState.currentPage = 1;
    setTimeout(scanNextPage, 500);
    return;
  }

  const url = `https://www.${scanState.marketplace}/s?k=${encodeURIComponent(keyword)}&page=${scanState.currentPage}`;
  console.log(`[RR] "${keyword}" pg ${scanState.currentPage}/${MAX_PAGES} (kw ${scanState.currentKeyword + 1}/${scanState.keywords.length})`);

  chrome.tabs.create({ url, active: false }, (tab) => {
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
  console.log("[RR] Done:", scanState.trackerId, Object.keys(scanState.results).length, "keywords");
  const payload = { trackerId: scanState.trackerId, asins: scanState.asins, results: scanState.results, scannedAt: new Date().toISOString() };

  try {
    const resp = await fetch(`${API_BASE}/api/submit-scan/${scanState.trackerId}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    console.log("[RR] Submitted:", await resp.json());
  } catch (e) {
    console.error("[RR] Submit error:", e);
  }

  scanState.active = false;
  if (onFinishCallback) { const cb = onFinishCallback; onFinishCallback = null; cb(); }
}
