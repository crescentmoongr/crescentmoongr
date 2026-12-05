-- D1 ONLY. No Supabase data is modified.
CREATE TABLE IF NOT EXISTS cm_replica_state (
  group_name TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  epoch INTEGER NOT NULL DEFAULT 0,
  verified_at INTEGER
);
INSERT OR IGNORE INTO cm_replica_state(group_name) VALUES
 ('series'),('chapters'),('authors'),('genres'),('tags'),('pages');
CREATE TABLE IF NOT EXISTS cm_replica_writers (
  group_name TEXT NOT NULL, writer_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(group_name,writer_id)
);
CREATE TABLE IF NOT EXISTS cm_replica_manifest (
  group_name TEXT NOT NULL, cache_key TEXT NOT NULL, epoch INTEGER NOT NULL,
  row_count INTEGER NOT NULL, expires_at INTEGER NOT NULL, saved_at INTEGER NOT NULL,
  PRIMARY KEY(group_name,cache_key)
);
CREATE TABLE IF NOT EXISTS cm_replica_rows (
  group_name TEXT NOT NULL, cache_key TEXT NOT NULL, epoch INTEGER NOT NULL,
  row_id TEXT NOT NULL, ordinal INTEGER NOT NULL, parent_id TEXT,
  json TEXT NOT NULL CHECK(json_valid(json)),
  PRIMARY KEY(group_name,cache_key,row_id)
);
CREATE INDEX IF NOT EXISTS cm_replica_rows_parent
 ON cm_replica_rows(group_name,cache_key,epoch,parent_id,ordinal);
CREATE INDEX IF NOT EXISTS cm_replica_rows_order
 ON cm_replica_rows(group_name,cache_key,epoch,ordinal);
