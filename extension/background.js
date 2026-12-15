const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 5;

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", currentKeyword: 0, currentPage: 1, results: {} };
let scanQueue = [];

// Auto-scan all trackers when Chrome starts
chrome.runtime.onStartup.addListener(() => {
  console.log("[RR] Chrome started - auto scanning all trackers");
  autoScanAll();
});

// Also auto-scan when extension is installed/updated
chrome.runtime.onInstalled.addListener(() => {
  console.log("[RR] Extension installed/updated - auto scanning all trackers");
  autoScanAll();
});

async function autoScanAll() {
  const data = await chrome.storage.local.get("trackers");
  const trackers = data.trackers || [];
  if (trackers.length === 0) {
    console.log("[RR] No trackers to scan");
    return;
  }

  console.log("[RR] Auto-scanning", trackers.length, "trackers");

  // First re-create all trackers on server (DB may have reset)
  for (const t of trackers) {
    try {
      const resp = await fetch(`${API_BASE}/api/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: t.name,
          marketplace: t.marketplace,
          asins: t.asins.join(","),
          keywords: t.keywords.join("\n"),
        }),
      });
      if (resp.ok) {
        const result = await resp.json();
        t.trackerId = result.id;
      }
    } catch (e) {
      console.error("[RR] Failed to re-create tracker:", t.name, e.message);
    }
  }
  // Save updated tracker IDs
  await chrome.storage.local.set({ trackers });

  // Queue all trackers for scanning
  scanQueue = trackers.map(t => ({
    trackerId: t.trackerId,
    keywords: t.keywords,
    asins: t.asins,
    marketplace: t.marketplace,
  }));

  // Start scanning first in queue
  scanNext();
}

function scanNext() {
  if (scanQueue.length === 0) {
    console.log("[RR] All trackers scanned!");
    return;
  }
  const next = scanQueue.shift();
  startScan(next, () => scanNext());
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
  console.log("[RR] Scanning:", trackerId, keywords.length, "keywords,", asins.length, "ASINs, pages:", MAX_PAGES);

  scanState = {
    active: true,
    trackerId,
    keywords,
    asins,
    marketplace,
    currentKeyword: 0,
    currentPage: 1,
    results: {},
  };

  try {
    await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" });
  } catch (e) {}
  scanNextPage();
}

function scanNextPage() {
  if (scanState.currentKeyword >= scanState.keywords.length) {
    finishScan();
    return;
  }

  const keyword = scanState.keywords[scanState.currentKeyword];
  const mp = scanState.marketplace;
  const page = scanState.currentPage;
  const url = `https://www.${mp}/s?k=${encodeURIComponent(keyword)}&page=${page}`;

  console.log(`[RR] "${keyword}" pg ${page}/${MAX_PAGES} (kw ${scanState.currentKeyword + 1}/${scanState.keywords.length})`);

  chrome.tabs.create({ url, active: false }, (tab) => {
    if (chrome.runtime.lastError) {
      console.error("[RR] Tab error:", chrome.runtime.lastError.message);
      moveToNextPage();
      return;
    }
    scanState._tabId = tab.id;
    setTimeout(() => {
      if (scanState._tabId === tab.id && scanState.active) {
        console.log(`[RR] Timeout: "${keyword}" pg ${page}`);
        try { chrome.tabs.remove(tab.id); } catch (e) {}
        moveToNextPage();
      }
    }, 30000);
  });
}

function moveToNextPage() {
  if (scanState.currentPage < MAX_PAGES) {
    scanState.currentPage++;
  } else {
    scanState.currentKeyword++;
    scanState.currentPage = 1;
  }
  const delay = 1500 + Math.random() * 2000;
  setTimeout(scanNextPage, delay);
}

function handleAmazonResults(results, page, tabId) {
  const keyword = scanState.keywords[scanState.currentKeyword];
  if (!keyword) return;

  if (!scanState.results[keyword]) scanState.results[keyword] = [];
  scanState.results[keyword] = scanState.results[keyword].concat(results);

  console.log(`[RR] Got ${results.length} for "${keyword}" pg ${page} (total: ${scanState.results[keyword].length})`);
  scanState._tabId = null;

  try { chrome.tabs.remove(tabId); } catch (e) {}
  moveToNextPage();
}

async function finishScan() {
  console.log("[RR] Scan done for", scanState.trackerId, "-", Object.keys(scanState.results).length, "keywords");
  const payload = {
    trackerId: scanState.trackerId,
    asins: scanState.asins,
    results: scanState.results,
    scannedAt: new Date().toISOString(),
  };

  try {
    const resp = await fetch(`${API_BASE}/api/submit-scan/${scanState.trackerId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    console.log("[RR] Submitted:", data);
  } catch (e) {
    console.error("[RR] Submit error:", e);
  }

  scanState.active = false;

  if (onFinishCallback) {
    const cb = onFinishCallback;
    onFinishCallback = null;
    cb();
  }
}
