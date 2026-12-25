CREATE TABLE IF NOT EXISTS commands (
  request_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('main', 'side', 'subagent')),
  title TEXT NOT NULL,
  title_locked INTEGER NOT NULL CHECK (title_locked IN (0, 1)),
  host TEXT NOT NULL,
  target TEXT NOT NULL,
  acp_session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  additional_directories TEXT NOT NULL CHECK (json_type(additional_directories) = 'array'),
  branch TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('idle', 'working', 'approval', 'input', 'failed')),
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active', 'settled', 'archived')),
  unread INTEGER NOT NULL CHECK (unread IN (0, 1)),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  pending_handoff_from TEXT NOT NULL DEFAULT '',
  pending_handoff_model TEXT NOT NULL DEFAULT ''
) STRICT;

CREATE TRIGGER IF NOT EXISTS sessions_cwd_immutable BEFORE UPDATE OF cwd ON sessions
WHEN new.cwd IS NOT old.cwd
BEGIN
  SELECT RAISE(ABORT, 'session cwd is immutable');
END;

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  in_handoff INTEGER NOT NULL CHECK (in_handoff IN (0, 1)),
  search_text TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS events_by_session ON events (session_id, turn_id, kind);

CREATE INDEX IF NOT EXISTS events_by_session_seq ON events (session_id, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  search_text, content='events', content_rowid='seq', tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS events_fts_insert AFTER INSERT ON events BEGIN
  INSERT INTO events_fts (rowid, search_text) VALUES (new.seq, new.search_text);
END;

CREATE TABLE IF NOT EXISTS drafts (
  key TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS preferences (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS hosts (
  id TEXT PRIMARY KEY CHECK (id <> ''),
  name TEXT NOT NULL CHECK (name <> ''),
  address TEXT NOT NULL CHECK (address <> '' AND address NOT LIKE '-%'),
  scratch_dir TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS queue_items (
  id TEXT PRIMARY KEY CHECK (id <> ''),
  session_id TEXT NOT NULL REFERENCES sessions (id),
  position INTEGER NOT NULL CHECK (position >= 0),
  text TEXT NOT NULL,
  quotes_json TEXT NOT NULL CHECK (json_type(quotes_json) = 'array'),
  created_at TEXT NOT NULL,
  UNIQUE (session_id, position)
) STRICT;

CREATE TABLE IF NOT EXISTS target_projections (
  host TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL,
  selections_key TEXT NOT NULL,
  projection_json TEXT NOT NULL CHECK (json_valid(projection_json)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (host, target, selections_key)
) STRICT;
