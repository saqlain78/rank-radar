const initSqlJs = require("sql.js");
const fs = require("fs");
const path = require("path");

const DB_DIR = process.env.NODE_ENV === "production" && fs.existsSync("/data") ? "/data" : __dirname;
const DB_PATH = path.join(DB_DIR, "rank_data.db");
let db = null;

async function getDb() {
  if (db) return db;
  const SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH)) {
    db = new SQL.Database(fs.readFileSync(DB_PATH));
  } else {
    db = new SQL.Database();
  }
  db.run(`
    CREATE TABLE IF NOT EXISTS trackers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      marketplace TEXT NOT NULL DEFAULT 'amazon.com',
      asins TEXT NOT NULL,
      keywords TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'free',
      created_at TEXT NOT NULL,
      last_scan TEXT,
      scan_status TEXT DEFAULT 'pending'
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS rankings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tracker_id TEXT NOT NULL,
      asin TEXT NOT NULL,
      keyword TEXT NOT NULL,
      position INTEGER,
      page INTEGER,
      sponsored INTEGER DEFAULT 0,
      checked_at TEXT NOT NULL,
      date TEXT NOT NULL,
      FOREIGN KEY (tracker_id) REFERENCES trackers(id)
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_rank_lookup ON rankings(tracker_id, asin, keyword, date)");
  db.run("CREATE INDEX IF NOT EXISTS idx_rank_date ON rankings(tracker_id, date)");
  persist();
  return db;
}

function persist() {
  if (!db) return;
  fs.writeFileSync(DB_PATH, Buffer.from(db.export()));
}

function query(d, sql, params) {
  const stmt = d.prepare(sql);
  if (params) stmt.bind(params);
  return stmt;
}

function allRows(d, sql, params) {
  const stmt = query(d, sql, params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

function oneRow(d, sql, params) {
  const stmt = query(d, sql, params);
  const row = stmt.step() ? stmt.getAsObject() : null;
  stmt.free();
  return row;
}

const TIER_LIMITS = {
  free:   { maxAsins: 20,  maxKeywords: 50 },
  pro:    { maxAsins: 100, maxKeywords: 200 },
  agency: { maxAsins: 500, maxKeywords: 500 },
};

async function createTracker(id, name, marketplace, asins, keywords, tier = "free") {
  const d = await getDb();
  d.run(
    "INSERT INTO trackers (id, name, marketplace, asins, keywords, tier, created_at) VALUES (?,?,?,?,?,?,?)",
    [id, name, marketplace, JSON.stringify(asins), JSON.stringify(keywords), tier, new Date().toISOString()]
  );
  persist();
}

async function getTracker(id) {
  const d = await getDb();
  const row = oneRow(d, "SELECT * FROM trackers WHERE id = ?", [id]);
  if (row) {
    row.asins = JSON.parse(row.asins);
    row.keywords = JSON.parse(row.keywords);
  }
  return row;
}

async function getAllTrackers() {
  const d = await getDb();
  const rows = allRows(d, "SELECT * FROM trackers ORDER BY created_at DESC");
  return rows.map(r => ({ ...r, asins: JSON.parse(r.asins), keywords: JSON.parse(r.keywords) }));
}

async function updateTrackerScan(id, status) {
  const d = await getDb();
  d.run("UPDATE trackers SET last_scan = ?, scan_status = ? WHERE id = ?",
    [new Date().toISOString(), status, id]);
  persist();
}

async function deleteTracker(id) {
  const d = await getDb();
  d.run("DELETE FROM rankings WHERE tracker_id = ?", [id]);
  d.run("DELETE FROM trackers WHERE id = ?", [id]);
  persist();
}

async function saveRanking(trackerId, asin, keyword, position, page, sponsored, checkedAt) {
  const d = await getDb();
  const now = checkedAt || new Date().toISOString();
  const date = now.slice(0, 10);
  d.run(
    "INSERT INTO rankings (tracker_id, asin, keyword, position, page, sponsored, checked_at, date) VALUES (?,?,?,?,?,?,?,?)",
    [trackerId, asin, keyword, position, page, sponsored ? 1 : 0, now, date]
  );
  persist();
}

async function getLatestRankings(trackerId) {
  const d = await getDb();
  return allRows(d, `
    SELECT r.* FROM rankings r
    INNER JOIN (
      SELECT asin, keyword, MAX(checked_at) as max_checked
      FROM rankings WHERE tracker_id = ?1
      GROUP BY asin, keyword
    ) latest ON r.asin = latest.asin AND r.keyword = latest.keyword AND r.checked_at = latest.max_checked
    WHERE r.tracker_id = ?2
    ORDER BY r.keyword, r.position
  `, [trackerId, trackerId]);
}

async function getKeywordHistory(trackerId, asin, keyword, days = 2) {
  const d = await getDb();
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  return allRows(d,
    "SELECT date, position FROM rankings WHERE tracker_id=? AND asin=? AND keyword=? AND date>=? ORDER BY date",
    [trackerId, asin, keyword, since]);
}

async function getRankMatrix(trackerId, asin, days = 30) {
  const d = await getDb();
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const rows = allRows(d,
    "SELECT keyword, date, position FROM rankings WHERE tracker_id=? AND asin=? AND date>=? ORDER BY keyword, date",
    [trackerId, asin, since]);
  const matrix = {};
  for (const r of rows) {
    if (!matrix[r.keyword]) matrix[r.keyword] = {};
    matrix[r.keyword][r.date] = r.position;
  }
  return matrix;
}

async function getAllDates(trackerId, days = 30) {
  const d = await getDb();
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  return allRows(d,
    "SELECT DISTINCT date FROM rankings WHERE tracker_id=? AND date>=? ORDER BY date",
    [trackerId, since]).map(r => r.date);
}

module.exports = {
  getDb, persist, createTracker, getTracker, getAllTrackers, updateTrackerScan, deleteTracker,
  saveRanking, getLatestRankings, getKeywordHistory, getRankMatrix, getAllDates, TIER_LIMITS
};
