const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;
const PARALLEL = 5;

let scanState = null;
let scanQueue = [];
let hiddenWindowId = null;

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
    sendResponse(scanState ? {
      active: true,
      trackerId: scanState.trackerId,
      current: scanState.completedKeywords,
      total: scanState.totalKeywords,
      keyword: scanState.currentKeyword || "Scanning...",
      page: scanState.currentPage,
      totalSteps: scanState.totalKeywords,
      currentStep: scanState.completedKeywords,
      queueRemaining: scanQueue.length,
    } : { active: false });
  }
  return true;
});

async function createHiddenWindow() {
  if (hiddenWindowId) {
    try {
      await chrome.windows.get(hiddenWindowId);
      return;
    } catch (e) {
      hiddenWindowId = null;
    }
  }
  const win = await chrome.windows.create({
    url: "about:blank",
    type: "popup",
    width: 1, height: 1,
    left: -9999, top: -9999,
    focused: false,
  });
  hiddenWindowId = win.id;
  try { await chrome.windows.update(hiddenWindowId, { state: "minimized" }); } catch (e) {}
  console.log(`[RR] Hidden window created: ${hiddenWindowId}`);
}

async function closeHiddenWindow() {
  if (hiddenWindowId) {
    try { await chrome.windows.remove(hiddenWindowId); } catch (e) {}
    hiddenWindowId = null;
  }
}

async function runScan(msg) {
  if (scanState) return;
  const { trackerId, keywords, asins, marketplace } = msg;
  console.log(`[RR] START: ${trackerId}, ${keywords.length} keywords`);

  scanState = {
    trackerId, keywords, asins, marketplace,
    results: {},
    totalKeywords: keywords.length,
    completedKeywords: 0,
    currentKeyword: "",
    currentPage: 1,
  };

  try { await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" }); } catch (e) {}

  await createHiddenWindow();

  for (let i = 0; i < keywords.length; i += PARALLEL) {
    const batch = keywords.slice(i, i + PARALLEL);
    scanState.currentKeyword = batch.join(", ");

    const promises = batch.map(kw => scanKeyword(kw, asins, marketplace));
    const batchResults = await Promise.allSettled(promises);

    for (let j = 0; j < batch.length; j++) {
      const keyword = batch[j];
      if (batchResults[j].status === "fulfilled") {
        scanState.results[keyword] = batchResults[j].value;
        console.log(`[RR] "${keyword}": ${batchResults[j].value.length} results`);
      } else {
        console.error(`[RR] "${keyword}" FAILED: ${batchResults[j].reason?.message}`);
        scanState.results[keyword] = [];
      }
    }

    scanState.completedKeywords = Math.min(i + PARALLEL, keywords.length);

    if (i + PARALLEL < keywords.length) await sleep(1500 + Math.random() * 1000);
  }

  await closeHiddenWindow();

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

  scanState = null;
}

async function scanKeyword(keyword, asins, marketplace) {
  const allResults = [];
  const upper = asins.map(a => a.toUpperCase());

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `https://www.${marketplace}/s?k=${encodeURIComponent(keyword)}&page=${page}`;

    try {
      const results = await scanOnePage(url, page);
      allResults.push(...results);
      console.log(`[RR]   "${keyword}" pg${page}: ${results.length} ASINs`);

      if (page < MAX_PAGES && upper.every(a => allResults.some(r => r.asin === a))) {
        console.log(`[RR]   "${keyword}" - all ASINs found, skipping`);
        break;
      }
    } catch (e) {
      console.error(`[RR]   "${keyword}" pg${page} error: ${e.message}`);
    }

    if (page < MAX_PAGES) await sleep(400 + Math.random() * 400);
  }

  return allResults;
}

function scanOnePage(url, pageNum) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create({ url, active: false, windowId: hiddenWindowId }, (tab) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      const tabId = tab.id;
      let polls = 0;

      function pollTab() {
        polls++;
        chrome.tabs.get(tabId, (t) => {
          if (chrome.runtime.lastError) {
            reject(new Error("Tab gone: " + chrome.runtime.lastError.message));
            return;
          }

          if (t.status === "complete") {
            setTimeout(() => {
              chrome.scripting.executeScript({
                target: { tabId },
                func: extractResults,
                args: [pageNum],
              }, (injectionResults) => {
                chrome.tabs.remove(tabId, () => chrome.runtime.lastError);

                if (chrome.runtime.lastError) {
                  reject(new Error("Script error: " + chrome.runtime.lastError.message));
                  return;
                }

                const results = injectionResults?.[0]?.result || [];
                resolve(results);
              });
            }, 800);
          } else if (polls >= 25) {
            chrome.tabs.remove(tabId, () => chrome.runtime.lastError);
            reject(new Error("Timeout"));
          } else {
            setTimeout(pollTab, 1000);
          }
        });
      }

      setTimeout(pollTab, 1500);
    });
  });
}

function extractResults(pageNum) {
  const results = [];
  const perPage = 48;
  let position = 0;
  document.querySelectorAll('[data-component-type="s-search-result"]').forEach((el) => {
    const asin = el.getAttribute("data-asin");
    if (!asin) return;
    position++;
    const sponsored = !!(
      el.querySelector('[data-component-type="sp-sponsored-result"]') ||
      el.textContent.match(/Sponsored/i)
    );
    results.push({
      asin: asin.toUpperCase(),
      position: (pageNum - 1) * perPage + position,
      page: pageNum,
      sponsored,
    });
  });
  return results;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
