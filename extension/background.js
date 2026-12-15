const API_BASE = "https://rank-radar.onrender.com";
const MAX_PAGES = 3;

let scanState = null;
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
      keyword: scanState.currentKeyword || "",
      page: scanState.currentPage,
      totalSteps: scanState.totalKeywords * MAX_PAGES,
      currentStep: scanState.completedKeywords * MAX_PAGES + (scanState.currentPage - 1),
      queueRemaining: scanQueue.length,
    } : { active: false });
  }
  return true;
});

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

  for (let ki = 0; ki < keywords.length; ki++) {
    const keyword = keywords[ki];
    scanState.currentKeyword = keyword;
    scanState.completedKeywords = ki;

    for (let page = 1; page <= MAX_PAGES; page++) {
      scanState.currentPage = page;
      const url = `https://www.${marketplace}/s?k=${encodeURIComponent(keyword)}&page=${page}`;

      console.log(`[RR] [${ki+1}/${keywords.length}] "${keyword}" pg ${page}`);

      try {
        const results = await scanOnePage(url);
        if (!scanState.results[keyword]) scanState.results[keyword] = [];
        scanState.results[keyword] = scanState.results[keyword].concat(results);
        console.log(`[RR]   -> ${results.length} results`);
      } catch (e) {
        console.error(`[RR]   -> ERROR: ${e.message}`);
      }

      // Check if ASIN already found - skip remaining pages
      if (page < MAX_PAGES) {
        const found = scanState.results[keyword] || [];
        const upper = asins.map(a => a.toUpperCase());
        if (upper.every(a => found.some(r => r.asin === a))) {
          console.log(`[RR]   -> ASIN found, skipping remaining pages`);
          break;
        }
      }

      // Random delay between pages
      await sleep(500 + Math.random() * 500);
    }
  }

  // Submit results
  scanState.completedKeywords = keywords.length;
  const kwCount = Object.keys(scanState.results).length;
  const totalResults = Object.values(scanState.results).reduce((s, arr) => s + arr.length, 0);
  console.log(`[RR] DONE: ${kwCount} keywords, ${totalResults} results. Submitting...`);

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

function scanOnePage(url) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create({ url, active: false }, (tab) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      const tabId = tab.id;

      // Poll until tab is loaded, then extract
      let polls = 0;
      const maxPolls = 30; // 30 * 1s = 30s max

      function pollTab() {
        polls++;
        chrome.tabs.get(tabId, (t) => {
          if (chrome.runtime.lastError) {
            reject(new Error("Tab closed: " + chrome.runtime.lastError.message));
            return;
          }

          if (t.status === "complete") {
            // Page loaded! Wait 1s for DOM to settle, then extract
            setTimeout(() => {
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
                    const sponsored = !!(el.querySelector('[data-component-type="sp-sponsored-result"]') || el.textContent.match(/Sponsored/i));
                    results.push({ asin: asin.toUpperCase(), position: (page - 1) * perPage + position, page, sponsored });
                  });
                  return results;
                }
              }, (injectionResults) => {
                // Close tab first
                chrome.tabs.remove(tabId, () => chrome.runtime.lastError);

                if (chrome.runtime.lastError) {
                  reject(new Error("Script error: " + chrome.runtime.lastError.message));
                  return;
                }
                resolve(injectionResults?.[0]?.result || []);
              });
            }, 1000);
          } else if (polls >= maxPolls) {
            chrome.tabs.remove(tabId, () => chrome.runtime.lastError);
            reject(new Error("Timeout waiting for page load"));
          } else {
            setTimeout(pollTab, 1000);
          }
        });
      }

      // Start polling after 1s
      setTimeout(pollTab, 1000);
    });
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
