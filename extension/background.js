const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;
const PARALLEL = 5;

let scanState = null;
let scanQueue = [];
let offscreenReady = false;
let lastCompletedTracker = null;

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

async function ensureOffscreen() {
  if (offscreenReady) return;
  try {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["DOM_PARSER"],
      justification: "Parse Amazon search HTML to extract product rankings",
    });
    offscreenReady = true;
  } catch (e) {
    if (e.message.includes("already exists")) {
      offscreenReady = true;
    } else {
      throw e;
    }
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
  };

  // Wake up Render server before scan
  for (let w = 0; w < 3; w++) {
    try {
      const wr = await fetch(`${API_BASE}/api/scan-status/${trackerId}`);
      const wt = await wr.text();
      if (!wt.startsWith("<")) break;
    } catch (e) {}
    await sleep(5000);
  }
  try { await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" }); } catch (e) {}

  await ensureOffscreen();

  keywords = keywords.map(k => k.replace(/[\r\n\\]+$/g, '').trim()).filter(Boolean);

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
    if (i + PARALLEL < keywords.length) await sleep(1000 + Math.random() * 1000);
  }

  const kwCount = Object.keys(scanState.results).length;
  const totalResults = Object.values(scanState.results).reduce((s, arr) => s + arr.length, 0);
  console.log(`[RR] DONE: ${kwCount} keywords, ${totalResults} total results. Submitting...`);

  const payload = { asins, results: scanState.results, scannedAt: new Date().toISOString() };

  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      // Wake up server first if needed
      if (attempt > 1) await fetch(`${API_BASE}/api/scan-status/${trackerId}`).catch(() => {});

      const resp = await fetch(`${API_BASE}/api/submit-scan/${trackerId}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      const text = await resp.text();
      if (text.startsWith("<")) {
        console.error(`[RR] Submit attempt ${attempt}: server returned HTML (probably waking up)`);
        if (attempt < 5) { await sleep(5000 * attempt); continue; }
      } else {
        const data = JSON.parse(text);
        console.log(`[RR] Submit response:`, JSON.stringify(data));
        if (resp.ok) break;
      }
    } catch (e) {
      console.error(`[RR] Submit attempt ${attempt}: ${e.message}`);
      if (attempt < 5) await sleep(5000 * attempt);
    }
  }

  lastCompletedTracker = trackerId;
  scanState = null;
}

async function scanKeyword(keyword, asins, marketplace) {
  const allResults = [];
  const upper = asins.map(a => a.toUpperCase());

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `https://www.${marketplace}/s?k=${encodeURIComponent(keyword)}&page=${page}`;

    try {
      const response = await chrome.runtime.sendMessage({
        type: "FETCH_AND_PARSE",
        url,
        pageNum: page,
      });

      if (response.ok) {
        allResults.push(...response.results);
      } else {
        console.error(`[RR]   "${keyword}" pg${page}: ${response.error}`);
        break;
      }

      if (page < MAX_PAGES && upper.every(a => allResults.some(r => r.asin === a))) {
        break;
      }
    } catch (e) {
      console.error(`[RR]   "${keyword}" pg${page} error: ${e.message}`);
    }

    if (page < MAX_PAGES) await sleep(300 + Math.random() * 400);
  }

  return allResults;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
