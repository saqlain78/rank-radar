const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;
const PARALLEL = 3; // scan 3 keywords at once

let scanState = { active: false, trackerId: null, keywords: [], asins: [], marketplace: "", completed: 0, results: {} };
let scanQueue = [];

chrome.runtime.onStartup.addListener(() => autoScanAll());
chrome.runtime.onInstalled.addListener(() => autoScanAll());

async function autoScanAll() {
  const data = await chrome.storage.local.get("trackers");
  const trackers = data.trackers || [];
  if (!trackers.length) return;

  for (const t of trackers) {
    try {
      const resp = await fetch(`${API_BASE}/api/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: t.name, marketplace: t.marketplace, asins: t.asins.join(","), keywords: t.keywords.join("\n") }),
      });
      if (resp.ok) t.trackerId = (await resp.json()).id;
    } catch (e) {}
  }
  await chrome.storage.local.set({ trackers });
  scanQueue = trackers.map(t => ({ trackerId: t.trackerId, keywords: t.keywords, asins: t.asins, marketplace: t.marketplace }));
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
    sendResponse({
      active: scanState.active,
      trackerId: scanState.trackerId,
      current: scanState.completed,
      total: scanState.keywords.length,
      keyword: "",
      page: 0,
      totalSteps: scanState.keywords.length,
      currentStep: scanState.completed,
      queueRemaining: scanQueue.length,
    });
  }
  if (msg.type === "AMAZON_RESULTS") {
    sendResponse({ ok: true });
  }
  return false;
});

let onFinishCallback = null;

async function startScan(msg, onFinish) {
  if (scanState.active) return;
  onFinishCallback = onFinish || null;
  const { trackerId, keywords, asins, marketplace } = msg;
  console.log("[RR] Scanning:", trackerId, keywords.length, "keywords (background fetch, no tabs)");

  scanState = { active: true, trackerId, keywords, asins, marketplace, completed: 0, results: {} };
  try { await fetch(`${API_BASE}/api/scan-start/${trackerId}`, { method: "POST" }); } catch (e) {}

  // Process keywords in parallel batches
  const queue = [...keywords];
  const workers = [];
  for (let i = 0; i < PARALLEL; i++) {
    workers.push(processQueue(queue, asins, marketplace));
  }
  await Promise.all(workers);

  await finishScan();
}

async function processQueue(queue, asins, marketplace) {
  while (queue.length > 0) {
    const keyword = queue.shift();
    if (!keyword) break;
    await scanKeyword(keyword, asins, marketplace);
    scanState.completed++;
  }
}

async function scanKeyword(keyword, asins, marketplace) {
  const allResults = [];
  const upperAsins = asins.map(a => a.toUpperCase());

  for (let page = 1; page <= MAX_PAGES; page++) {
    try {
      const url = `https://www.${marketplace}/s?k=${encodeURIComponent(keyword)}&page=${page}`;
      const resp = await fetch(url, {
        headers: {
          "Accept": "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });

      if (!resp.ok) {
        console.log(`[RR] "${keyword}" pg ${page}: HTTP ${resp.status}`);
        break;
      }

      const html = await resp.text();
      const pageResults = parseSearchResults(html, page);
      allResults.push(...pageResults);

      console.log(`[RR] "${keyword}" pg ${page}: ${pageResults.length} results`);

      // Skip remaining pages if all ASINs found
      if (upperAsins.every(a => allResults.some(r => r.asin === a))) {
        console.log(`[RR] All ASINs found for "${keyword}" - skipping`);
        break;
      }

      // Small delay between pages
      if (page < MAX_PAGES) await sleep(500 + Math.random() * 500);
    } catch (e) {
      console.error(`[RR] "${keyword}" pg ${page} error:`, e.message);
      break;
    }
  }

  scanState.results[keyword] = allResults;

  // Small delay between keywords to avoid rate limiting
  await sleep(300 + Math.random() * 400);
}

function parseSearchResults(html, page) {
  const results = [];
  const perPage = 48;
  let position = 0;

  // Match data-asin attributes from search result divs
  const regex = /data-component-type="s-search-result"[^>]*data-asin="([A-Z0-9]+)"/g;
  // Also try the reverse order
  const regex2 = /data-asin="([A-Z0-9]+)"[^>]*data-component-type="s-search-result"/g;

  const found = new Set();
  let match;

  while ((match = regex.exec(html)) !== null) {
    const asin = match[1];
    if (asin && !found.has(asin)) {
      found.add(asin);
      position++;
      const sponsored = html.substring(Math.max(0, match.index - 500), match.index + 2000).includes("Sponsored");
      results.push({ asin, position: (page - 1) * perPage + position, page, sponsored });
    }
  }

  // If first regex found nothing, try the other order
  if (results.length === 0) {
    while ((match = regex2.exec(html)) !== null) {
      const asin = match[1];
      if (asin && !found.has(asin)) {
        found.add(asin);
        position++;
        const sponsored = html.substring(Math.max(0, match.index - 500), match.index + 2000).includes("Sponsored");
        results.push({ asin, position: (page - 1) * perPage + position, page, sponsored });
      }
    }
  }

  return results;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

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
