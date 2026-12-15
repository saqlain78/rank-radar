const fetch = require("node-fetch");
const cheerio = require("cheerio");

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function fetchWithTimeout(url, opts, ms = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...opts, signal: controller.signal })
    .then(async (resp) => {
      clearTimeout(timer);
      return resp;
    })
    .catch((err) => {
      clearTimeout(timer);
      throw err;
    });
}

async function searchAmazon(keyword, marketplace = "amazon.com", maxPages = 1) {
  const results = [];
  let position = 0;

  for (let page = 1; page <= maxPages; page++) {
    const url = `https://www.${marketplace}/s?k=${encodeURIComponent(keyword)}&page=${page}`;

    try {
      await sleep(rand(3000, 6000));
      const resp = await fetchWithTimeout(url, {
        headers: {
          "User-Agent": USER_AGENTS[rand(0, USER_AGENTS.length - 1)],
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      }, 12000);

      if (resp.status === 503 || resp.status === 429) {
        console.log(`  [BLOCKED] ${resp.status} on page ${page} for '${keyword}'`);
        break;
      }
      if (resp.status !== 200) {
        console.log(`  [WARN] Status ${resp.status} on page ${page}`);
        continue;
      }

      const html = await Promise.race([
        resp.text(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("Body read timeout")), 10000)),
      ]);

      if (html.includes("captcha") || html.includes("robot")) {
        console.log(`  [CAPTCHA] Amazon CAPTCHA on page ${page} for '${keyword}'`);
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
