(function () {
  const results = [];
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
      position,
      page: 1,
      sponsored,
    });
  });

  chrome.runtime.sendMessage({
    type: "AMAZON_RESULTS",
    results,
  });
})();
