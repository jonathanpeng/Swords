CREATE TABLE accounts (
  id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  admin INTEGER NOT NULL CHECK (admin IN (0, 1)), hash TEXT NOT NULL
);
CREATE TABLE sessions (
  hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, expires INTEGER NOT NULL
);
CREATE INDEX sessions_account ON sessions(account_id);
CREATE INDEX sessions_expiry ON sessions(expires);
CREATE TABLE login_limits (
  key TEXT NOT NULL, window INTEGER NOT NULL, attempts INTEGER NOT NULL, PRIMARY KEY(key, window)
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL, write_token TEXT NOT NULL,
  picture_count INTEGER NOT NULL, row_count INTEGER NOT NULL, created INTEGER NOT NULL
);
CREATE TABLE project_chunks (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, position INTEGER NOT NULL,
  data TEXT NOT NULL, PRIMARY KEY(project_id, position)
);
CREATE TABLE batches (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), project_name TEXT NOT NULL,
  revision INTEGER NOT NULL, owner TEXT NOT NULL REFERENCES accounts(id), user TEXT NOT NULL,
  started INTEGER NOT NULL, status TEXT NOT NULL, outputs TEXT NOT NULL, count INTEGER NOT NULL,
  error TEXT, lease TEXT, lease_until INTEGER, archive_key TEXT
);
CREATE INDEX batch_history ON batches(project_id, started DESC);
CREATE INDEX batch_owner ON batches(owner, status, started);
CREATE TABLE batch_assets (
  batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  picture_id TEXT NOT NULL, PRIMARY KEY(batch_id, picture_id)
);
CREATE INDEX batch_asset_lookup ON batch_assets(picture_id);
