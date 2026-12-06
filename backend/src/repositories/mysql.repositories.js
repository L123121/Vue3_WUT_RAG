'use strict';

const { getPool } = require('../db/mysql.service');

const asDate = (value) => value ? new Date(value).toISOString() : new Date().toISOString();
const asNumber = (value) => Number(value) || 0;
const asJson = (value, fallback) => {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value;
};
const asBool = (value) => value === true || value === 1;

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    name: row.name || row.username,
    role: row.role || 'user',
    studentId: row.student_id || '',
    approved: asBool(row.approved),
    createdAt: asDate(row.created_at),
  };
}

class MysqlUserRepository {
  constructor(options = {}) { this.pool = options.pool || getPool(options); }
  async findByUsername(username) { return (await this.pool.query('SELECT * FROM users WHERE lower(username) = lower(?)', [username])).rows[0] || null; }
  async findById(id) { return (await this.pool.query('SELECT * FROM users WHERE id = ?', [id])).rows[0] || null; }
  async insert(user) {
    await this.pool.query(`INSERT INTO users (id, username, name, password_hash, role, student_id, approved, created_at)
      VALUES (?,?,?,?,?,?,?,?)`, [user.id, user.username, user.name, user.password_hash, user.role, user.student_id, user.approved !== 0 ? 1 : 0, user.created_at]);
    return this.findById(user.id);
  }
  async updatePassword(id, passwordHash) {
    await this.pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, id]);
    return this.findById(id);
  }
}

class MysqlConversationRepository {
  constructor(options = {}) { this.pool = options.pool || getPool(options); }
  normalize(row) {
    return row ? {
      id: row.id,
      title: row.title,
      messages: asJson(row.messages_json, []),
      createdAt: asDate(row.created_at),
      updatedAt: asDate(row.updated_at),
    } : null;
  }
  async list(userId) { return (await this.pool.query('SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC', [userId])).rows.map((row) => this.normalize(row)); }
  async get(userId, id) { return this.normalize((await this.pool.query('SELECT * FROM conversations WHERE user_id = ? AND id = ?', [userId, id])).rows[0]); }
  async create(userId, conversation) {
    await this.pool.query(`INSERT INTO conversations (id, user_id, title, messages_json, created_at, updated_at)
      VALUES (?,?,?,?,?,?)`, [conversation.id, userId, conversation.title, JSON.stringify(conversation.messages || []), conversation.createdAt, conversation.updatedAt]);
    return this.get(userId, conversation.id);
  }
  async save(userId, conversation) {
    await this.pool.query(`UPDATE conversations SET title = ?, messages_json = ?, updated_at = ?
      WHERE user_id = ? AND id = ?`, [conversation.title, JSON.stringify(conversation.messages || []), conversation.updatedAt, userId, conversation.id]);
    return this.get(userId, conversation.id);
  }
  async delete(userId, id) { return (await this.pool.query('DELETE FROM conversations WHERE user_id = ? AND id = ?', [userId, id])).rowCount > 0; }
}

