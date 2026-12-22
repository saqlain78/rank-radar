const fetch = require("node-fetch");
const cheerio = require("cheerio");

const SCRAPER_API_KEY = process.env.SCRAPER_API_KEY || "";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function fetchWithTimeout(url, opts, ms = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...opts, signal: controller.signal })
    .then((resp) => { clearTimeout(timer); return resp; })
    .catch((err) => { clearTimeout(timer); throw err; });
}

function buildUrl(keyword, marketplace, page) {
  const amazonUrl = `https://www.${marketplace}/s?k=${encodeURIComponent(keyword)}&page=${page}`;
  if (SCRAPER_API_KEY) {
    return `https://api.scraperapi.com?api_key=${SCRAPER_API_KEY}&url=${encodeURIComponent(amazonUrl)}&country_code=us&device_type=desktop`;
  }
  return amazonUrl;
}

async function searchAmazon(keyword, marketplace = "amazon.com", maxPages = 3) {
  const results = [];
  let position = 0;

  for (let page = 1; page <= maxPages; page++) {
    const url = buildUrl(keyword, marketplace, page);

    try {
      await sleep(SCRAPER_API_KEY ? rand(1000, 2000) : rand(3000, 6000));
      const resp = await fetchWithTimeout(url, {}, SCRAPER_API_KEY ? 60000 : 15000);

      if (resp.status === 503 || resp.status === 429) {
        console.log(`  [BLOCKED] ${resp.status} page ${page} '${keyword}'`);
        break;
      }
      if (resp.status !== 200) {
        console.log(`  [WARN] ${resp.status} page ${page}`);
        continue;
      }

      const html = await Promise.race([
        resp.text(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("Body timeout")), 15000)),
      ]);

      if (html.includes("captcha") || html.includes("robot check")) {
        console.log(`  [CAPTCHA] page ${page} '${keyword}'`);
        break;
      }

      const $ = cheerio.load(html);
      $('[data-component-type="s-search-result"]').each((_, el) => {
        const asin = $(el).attr("data-asin");
        if (!asin) return;
        position++;
        const sponsored = !!(
          $(el).find('[data-component-type="sp-sponsored-result"]').length ||
          $(el).text().match(/Sponsored/i)
        );
        results.push({ asin: asin.toUpperCase(), position, page, sponsored });
      });

      if (SCRAPER_API_KEY) {
        console.log(`  [OK] page ${page}: ${results.length} products found`);
      }
    } catch (e) {
      console.log(`  [ERROR] page ${page}: ${e.message}`);
      break;
    }
  }
  return results;
}

async function findAsinRanks(keyword, targetAsins, marketplace) {
  const allResults = await searchAmazon(keyword, marketplace);
  const rankings = {};
  for (const asin of targetAsins) {
    const key = asin.toUpperCase();
    const match = allResults.find((r) => r.asin === key);
    rankings[asin] = match
      ? { position: match.position, page: match.page, sponsored: match.sponsored }
      : { position: null, page: null, sponsored: false };
  }
  return rankings;
}

module.exports = { searchAmazon, findAsinRanks };
