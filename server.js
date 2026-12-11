const express = require("express");
const path = require("path");
const cron = require("node-cron");
const { v4: uuidv4 } = require("uuid");
const { findAsinRanks } = require("./scraper");
const db = require("./database");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use("/static", express.static(path.join(__dirname, "static")));

let scanQueue = [];
let scanning = false;

// Landing page
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "templates", "landing.html"));
});

// Create new tracker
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

    scanQueue.push(id);
    if (!scanning) processScanQueue();

    res.json({ status: "ok", id, url: `/track/${id}` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Dashboard page
app.get("/track/:id", async (req, res) => {
  const tracker = await db.getTracker(req.params.id);
  if (!tracker) return res.status(404).send("Tracker not found");
  res.sendFile(path.join(__dirname, "templates", "dashboard.html"));
});

// API: get tracker info
app.get("/api/tracker/:id", async (req, res) => {
  const tracker = await db.getTracker(req.params.id);
  if (!tracker) return res.status(404).json({ error: "Not found" });
  res.json(tracker);
});

// API: get rankings
app.get("/api/rankings/:id", async (req, res) => {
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
});

// API: heatmap data
app.get("/api/heatmap/:id", async (req, res) => {
  const { asin, days } = req.query;
  if (!asin) return res.status(400).json({ error: "asin required" });
  const matrix = await db.getRankMatrix(req.params.id, asin, parseInt(days) || 30);
  const dates = await db.getAllDates(req.params.id, parseInt(days) || 30);
  res.json({ matrix, dates });
});

// API: trigger manual scan
app.post("/api/scan/:id", async (req, res) => {
  const tracker = await db.getTracker(req.params.id);
  if (!tracker) return res.status(404).json({ error: "Not found" });
  if (!scanQueue.includes(req.params.id)) {
    scanQueue.push(req.params.id);
    if (!scanning) processScanQueue();
  }
  res.json({ status: "queued" });
});

// API: scan status
app.get("/api/scan-status/:id", async (req, res) => {
  const tracker = await db.getTracker(req.params.id);
  if (!tracker) return res.status(404).json({ error: "Not found" });
  res.json({
    status: tracker.scan_status,
    last_scan: tracker.last_scan,
    queued: scanQueue.includes(req.params.id),
  });
});

// API: list all trackers (admin)
app.get("/api/trackers", async (req, res) => {
  res.json(await db.getAllTrackers());
});

// API: delete tracker
app.delete("/api/tracker/:id", async (req, res) => {
  await db.deleteTracker(req.params.id);
  res.json({ status: "deleted" });
});

// Scan engine
async function scanTracker(trackerId) {
  const tracker = await db.getTracker(trackerId);
  if (!tracker) return;

  console.log(`[SCAN] ${tracker.name} | ${tracker.keywords.length} keywords | ${tracker.marketplace}`);
  await db.updateTrackerScan(trackerId, "scanning");

  const now = new Date().toISOString();
  let scannedCount = 0;
  for (const kw of tracker.keywords) {
    console.log(`  > ${kw}`);
    try {
      const ranks = await findAsinRanks(kw, tracker.asins, tracker.marketplace);
      for (const [asin, data] of Object.entries(ranks)) {
        await db.saveRanking(trackerId, asin, kw, data.position, data.page, data.sponsored, now);
      }
      scannedCount++;
    } catch (e) {
      console.log(`  [ERROR] ${kw}: ${e.message}`);
    }
  }

  await db.updateTrackerScan(trackerId, "done");
  console.log(`[SCAN] ${tracker.name} complete (${scannedCount}/${tracker.keywords.length} keywords)`);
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

// Daily scan at 2 AM PKT (21:00 UTC) - low traffic time
cron.schedule("0 21 * * *", async () => {
  console.log("[CRON] Starting daily scan for all trackers...");
  const trackers = await db.getAllTrackers();
  for (const t of trackers) {
    if (!scanQueue.includes(t.id)) scanQueue.push(t.id);
  }
  if (!scanning) processScanQueue();
});

process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT]", err.message);
});
process.on("unhandledRejection", (err) => {
  console.error("[UNHANDLED]", err?.message || err);
});

const PORT = process.env.PORT || 5555;
app.listen(PORT, () => {
  console.log(`\n  Rank Radar running at http://localhost:${PORT}\n`);
});
