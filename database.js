const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
});

async function getDb() {
  // Create tables if not exist
  await pool.query(`
    CREATE TABLE IF NOT EXISTS trackers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      marketplace TEXT NOT NULL DEFAULT 'amazon.com',
      asins TEXT NOT NULL,
      keywords TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'free',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_scan TIMESTAMPTZ,
      scan_status TEXT DEFAULT 'pending'
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rankings (
      id SERIAL PRIMARY KEY,
      tracker_id TEXT NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
      asin TEXT NOT NULL,
      keyword TEXT NOT NULL,
      position INTEGER,
      page INTEGER,
      sponsored BOOLEAN DEFAULT FALSE,
      checked_at TIMESTAMPTZ NOT NULL,
      date TEXT NOT NULL
    )
  `);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_rank_lookup ON rankings(tracker_id, asin, keyword, date)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_rank_date ON rankings(tracker_id, date)");
  return pool;
}

const TIER_LIMITS = {
  free:   { maxAsins: 20,  maxKeywords: 50 },
  pro:    { maxAsins: 100, maxKeywords: 200 },
  agency: { maxAsins: 500, maxKeywords: 500 },
};

async function createTracker(id, name, marketplace, asins, keywords, tier = "free") {
  await pool.query(
    `INSERT INTO trackers (id, name, marketplace, asins, keywords, tier, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,NOW())
     ON CONFLICT (id) DO UPDATE SET name=$2, marketplace=$3, asins=$4, keywords=$5`,
    [id, name, marketplace, JSON.stringify(asins), JSON.stringify(keywords), tier]
  );
}

async function getTracker(id) {
  const { rows } = await pool.query("SELECT * FROM trackers WHERE id = $1", [id]);
  if (rows[0]) {
    rows[0].asins = JSON.parse(rows[0].asins);
    rows[0].keywords = JSON.parse(rows[0].keywords);
  }
  return rows[0] || null;
}

async function getAllTrackers() {
  const { rows } = await pool.query("SELECT * FROM trackers ORDER BY created_at DESC");
  return rows.map(r => ({ ...r, asins: JSON.parse(r.asins), keywords: JSON.parse(r.keywords) }));
}

async function updateTrackerScan(id, status) {
  await pool.query("UPDATE trackers SET last_scan = NOW(), scan_status = $1 WHERE id = $2", [status, id]);
}

async function deleteTracker(id) {
  await pool.query("DELETE FROM trackers WHERE id = $1", [id]);
}

async function saveRanking(trackerId, asin, keyword, position, page, sponsored, checkedAt) {
  const now = checkedAt || new Date().toISOString();
  const date = now.slice(0, 10);
  await pool.query(
    "INSERT INTO rankings (tracker_id, asin, keyword, position, page, sponsored, checked_at, date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [trackerId, asin, keyword, position, page, sponsored, now, date]
  );
}

async function getLatestRankings(trackerId) {
  const { rows } = await pool.query(`
    SELECT r.* FROM rankings r
    INNER JOIN (
      SELECT asin, keyword, MAX(checked_at) as max_checked
      FROM rankings WHERE tracker_id = $1
      GROUP BY asin, keyword
    ) latest ON r.asin = latest.asin AND r.keyword = latest.keyword AND r.checked_at = latest.max_checked
    WHERE r.tracker_id = $1
    ORDER BY r.keyword, r.position
  `, [trackerId]);
  return rows;
}

async function getKeywordHistory(trackerId, asin, keyword, days = 2) {
  const { rows } = await pool.query(
    "SELECT date, position FROM rankings WHERE tracker_id=$1 AND asin=$2 AND keyword=$3 AND date >= (CURRENT_DATE - $4 * INTERVAL '1 day')::TEXT ORDER BY date",
    [trackerId, asin, keyword, days]
  );
  return rows;
}

async function getRankMatrix(trackerId, asin, days = 30) {
  const { rows } = await pool.query(
    "SELECT keyword, date, position FROM rankings WHERE tracker_id=$1 AND asin=$2 AND date >= (CURRENT_DATE - $3 * INTERVAL '1 day')::TEXT ORDER BY keyword, date",
    [trackerId, asin, days]
  );
  const matrix = {};
  for (const r of rows) {
    if (!matrix[r.keyword]) matrix[r.keyword] = {};
    matrix[r.keyword][r.date] = r.position;
  }
  return matrix;
}

async function getAllDates(trackerId, days = 30) {
  const { rows } = await pool.query(
    "SELECT DISTINCT date FROM rankings WHERE tracker_id=$1 AND date >= (CURRENT_DATE - $2 * INTERVAL '1 day')::TEXT ORDER BY date",
    [trackerId, days]
  );
  return rows.map(r => r.date);
}

async function addKeywords(id, newKeywords) {
  const tracker = await getTracker(id);
  if (!tracker) throw new Error("Tracker not found");
  const existing = tracker.keywords.map(k => k.toLowerCase());
  const cleaned = newKeywords.map(k => k.trim().replace(/[\r\n\\]+$/g, '').trim()).filter(Boolean);
  const added = cleaned.filter(k => !existing.includes(k.toLowerCase()));
  if (!added.length) return { added: 0, keywords: tracker.keywords };
  const updated = [...tracker.keywords, ...added];
  await pool.query("UPDATE trackers SET keywords = $1 WHERE id = $2", [JSON.stringify(updated), id]);
  return { added: added.length, keywords: updated };
}

function persist() {}

module.exports = {
  getDb, persist, createTracker, getTracker, getAllTrackers, updateTrackerScan, deleteTracker,
  saveRanking, getLatestRankings, getKeywordHistory, getRankMatrix, getAllDates, addKeywords, TIER_LIMITS
};
