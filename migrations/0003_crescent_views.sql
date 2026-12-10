-- Cloudflare D1 ONLY. Safe to run again; never resets active counters.
CREATE TABLE IF NOT EXISTS cm_view_state (
  id INTEGER PRIMARY KEY CHECK(id=1),
  phase TEXT NOT NULL DEFAULT 'off' CHECK(phase IN ('off','copying','active','aborting')),
  migration_id TEXT,
  copied INTEGER NOT NULL DEFAULT 0,
  expected INTEGER
);
INSERT OR IGNORE INTO cm_view_state(id) VALUES(1);
CREATE TABLE IF NOT EXISTS cm_view_counts (
  kind TEXT NOT NULL CHECK(kind IN ('chapter','monthly','site')),
  k1 TEXT NOT NULL,
  k2 TEXT NOT NULL DEFAULT '',
  n INTEGER NOT NULL CHECK(n>=0),
  updated_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(kind,k1,k2)
) WITHOUT ROWID;
-- Footer counters are one atomic row, not three writes per page impression.
CREATE TABLE IF NOT EXISTS cm_site_counter (
  id INTEGER PRIMARY KEY CHECK(id=1),
  day TEXT NOT NULL,
  month TEXT NOT NULL,
  today INTEGER NOT NULL CHECK(today>=0),
  month_count INTEGER NOT NULL CHECK(month_count>=0),
  total INTEGER NOT NULL CHECK(total>=0)
);
