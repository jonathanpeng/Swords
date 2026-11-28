CREATE TABLE project_assets (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  picture_id TEXT NOT NULL,
  PRIMARY KEY(project_id, picture_id)
);
CREATE INDEX project_assets_picture ON project_assets(picture_id);
CREATE TABLE project_asset_versions (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL
);
CREATE TABLE batch_uploads (
  key TEXT PRIMARY KEY, batch_id TEXT NOT NULL, lease TEXT NOT NULL, upload_id TEXT NOT NULL
);
CREATE INDEX batch_upload_lookup ON batch_uploads(batch_id);
CREATE TABLE cleanup_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_started INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  project_cursor TEXT,
  template_cursor TEXT,
  part_cursor TEXT,
  archive_cursor TEXT
);
INSERT INTO cleanup_state(id) VALUES (1);