class MysqlAttachmentRepository {
  constructor(options = {}) { this.pool = options.pool || getPool(options); }
  normalize(row) {
    return row ? {
      id: row.id,
      ownerUserId: row.owner_user_id,
      conversationId: row.conversation_id,
      storageName: row.storage_name,
      objectKey: row.object_key,
      originalName: row.original_name,
      mimetype: row.mimetype,
      size: asNumber(row.size),
      isImage: asBool(row.is_image),
      createdAt: asNumber(row.created_at),
      expiresAt: asNumber(row.expires_at),
    } : null;
  }
  async create(value) {
    await this.pool.query(`INSERT INTO attachments (id, owner_user_id, conversation_id, storage_name, object_key, original_name, mimetype, size, is_image, created_at, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [value.id, value.ownerUserId, value.conversationId, value.storageName, value.objectKey, value.originalName, value.mimetype, value.size, value.isImage ? 1 : 0, value.createdAt, value.expiresAt]);
    return this.getById(value.id);
  }
  async getById(id) { return this.normalize((await this.pool.query('SELECT * FROM attachments WHERE id = ?', [id])).rows[0]); }
  async getByStorageName(name) { return this.normalize((await this.pool.query('SELECT * FROM attachments WHERE storage_name = ?', [name])).rows[0]); }
  async setObjectKey(id, objectKey) {
    await this.pool.query('UPDATE attachments SET object_key = ? WHERE id = ?', [objectKey, id]);
    return this.getById(id);
  }
  async delete(id) { return (await this.pool.query('DELETE FROM attachments WHERE id = ?', [id])).rowCount > 0; }
  async listExpired(now) { return (await this.pool.query('SELECT * FROM attachments WHERE expires_at <= ?', [now])).rows.map((row) => this.normalize(row)); }
  async listAll() { return (await this.pool.query('SELECT * FROM attachments')).rows.map((row) => this.normalize(row)); }
}

class MysqlFeedbackRepository {
  constructor(options = {}) { this.pool = options.pool || getPool(options); }
  normalize(row) {
    return row ? {
      id: row.id,
      userId: row.user_id,
      conversationId: row.conversation_id,
      messageId: row.message_id,
      questionMessageId: row.question_message_id,
      rating: row.rating,
      question: row.question,
      answer: row.answer,
      traceId: row.trace_id,
      sources: asJson(row.sources_json, []),
      evalStatus: row.eval_status || undefined,
      evalStatusAt: row.eval_status_at ? asDate(row.eval_status_at) : undefined,
      createdAt: asDate(row.created_at),
    } : null;
  }
  async upsert(value) {
    const params = [value.id, value.userId, value.conversationId, value.messageId, value.questionMessageId || '', value.rating, value.question || '', value.answer || '', value.traceId || '', JSON.stringify(value.sources || []), value.evalStatus || null, value.evalStatusAt || null, value.createdAt || new Date().toISOString()];
    await this.pool.query(`INSERT INTO rag_feedback (id,user_id,conversation_id,message_id,question_message_id,rating,question,answer,trace_id,sources_json,eval_status,eval_status_at,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) AS new
      ON DUPLICATE KEY UPDATE rating=new.rating, question=new.question, answer=new.answer, trace_id=new.trace_id, sources_json=new.sources_json, eval_status=new.eval_status, eval_status_at=new.eval_status_at`, params);
    return this.get(value.userId, value.id);
  }
  async get(userId, id) { return this.normalize((await this.pool.query('SELECT * FROM rag_feedback WHERE user_id = ? AND id = ?', [userId, id])).rows[0]); }
  async list() { return (await this.pool.query('SELECT * FROM rag_feedback ORDER BY created_at DESC')).rows.map((row) => this.normalize(row)); }
}

class MysqlJobRepository {
  constructor(options = {}) { this.pool = options.pool || getPool(options); }
  normalize(row) {
    return row ? {
      id: row.id,
      type: row.type,
      payload: asJson(row.payload_json, {}),
      status: row.status,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      availableAt: asNumber(row.available_at),
      lockedAt: row.locked_at === null || row.locked_at === undefined ? null : asNumber(row.locked_at),
      lastError: row.last_error,
      idempotencyKey: row.idempotency_key,
      createdAt: asNumber(row.created_at),
      updatedAt: asNumber(row.updated_at),
      completedAt: row.completed_at === null || row.completed_at === undefined ? null : asNumber(row.completed_at),
    } : null;
  }
  async get(id) { return this.normalize((await this.pool.query('SELECT * FROM background_jobs WHERE id = ?', [id])).rows[0]); }
  async enqueue(value) {
    await this.pool.query(`INSERT INTO background_jobs (id,type,payload_json,status,attempts,max_attempts,available_at,idempotency_key,created_at,updated_at)
      VALUES (?,?,?,'queued',0,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE idempotency_key = idempotency_key`, [value.id, value.type, JSON.stringify(value.payload || {}), value.maxAttempts, value.availableAt, value.idempotencyKey, value.createdAt, value.updatedAt]);
    if (value.idempotencyKey) return this.normalize((await this.pool.query('SELECT * FROM background_jobs WHERE idempotency_key = ?', [value.idempotencyKey])).rows[0]);
    return this.get(value.id);
  }
  async list(options = {}) {
    const params = [];
    let where = '';
    if (options.status) {
      params.push(options.status);
      where = 'WHERE status=?';
    }
    params.push(Math.min(Math.max(Number(options.limit) || 50, 1), 200));
    return (await this.pool.query(`SELECT * FROM background_jobs ${where} ORDER BY created_at DESC LIMIT ?`, params)).rows.map((row) => this.normalize(row));
  }
}

function createMysqlRepositories(options = {}) {
  return {
    users: new MysqlUserRepository(options),
    conversations: new MysqlConversationRepository(options),
    attachments: new MysqlAttachmentRepository(options),
    feedback: new MysqlFeedbackRepository(options),
    jobs: new MysqlJobRepository(options),
    publicUser,
  };
}

module.exports = {
  createMysqlRepositories,
  MysqlUserRepository,
  MysqlConversationRepository,
  MysqlAttachmentRepository,
  MysqlFeedbackRepository,
  MysqlJobRepository,
  publicUser,
};
