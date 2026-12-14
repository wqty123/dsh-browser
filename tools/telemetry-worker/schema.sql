CREATE TABLE IF NOT EXISTS telemetry_reports (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  plugin_version TEXT NOT NULL,
  os_family TEXT NOT NULL,
  carrier TEXT NOT NULL,
  surface TEXT NOT NULL,
  window_days INTEGER NOT NULL,
  total_calls INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS telemetry_reports_received_at_idx ON telemetry_reports (received_at);

CREATE TABLE IF NOT EXISTS upload_windows (
  ip_hash TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (ip_hash, window_start)
);
