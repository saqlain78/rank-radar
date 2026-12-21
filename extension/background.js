const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;
const PARALLEL = 3;

let scanState = null;
let scanQueue = [];
let lastCompletedTracker = null;
let scanWindowId = null;

chrome.runtime.onStartup.addListener(() => autoScanAll());

async function autoScanAll() {
  const data = await chrome.storage.local.get("trackers");
  const trackers = data.trackers || [];
  if (!trackers.length) return;
  for (const t of trackers) {
    if (!t.trackerId) continue;
    try {
      await fetch(`${API_BASE}/api/create`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: t.trackerId, name: t.name, marketplace: t.marketplace, asins: t.asins.join(","), keywords: t.keywords.join("\n") }),
      });
    } catch (e) {}
  }
  scanQueue = trackers.filter(t => t.trackerId).map(t => ({
    trackerId: t.trackerId, keywords: t.keywords, asins: t.asins, marketplace: t.marketplace
  }));
  runQueue();
}

function runQueue() {
  if (!scanQueue.length) return;
  runScan(scanQueue.shift()).then(() => runQueue());
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "START_SCAN") {
    sendResponse({ ok: true });
    runScan(msg);
  }
  if (msg.type === "GET_STATUS") {
    if (scanState) {
      sendResponse({
        active: true,
        trackerId: scanState.trackerId,
        current: scanState.completedKeywords,
        total: scanState.totalKeywords,
        keyword: scanState.currentKeyword || "Scanning...",
        queueRemaining: scanQueue.length,
      });
    } else {
      sendResponse({ active: false, completed: !!lastCompletedTracker });
      lastCompletedTracker = null;
    }
  }
  return true;
});

async function ensureScanWindow() {
  if (scanWindowId) {
    try {
      await chrome.windows.get(scanWindowId);
      return;
    } catch (e) {
      scanWindowId = null;
    }
  }
  const win = await chrome.windows.create({
    url: "about:blank",
    type: "popup",
    width: 400,
    height: 300,
    focused: false,
    state: "minimized",
  });
  scanWindowId = win.id;
}

async function closeScanWindow() {
  if (scanWindowId) {
    try { await chrome.windows.remove(scanWindowId); } catch (e) {}
    scanWindowId = null;
  }
}

async function runScan(msg) {
  if (scanState) return;
  const { trackerId, keywords, asins, marketplace } = msg;
  console.log(`[RR] START: ${trackerId}, ${keywords.length} keywords (tab mode)`);

  scanState = {
    trackerId, keywords, asins, marketplace,
    results: {},
    totalKeywords: keywords.length,
    completedKeywords: 0,
    currentKeyword: "",
  };

  try { await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" }); } catch (e) {}

  await ensureScanWindow();

  for (let i = 0; i < keywords.length; i++) {
    const keyword = keywords[i];
    scanState.currentKeyword = keyword;

    try {
      const results = await scanKeywordViaTab(keyword, asins, marketplace);
      scanState.results[keyword] = results;
      console.log(`[RR] "${keyword}": ${results.length} results`);
    } catch (e) {
      console.error(`[RR] "${keyword}" FAILED: ${e.message}`);
      scanState.results[keyword] = [];
    }

    scanState.completedKeywords = i + 1;
    if (i < keywords.length - 1) await sleep(1500 + Math.random() * 1500);
  }

  await closeScanWindow();

  const kwCount = Object.keys(scanState.results).length;
  const totalResults = Object.values(scanState.results).reduce((s, arr) => s + arr.length, 0);
  console.log(`[RR] DONE: ${kwCount} keywords, ${totalResults} total results. Submitting...`);

  const payload = { asins, results: scanState.results, scannedAt: new Date().toISOString() };

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(`${API_BASE}/api/submit-scan/${trackerId}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      const data = await resp.json();
      console.log(`[RR] Submit response:`, JSON.stringify(data));
      if (resp.ok) break;
    } catch (e) {
      console.error(`[RR] Submit attempt ${attempt}: ${e.message}`);
      if (attempt < 3) await sleep(3000);
    }
  }

  lastCompletedTracker = trackerId;
  scanState = null;
}

async function scanKeywordViaTab(keyword, asins, marketplace) {
  const allResults = [];
  const upper = asins.map(a => a.toUpperCase());

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `https://www.${marketplace}/s?k=${encodeURIComponent(keyword)}&page=${page}`;

    try {
      const tab = await chrome.tabs.create({
        url,
        windowId: scanWindowId,
        active: false,
      });

      await waitForTab(tab.id, 15000);
      await sleep(500);

      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: extractResults,
        args: [page],
      });

      await chrome.tabs.remove(tab.id);

      if (results && results[0] && results[0].result) {
        const pageResults = results[0].result;
        if (pageResults.captcha) {
          console.log(`[RR] CAPTCHA on "${keyword}" pg${page}`);
          break;
        }
        allResults.push(...pageResults.items);
        console.log(`[RR]   "${keyword}" pg${page}: ${pageResults.items.length} ASINs`);
      }

      if (page < MAX_PAGES && upper.every(a => allResults.some(r => r.asin === a))) {
        break;
      }
    } catch (e) {
      console.error(`[RR]   "${keyword}" pg${page} error: ${e.message}`);
    }

    if (page < MAX_PAGES) await sleep(500 + Math.random() * 500);
  }

  return allResults;
}

function extractResults(pageNum) {
  if (document.body.textContent.includes("robot check") ||
      document.querySelector("#captchacharacters")) {
    return { captcha: true, items: [] };
  }

  const items = [];
  const perPage = 48;
  let position = 0;

  document.querySelectorAll('[data-component-type="s-search-result"]').forEach(el => {
    const asin = el.getAttribute("data-asin");
    if (!asin) return;
    position++;
    const sponsored = !!(
      el.querySelector('[data-component-type="sp-sponsored-result"]') ||
      el.textContent.match(/Sponsored/i)
    );
    items.push({
      asin: asin.toUpperCase(),
      position: (pageNum - 1) * perPage + position,
      page: pageNum,
      sponsored,
    });
  });

  return { captcha: false, items };
}

function waitForTab(tabId, timeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("Tab load timeout"));
    }, timeout);

    function listener(id, changeInfo) {
      if (id === tabId && changeInfo.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
