CREATE TABLE IF NOT EXISTS app_schema_migrations (
  version VARCHAR(255) PRIMARY KEY,
  checksum VARCHAR(64) NOT NULL,
  applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(80) PRIMARY KEY,
  username VARCHAR(255) NOT NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT 'user',
  student_id VARCHAR(64) NOT NULL DEFAULT '',
  approved TINYINT(1) NOT NULL DEFAULT 1,
  created_at VARCHAR(40) NOT NULL,
  UNIQUE KEY users_username_unique (username)
);

CREATE TABLE IF NOT EXISTS conversations (
  id VARCHAR(80) PRIMARY KEY,
  user_id VARCHAR(80) NOT NULL,
  title VARCHAR(255) NOT NULL DEFAULT '新会话',
  messages_json JSON NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  KEY conversations_user_updated_idx (user_id, updated_at)
);

CREATE TABLE IF NOT EXISTS background_jobs (
  id VARCHAR(80) PRIMARY KEY,
  type VARCHAR(160) NOT NULL,
  payload_json JSON NOT NULL,
  status VARCHAR(32) NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 3,
  available_at BIGINT NOT NULL,
  locked_at BIGINT NULL,
  last_error TEXT NULL,
  idempotency_key VARCHAR(255) NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  completed_at BIGINT NULL,
  UNIQUE KEY background_jobs_idempotency_unique (idempotency_key),
  KEY background_jobs_claim_idx (status, available_at, created_at),
  KEY background_jobs_updated_idx (updated_at),
  CONSTRAINT background_jobs_status_check CHECK (status IN ('queued', 'running', 'retrying', 'succeeded', 'failed'))
);

CREATE TABLE IF NOT EXISTS attachments (
  id VARCHAR(80) PRIMARY KEY,
  owner_user_id VARCHAR(80) NOT NULL,
  conversation_id VARCHAR(80) NULL,
  storage_name VARCHAR(255) NOT NULL,
  object_key TEXT NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  mimetype VARCHAR(255) NOT NULL,
  size BIGINT NOT NULL DEFAULT 0,
  is_image TINYINT(1) NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  UNIQUE KEY attachments_storage_name_unique (storage_name),
  KEY attachments_owner_idx (owner_user_id, expires_at)
);

CREATE TABLE IF NOT EXISTS rag_feedback (
  id VARCHAR(160) NOT NULL,
  user_id VARCHAR(80) NOT NULL,
  conversation_id VARCHAR(80) NOT NULL,
  message_id VARCHAR(160) NOT NULL,
  question_message_id VARCHAR(160) NOT NULL DEFAULT '',
  rating VARCHAR(16) NOT NULL,
  question TEXT NOT NULL,
  answer MEDIUMTEXT NOT NULL,
  trace_id VARCHAR(160) NOT NULL DEFAULT '',
  sources_json JSON NOT NULL,
  eval_status VARCHAR(32) NULL,
  eval_status_at VARCHAR(40) NULL,
  created_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY rag_feedback_created_idx (created_at),
  CONSTRAINT rag_feedback_rating_check CHECK (rating IN ('like', 'dislike'))
);
