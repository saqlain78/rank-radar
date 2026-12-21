chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "FETCH_AND_PARSE") {
    fetchAndParse(msg.url, msg.pageNum)
      .then(results => sendResponse({ ok: true, results }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
});

async function fetchAndParse(url, pageNum) {
  const resp = await fetch(url, {
    credentials: "include",
    headers: {
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    }
  });

  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const html = await resp.text();

  if (html.includes("captcha") || html.includes("robot check")) {
    throw new Error("CAPTCHA");
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");

  const results = [];
  const perPage = 48;
  let position = 0;

  doc.querySelectorAll('[data-component-type="s-search-result"]').forEach((el) => {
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

  if (results.length === 0) {
    console.log(`[RR-offscreen] 0 results from DOMParser, HTML length: ${html.length}, title: ${doc.title}`);
  }

  return results;
}
