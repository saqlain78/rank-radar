const API_BASE = "https://rank-radar.onrender.com";

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", currentIndex: 0, results: {} };

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "START_SCAN") {
    startScan(msg.trackerId);
    sendResponse({ ok: true });
  }
  if (msg.type === "GET_STATUS") {
    sendResponse({
      active: scanState.active,
      trackerId: scanState.trackerId,
      current: scanState.currentIndex,
      total: scanState.keywords.length,
      keyword: scanState.keywords[scanState.currentIndex] || "",
    });
  }
  if (msg.type === "AMAZON_RESULTS") {
    handleAmazonResults(msg.results, sender.tab.id);
  }
  return true;
});

async function startScan(trackerId) {
  if (scanState.active) return;

  const resp = await fetch(`${API_BASE}/api/tracker/${trackerId}`);
  if (!resp.ok) return;
  const tracker = await resp.json();

  scanState = {
    active: true,
    trackerId,
    keywords: tracker.keywords,
    asins: tracker.asins,
    marketplace: tracker.marketplace,
    currentIndex: 0,
    results: {},
  };

  await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" });
  scanNextKeyword();
}

function scanNextKeyword() {
  if (scanState.currentIndex >= scanState.keywords.length) {
    finishScan();
    return;
  }

  const keyword = scanState.keywords[scanState.currentIndex];
  const mp = scanState.marketplace;
  const url = `https://www.${mp}/s?k=${encodeURIComponent(keyword)}`;

  chrome.tabs.create({ url, active: false }, (tab) => {
    scanState._tabId = tab.id;
    setTimeout(() => {
      if (scanState._tabId === tab.id && scanState.active) {
        console.log(`[TIMEOUT] keyword: ${keyword}`);
        try { chrome.tabs.remove(tab.id); } catch (e) {}
        scanState.currentIndex++;
        setTimeout(scanNextKeyword, 1000);
      }
    }, 30000);
  });
}

function handleAmazonResults(results, tabId) {
  const keyword = scanState.keywords[scanState.currentIndex];
  if (!keyword) return;

  scanState.results[keyword] = results;
  scanState._tabId = null;

  try { chrome.tabs.remove(tabId); } catch (e) {}

  scanState.currentIndex++;

  const delay = 2000 + Math.random() * 3000;
  setTimeout(scanNextKeyword, delay);
}

async function finishScan() {
  const payload = {
    trackerId: scanState.trackerId,
    asins: scanState.asins,
    results: scanState.results,
    scannedAt: new Date().toISOString(),
  };

  try {
    await fetch(`${API_BASE}/api/submit-scan/${scanState.trackerId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    console.error("[SUBMIT ERROR]", e);
  }

  scanState.active = false;
  scanState.currentIndex = 0;
}
