const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;
const BATCH_SIZE = 10;

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", results: {}, jobs: [], jobIndex: 0 };
let tabKeywordMap = {};
let pendingTabs = new Set();
let scanQueue = [];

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
    const done = Object.keys(scanState.results).length;
    sendResponse({
      active: scanState.active,
      trackerId: scanState.trackerId,
      current: done,
      total: scanState.keywords.length,
      keyword: "Batch scanning...",
      page: 0,
      totalSteps: scanState.keywords.length * MAX_PAGES,
      currentStep: done * MAX_PAGES,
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

async function startScan(msg, onFinish) {
  if (scanState.active) return;
  onFinishCallback = onFinish || null;
  const { trackerId, keywords, asins, marketplace } = msg;
  console.log(`[RR] Scanning: ${trackerId}, ${keywords.length} keywords, batch size ${BATCH_SIZE}`);

  scanState = { active: true, trackerId, keywords, asins, marketplace, results: {}, jobs: [], jobIndex: 0 };
  tabKeywordMap = {};
  pendingTabs = new Set();

  try { await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" }); } catch (e) {}

  const jobs = [];
  for (const keyword of keywords) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      jobs.push({ keyword, page });
    }
  }
  scanState.jobs = jobs;
  scanState.jobIndex = 0;

  launchBatch();
}

function launchBatch() {
  if (!scanState.active) return;
  if (scanState.jobIndex >= scanState.jobs.length && pendingTabs.size === 0) {
    finishScan();
    return;
  }

  while (pendingTabs.size < BATCH_SIZE && scanState.jobIndex < scanState.jobs.length) {
    const job = scanState.jobs[scanState.jobIndex++];
    const url = `https://www.${scanState.marketplace}/s?k=${encodeURIComponent(job.keyword)}&page=${job.page}`;

    (function(kw, pg) {
      function tryCreate(retries) {
        chrome.tabs.create({ url, active: false }, (tab) => {
          if (chrome.runtime.lastError) {
            const err = chrome.runtime.lastError.message;
            if (retries > 0 && (err.includes("cannot be edited") || err.includes("dragging"))) {
              setTimeout(() => tryCreate(retries - 1), 2000);
              return;
            }
            console.error("[RR] Tab error:", err);
            launchMore();
            return;
          }
          tabKeywordMap[tab.id] = { keyword: kw, page: pg };
          pendingTabs.add(tab.id);

          setTimeout(() => {
            if (pendingTabs.has(tab.id)) {
              console.log(`[RR] Timeout: "${kw}" pg ${pg}`);
              pendingTabs.delete(tab.id);
              delete tabKeywordMap[tab.id];
              chrome.tabs.remove(tab.id, () => chrome.runtime.lastError);
              launchMore();
            }
          }, 20000);
        });
      }
      tryCreate(3);
    })(job.keyword, job.page);
  }
}

function launchMore() {
  setTimeout(() => launchBatch(), 300);
}

function handleAmazonResults(results, page, tabId) {
  const info = tabKeywordMap[tabId];
  if (!info) {
    chrome.tabs.remove(tabId, () => chrome.runtime.lastError);
    return;
  }

  if (!scanState.results[info.keyword]) scanState.results[info.keyword] = [];
  scanState.results[info.keyword] = scanState.results[info.keyword].concat(results);

  console.log(`[RR] ${results.length} results "${info.keyword}" pg ${info.page} (total: ${scanState.results[info.keyword].length})`);

  pendingTabs.delete(tabId);
  delete tabKeywordMap[tabId];
  chrome.tabs.remove(tabId, () => chrome.runtime.lastError);

  launchMore();
}

async function finishScan() {
  const kwCount = Object.keys(scanState.results).length;
  const totalResults = Object.values(scanState.results).reduce((s, arr) => s + arr.length, 0);
  console.log(`[RR] Scan complete: ${scanState.trackerId}, ${kwCount} keywords, ${totalResults} results`);

  const payload = { trackerId: scanState.trackerId, asins: scanState.asins, results: scanState.results, scannedAt: new Date().toISOString() };

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(`${API_BASE}/api/submit-scan/${scanState.trackerId}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      const text = await resp.text();
      console.log("[RR] Submit:", text.substring(0, 200));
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
