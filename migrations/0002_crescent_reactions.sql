-- D1 only. Run once on existing crescent-reader-db; safe to re-run.
CREATE TABLE IF NOT EXISTS cm_reaction_state (
 kind TEXT PRIMARY KEY CHECK(kind IN ('chapter','favorite')),
 phase TEXT NOT NULL DEFAULT 'off' CHECK(phase IN ('off','copying','aborting','active')),
 copied INTEGER NOT NULL DEFAULT 0,
 expected INTEGER,
 migration_id TEXT
);
INSERT OR IGNORE INTO cm_reaction_state(kind) VALUES ('chapter'),('favorite');
CREATE TABLE IF NOT EXISTS cm_reactions (
 kind TEXT NOT NULL CHECK(kind IN ('chapter','favorite')),
 target_id TEXT NOT NULL,
 user_id TEXT NOT NULL,
 reaction TEXT NOT NULL,
 created_at TEXT NOT NULL,
 selected INTEGER NOT NULL DEFAULT 1 CHECK(selected IN (0,1)),
 PRIMARY KEY(kind,target_id,user_id,reaction),
 CHECK((kind='favorite' AND reaction='love') OR (kind='chapter' AND reaction IN ('support','happy','love','surprised','angry','sad')))
);
CREATE INDEX IF NOT EXISTS cm_reactions_user ON cm_reactions(kind,user_id,created_at DESC);
CREATE TABLE IF NOT EXISTS cm_reaction_totals (
 kind TEXT NOT NULL, target_id TEXT NOT NULL, reaction TEXT NOT NULL,
 n INTEGER NOT NULL CHECK(n>=0),
 PRIMARY KEY(kind,target_id,reaction)
);
CREATE TRIGGER IF NOT EXISTS cm_reactions_insert AFTER INSERT ON cm_reactions WHEN NEW.selected=1 BEGIN
 INSERT INTO cm_reaction_totals(kind,target_id,reaction,n) VALUES(NEW.kind,NEW.target_id,NEW.reaction,1)
 ON CONFLICT(kind,target_id,reaction) DO UPDATE SET n=n+1;
END;
CREATE TRIGGER IF NOT EXISTS cm_reactions_update AFTER UPDATE OF selected ON cm_reactions WHEN OLD.selected<>NEW.selected BEGIN
 UPDATE cm_reaction_totals SET n=n+NEW.selected-OLD.selected
 WHERE kind=NEW.kind AND target_id=NEW.target_id AND reaction=NEW.reaction;
END;
CREATE TRIGGER IF NOT EXISTS cm_reactions_delete AFTER DELETE ON cm_reactions WHEN OLD.selected=1 BEGIN
 UPDATE cm_reaction_totals SET n=n-1 WHERE kind=OLD.kind AND target_id=OLD.target_id AND reaction=OLD.reaction;
END;
