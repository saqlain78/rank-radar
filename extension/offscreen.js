chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "FETCH_AND_PARSE") {
    fetchWithXHR(msg.url, msg.pageNum, msg.cookieHeader)
      .then(results => sendResponse({ ok: true, results }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
});

function fetchWithXHR(url, pageNum, cookieHeader) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url, true);
    xhr.setRequestHeader("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
    xhr.setRequestHeader("Accept-Language", "en-US,en;q=0.9");
    if (cookieHeader) {
      try { xhr.setRequestHeader("Cookie", cookieHeader); } catch (e) {}
    }
    xhr.timeout = 20000;
    xhr.onload = function () {
      if (xhr.status !== 200) {
        reject(new Error(`HTTP ${xhr.status}`));
        return;
      }
      const html = xhr.responseText;
      if (html.includes("captcha") || html.includes("robot check") || html.includes("Robot Check")) {
        reject(new Error("CAPTCHA"));
        return;
      }
      resolve(parseHTML(html, pageNum));
    };
    xhr.onerror = () => reject(new Error("Network error"));
    xhr.ontimeout = () => reject(new Error("Timeout"));
    xhr.send();
  });
}

function parseHTML(html, pageNum) {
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

  console.log(`[RR-offscreen] pg${pageNum}: ${results.length} results, HTML: ${html.length} chars, title: "${doc.title}"`);
  return results;
}
