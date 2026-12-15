const API_BASE = "https://rank-radar.onrender.com";

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", currentIndex: 0, results: {} };

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "START_SCAN") {
    startScan(msg.trackerId).then(() => sendResponse({ ok: true })).catch(e => sendResponse({ error: e.message }));
    return true;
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

  console.log("[RR] Fetching tracker:", trackerId);
  const resp = await fetch(`${API_BASE}/api/tracker/${trackerId}`);
  if (!resp.ok) {
    console.error("[RR] Tracker not found:", resp.status);
    return;
  }
  const tracker = await resp.json();
  console.log("[RR] Tracker loaded:", tracker.name, "Keywords:", tracker.keywords.length);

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

  console.log(`[RR] Scanning keyword ${scanState.currentIndex + 1}/${scanState.keywords.length}: "${keyword}"`);

  chrome.tabs.create({ url, active: false }, (tab) => {
    if (chrome.runtime.lastError) {
      console.error("[RR] Tab create error:", chrome.runtime.lastError.message);
      scanState.currentIndex++;
      setTimeout(scanNextKeyword, 1000);
      return;
    }
    scanState._tabId = tab.id;
    setTimeout(() => {
      if (scanState._tabId === tab.id && scanState.active) {
        console.log(`[RR] Timeout for keyword: "${keyword}"`);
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

  console.log(`[RR] Got ${results.length} results for "${keyword}"`);
  scanState.results[keyword] = results;
  scanState._tabId = null;

  try { chrome.tabs.remove(tabId); } catch (e) {}

  scanState.currentIndex++;

  const delay = 2000 + Math.random() * 3000;
  setTimeout(scanNextKeyword, delay);
}

async function finishScan() {
  console.log("[RR] Scan complete, submitting results...");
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
  scanState.currentIndex = 0;
}
