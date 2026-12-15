const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;
const BATCH_SIZE = 5;

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", results: {}, jobs: [], jobIndex: 0 };
let pendingTabs = new Map(); // tabId -> { keyword, page, done }
let scanQueue = [];
let onFinishCallback = null;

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
      totalSteps: scanState.jobs.length,
      currentStep: scanState.jobIndex - pendingTabs.size,
      queueRemaining: scanQueue.length,
    });
  }
  return true;
});

// When a tab finishes loading, extract results via executeScript
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "complete") return;
  if (!pendingTabs.has(tabId)) return;
  const info = pendingTabs.get(tabId);
  if (info.done) return;
  info.done = true;

  // Small delay for DOM to settle
  setTimeout(() => extractResults(tabId, info), 1500);
});

function extractResults(tabId, info) {
  chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const results = [];
      const urlParams = new URLSearchParams(window.location.search);
      const page = parseInt(urlParams.get("page")) || 1;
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
        results.push({ asin: asin.toUpperCase(), position: (page - 1) * perPage + position, page, sponsored });
      });
      return results;
    }
  }, (injectionResults) => {
    if (chrome.runtime.lastError) {
      console.error("[RR] Script error:", chrome.runtime.lastError.message);
    } else {
      const results = injectionResults?.[0]?.result || [];
      if (!scanState.results[info.keyword]) scanState.results[info.keyword] = [];
      scanState.results[info.keyword] = scanState.results[info.keyword].concat(results);
      console.log(`[RR] ${results.length} results "${info.keyword}" pg ${info.page}`);
    }

    pendingTabs.delete(tabId);
    chrome.tabs.remove(tabId, () => chrome.runtime.lastError);
    launchBatch();
  });
}

async function startScan(msg, onFinish) {
  if (scanState.active) return;
  onFinishCallback = onFinish || null;
  const { trackerId, keywords, asins, marketplace } = msg;
  console.log(`[RR] Scanning: ${trackerId}, ${keywords.length} keywords, batch ${BATCH_SIZE}`);

  scanState = { active: true, trackerId, keywords, asins, marketplace, results: {}, jobs: [], jobIndex: 0 };
  pendingTabs = new Map();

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

    chrome.tabs.create({ url, active: false }, (tab) => {
      if (chrome.runtime.lastError) {
        console.error("[RR] Tab error:", chrome.runtime.lastError.message);
        setTimeout(() => launchBatch(), 1000);
        return;
      }
      pendingTabs.set(tab.id, { keyword: job.keyword, page: job.page, done: false });

      // Timeout
      setTimeout(() => {
        if (pendingTabs.has(tab.id)) {
          console.log(`[RR] Timeout: "${job.keyword}" pg ${job.page}`);
          pendingTabs.delete(tab.id);
          chrome.tabs.remove(tab.id, () => chrome.runtime.lastError);
          launchBatch();
        }
      }, 25000);
    });
  }
}

async function finishScan() {
  const kwCount = Object.keys(scanState.results).length;
  const totalResults = Object.values(scanState.results).reduce((s, arr) => s + arr.length, 0);
  console.log(`[RR] Done: ${kwCount} keywords, ${totalResults} results`);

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
      console.error("[RR] Submit error:", e.message);
      if (attempt < 3) await new Promise(r => setTimeout(r, 5000));
    }
  }

  scanState.active = false;
  if (onFinishCallback) { const cb = onFinishCallback; onFinishCallback = null; cb(); }
}
