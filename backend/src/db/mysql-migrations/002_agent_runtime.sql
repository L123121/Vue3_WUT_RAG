CREATE TABLE IF NOT EXISTS agent_runs (
  id VARCHAR(80) PRIMARY KEY,
  owner_id VARCHAR(80) NOT NULL,
  revision INT NOT NULL,
  status VARCHAR(32) NOT NULL,
  available_at BIGINT NOT NULL,
  lease_until BIGINT NOT NULL DEFAULT 0,
  state_json MEDIUMTEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  KEY idx_agent_runs_owner (owner_id, created_at),
  KEY idx_agent_runs_schedule (status, available_at, lease_until)
);

CREATE TABLE IF NOT EXISTS agent_runtime_kv (
  namespace VARCHAR(64) NOT NULL,
  entry_key VARCHAR(255) NOT NULL,
  revision INT NOT NULL,
  state_json MEDIUMTEXT NOT NULL,
  PRIMARY KEY (namespace, entry_key)
);
