-- Sign-in codes and the sign-in limits move from KV to this database (security review 2026-11-19, H1 and M5): KV could not
-- count tries or requests under a burst (read, compare, then write; many requests read the same count). Here every try and
-- every count is one atomic statement on the one primary (src/account/auth.ts; plans in src/account/account.test.mjs).

-- One live code per address. h / k = HMAC of the code / of the link token (AUTH_SECRET, salt s, the address); the code
-- itself is never stored. A try is counted (tries + 1, only while tries < 5 and exp is ahead) before any comparison; the
-- right code is used by deleting the row, and a sign-in happens only when that delete removed it.
CREATE TABLE auth_codes (
  email_hash TEXT PRIMARY KEY,
  h TEXT NOT NULL,
  k TEXT NOT NULL,
  s TEXT NOT NULL,
  lang TEXT,
  exp INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
-- the cron deletes expired codes in small batches (src/account/auth.ts sweepAuth)
CREATE INDEX auth_codes_exp ON auth_codes(exp);

-- Counters with a fixed window: one row per subject, counted by an upsert that returns the new count. key = what is counted
-- and for whom (code requests per address per hour and per day, per IP per hour; verify tries per IP per hour; new accounts
-- per IP per day; list saves per account per minute); win = the window's number; exp = when the window ends.
CREATE TABLE auth_limits (
  key TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  win INTEGER NOT NULL,
  exp INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX auth_limits_exp ON auth_limits(exp);
