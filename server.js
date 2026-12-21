const express = require("express");
const path = require("path");
const cron = require("node-cron");
const { v4: uuidv4 } = require("uuid");
const { findAsinRanks } = require("./scraper");
const db = require("./database");

process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT]", err.message);
});
process.on("unhandledRejection", (err) => {
  console.error("[UNHANDLED]", err?.message || err);
});

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use("/static", express.static(path.join(__dirname, "static")));
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

let scanQueue = [];
let scanning = false;

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "templates", "landing.html"));
});

app.post("/api/create", async (req, res) => {
  try {
    const { name, marketplace, asins, keywords, tier } = req.body;
    if (!name || !asins || !keywords) {
      return res.status(400).json({ error: "Name, ASINs, and keywords are required" });
    }

    const plan = tier || "free";
    const limits = db.TIER_LIMITS[plan] || db.TIER_LIMITS.free;

    const asinList = (Array.isArray(asins) ? asins : asins.split(/[\n,]+/))
      .map(a => a.trim().toUpperCase()).filter(Boolean);
    const kwList = (Array.isArray(keywords) ? keywords : keywords.split(/[\n]+/))
      .map(k => k.trim().toLowerCase()).filter(Boolean);

    if (!asinList.length) return res.status(400).json({ error: "At least 1 ASIN required" });
    if (asinList.length > limits.maxAsins) return res.status(400).json({ error: `Max ${limits.maxAsins} ASINs on ${plan} plan` });
    if (!kwList.length) return res.status(400).json({ error: "At least 1 keyword required" });
    if (kwList.length > limits.maxKeywords) return res.status(400).json({ error: `Max ${limits.maxKeywords} keywords on ${plan} plan` });

    const id = uuidv4().slice(0, 8);
    const mp = marketplace || "amazon.com";
    await db.createTracker(id, name, mp, asinList, kwList, plan);

    res.json({ status: "ok", id, url: `/track/${id}` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/track/:id", async (req, res) => {
  try {
    const tracker = await db.getTracker(req.params.id);
    if (!tracker) return res.status(404).send("Tracker not found");
    res.sendFile(path.join(__dirname, "templates", "dashboard.html"));
  } catch (e) {
    res.status(500).send("Server error");
  }
});

app.get("/api/tracker/:id", async (req, res) => {
  try {
    const tracker = await db.getTracker(req.params.id);
    if (!tracker) return res.status(404).json({ error: "Not found" });
    res.json(tracker);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/tracker/:id", async (req, res) => {
  try {
    const tracker = await db.getTracker(req.params.id);
    if (!tracker) return res.status(404).json({ error: "Not found" });
    res.json(tracker);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/rankings/:id", async (req, res) => {
  try {
    const tracker = await db.getTracker(req.params.id);
    if (!tracker) return res.status(404).json({ error: "Not found" });

    const latest = await db.getLatestRankings(req.params.id);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

    for (const r of latest) {
      const hist = await db.getKeywordHistory(req.params.id, r.asin, r.keyword, 2);
      const yRank = hist.find(h => h.date === yesterday);
      r.change = (r.position != null && yRank?.position != null) ? yRank.position - r.position : null;
    }

    res.json({ tracker, rankings: latest });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/heatmap/:id", async (req, res) => {
  try {
    const { asin, days } = req.query;
    if (!asin) return res.status(400).json({ error: "asin required" });
    const matrix = await db.getRankMatrix(req.params.id, asin, parseInt(days) || 30);
    const dates = await db.getAllDates(req.params.id, parseInt(days) || 30);
    res.json({ matrix, dates });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/scan/:id", async (req, res) => {
  try {
    const tracker = await db.getTracker(req.params.id);
    if (!tracker) return res.status(404).json({ error: "Not found" });
    if (!scanQueue.includes(req.params.id)) {
      scanQueue.push(req.params.id);
      setImmediate(() => { if (!scanning) processScanQueue(); });
    }
    res.json({ status: "queued" });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/scan-status/:id", async (req, res) => {
  try {
    const tracker = await db.getTracker(req.params.id);
    if (!tracker) return res.status(404).json({ error: "Not found" });
    res.json({
      status: tracker.scan_status,
      last_scan: tracker.last_scan,
      queued: scanQueue.includes(req.params.id),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Extension: mark scan started
app.post("/api/scan-start/:id", async (req, res) => {
  try {
    const tracker = await db.getTracker(req.params.id);
    if (!tracker) return res.status(404).json({ error: "Not found" });
    await db.updateTrackerScan(req.params.id, "scanning");
    res.json({ status: "scanning" });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Extension: submit scan results from client browser
app.post("/api/submit-scan/:id", async (req, res) => {
  try {
    const tracker = await db.getTracker(req.params.id);
    if (!tracker) return res.status(404).json({ error: "Not found" });

    const { results, asins, scannedAt } = req.body;
    const now = scannedAt || new Date().toISOString();
    let saved = 0;

    for (const [keyword, searchResults] of Object.entries(results || {})) {
      if (!searchResults || searchResults.length === 0) continue;
      for (const targetAsin of (asins || tracker.asins)) {
        const key = targetAsin.toUpperCase();
        const match = searchResults.find((r) => r.asin === key);
        await db.saveRanking(
          req.params.id, key, keyword,
          match ? match.position : null,
          match ? match.page : null,
          match ? match.sponsored : false,
          now
        );
        saved++;
      }
    }

    await db.updateTrackerScan(req.params.id, "done");
    console.log(`[EXT SCAN] ${tracker.name}: ${saved} rankings saved`);
    res.json({ status: "done", saved });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/add-keywords/:id", async (req, res) => {
  try {
    const { keywords } = req.body;
    if (!keywords || !keywords.length) return res.status(400).json({ error: "Keywords required" });
    const result = await db.addKeywords(req.params.id, keywords);
    res.json({ status: "ok", added: result.added, total: result.keywords.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/trackers", async (req, res) => {
  try {
    res.json(await db.getAllTrackers());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/tracker/:id", async (req, res) => {
  try {
    await db.deleteTracker(req.params.id);
    res.json({ status: "deleted" });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

async function scanTracker(trackerId) {
  const tracker = await db.getTracker(trackerId);
  if (!tracker) return;

  console.log(`[SCAN] ${tracker.name} | ${tracker.keywords.length} kw | ${tracker.marketplace}`);
  await db.updateTrackerScan(trackerId, "scanning");

  const now = new Date().toISOString();
  let ok = 0;
  for (const kw of tracker.keywords) {
    console.log(`  > ${kw}`);
    try {
      const ranks = await findAsinRanks(kw, tracker.asins, tracker.marketplace);
      for (const [asin, data] of Object.entries(ranks)) {
        await db.saveRanking(trackerId, asin, kw, data.position, data.page, data.sponsored, now);
      }
      ok++;
    } catch (e) {
      console.log(`  [ERROR] ${kw}: ${e.message}`);
    }
  }

  await db.updateTrackerScan(trackerId, "done");
  console.log(`[SCAN] ${tracker.name} done (${ok}/${tracker.keywords.length})`);
}

async function processScanQueue() {
  if (scanning || !scanQueue.length) return;
  scanning = true;
  while (scanQueue.length) {
    const id = scanQueue.shift();
    try {
      await scanTracker(id);
    } catch (e) {
      console.log(`[SCAN ERROR] ${id}: ${e.message}`);
    }
  }
  scanning = false;
}

cron.schedule("0 21 * * *", async () => {
  console.log("[CRON] Daily scan starting...");
  try {
    const trackers = await db.getAllTrackers();
    for (const t of trackers) {
      if (!scanQueue.includes(t.id)) scanQueue.push(t.id);
    }
    if (!scanning) processScanQueue();
  } catch (e) {
    console.log("[CRON ERROR]", e.message);
  }
});

const PORT = process.env.PORT || 5555;
db.getDb().then(() => {
  app.listen(PORT, () => {
    console.log(`\n  Rank Radar running at http://localhost:${PORT}\n`);
  });
}).catch(e => {
  console.error("DB init failed:", e.message);
  process.exit(1);
});
