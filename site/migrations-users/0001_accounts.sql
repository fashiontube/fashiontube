-- Accounts (src/account/): a database of its own (binding USERS), apart from the content database (DB), which runs one
-- query at a time and has little headroom. Three tables; every query goes by a primary key or a unique index
-- (src/account/db.ts; EXPLAIN QUERY PLAN of each in src/account/account.test.mjs). Times are milliseconds since 1970.

-- One row per person. The address is stored lower-cased; the id is random (it says nothing about order or count).
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  locale TEXT
);

-- Signed-in browsers. Only the SHA-256 of the cookie's random id is stored, never the id itself.
CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
-- all sessions of one person (sign-out everywhere, account deletion, expired ones at sign-in) by the index's prefix
CREATE UNIQUE INDEX sessions_user ON sessions(user_id, id_hash);

-- The synced lists, one row per person and kind: later, history, signals, guides, lang (src/account/sync.ts).
-- data = the kind's JSON as the browser keeps it (capped: 500 / 500 / 300 per map / 60); last write wins per kind.
CREATE TABLE user_state (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
) WITHOUT ROWID;
