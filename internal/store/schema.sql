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
  pending_handoff_model TEXT NOT NULL DEFAULT '',
  read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
  can_cancel INTEGER NOT NULL DEFAULT 0 CHECK (can_cancel IN (0, 1)),
  description TEXT NOT NULL DEFAULT '',
  pending_handoff_session TEXT NOT NULL DEFAULT ''
) STRICT;

CREATE TRIGGER IF NOT EXISTS sessions_cwd_immutable BEFORE UPDATE OF cwd ON sessions
WHEN new.cwd IS NOT old.cwd AND old.read_only = 0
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

CREATE INDEX IF NOT EXISTS events_of_artifacts ON events (session_id) WHERE kind = 'artifact/registered';

CREATE INDEX IF NOT EXISTS events_of_messages ON events (seq) WHERE kind = 'acp/user.message';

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
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (name <> ''),
  address TEXT NOT NULL CHECK (address NOT LIKE '-%'),
  scratch_dir TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  repository_command TEXT NOT NULL DEFAULT '[]' CHECK (json_type(repository_command) = 'array'),
  worktree_command TEXT NOT NULL DEFAULT '[]' CHECK (json_type(worktree_command) = 'array'),
  default_target TEXT NOT NULL DEFAULT '',
  default_config TEXT NOT NULL DEFAULT '{}' CHECK (json_type(default_config) = 'object'),
  CHECK ((id = '') = (address = ''))
) STRICT;

CREATE TABLE IF NOT EXISTS queue_items (
  id TEXT PRIMARY KEY CHECK (id <> ''),
  session_id TEXT NOT NULL REFERENCES sessions (id),
  position INTEGER NOT NULL CHECK (position >= 0),
  parts_json TEXT NOT NULL CHECK (json_type(parts_json) = 'array'),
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

CREATE TABLE IF NOT EXISTS paired_device (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token_hash BLOB NOT NULL CHECK (length(token_hash) = 32),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY CHECK (id <> ''),
  name TEXT NOT NULL CHECK (name <> ''),
  mime_type TEXT NOT NULL CHECK (mime_type <> ''),
  size INTEGER NOT NULL CHECK (size >= 0),
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  created_at TEXT NOT NULL
) STRICT;
