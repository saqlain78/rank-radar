const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 5;

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", currentKeyword: 0, currentPage: 1, results: {} };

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
    });
  }
  if (msg.type === "AMAZON_RESULTS") {
    handleAmazonResults(msg.results, msg.page, sender.tab.id);
    sendResponse({ ok: true });
  }
  return false;
});

async function startScan(msg) {
  if (scanState.active) return;

  const { trackerId, keywords, asins, marketplace } = msg;
  console.log("[RR] Starting scan for", trackerId, "Keywords:", keywords.length, "ASINs:", asins.length, "Pages:", MAX_PAGES);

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

  console.log(`[RR] Keyword ${scanState.currentKeyword + 1}/${scanState.keywords.length}: "${keyword}" page ${page}/${MAX_PAGES}`);

  chrome.tabs.create({ url, active: false }, (tab) => {
    if (chrome.runtime.lastError) {
      console.error("[RR] Tab error:", chrome.runtime.lastError.message);
      moveToNextPage();
      return;
    }
    scanState._tabId = tab.id;
    setTimeout(() => {
      if (scanState._tabId === tab.id && scanState.active) {
        console.log(`[RR] Timeout: "${keyword}" page ${page}`);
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

  console.log(`[RR] Got ${results.length} results for "${keyword}" page ${page} (total: ${scanState.results[keyword].length})`);
  scanState._tabId = null;

  try { chrome.tabs.remove(tabId); } catch (e) {}

  moveToNextPage();
}

async function finishScan() {
  console.log("[RR] Scan complete, submitting", Object.keys(scanState.results).length, "keywords...");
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
    console.log("[RR] Submit response:", data);
  } catch (e) {
    console.error("[RR] Submit error:", e);
  }

  scanState.active = false;
}
