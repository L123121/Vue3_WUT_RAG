'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { logEvent } = require('../services/observability/observability.service');

const MIGRATIONS_DIR = path.join(__dirname, 'mysql-migrations');
let pool = null;

function isMysqlEnabled() {
  return config.database?.backend === 'mysql';
}

function toPlaceholders(sql) {
  return String(sql).replace(/\$(\d+)/g, '?');
}

function splitStatements(sql) {
  return String(sql)
    .split(';')
    .map((part) => part.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
}

function pack(result) {
  const [rows] = result;
  if (Array.isArray(rows)) return { rows, rowCount: rows.length };
  return { rows: [], rowCount: rows?.affectedRows || 0 };
}

function wrapConnection(connection) {
  return {
    async query(sql, params = []) {
      return pack(await connection.query(toPlaceholders(sql), params));
    },
    release() {
      connection.release();
    },
  };
}

function getPool(options = {}) {
  if (options.pool) return options.pool;
  if (config.database?.backend === 'postgres') {
    throw new Error('DATABASE_BACKEND=postgres 已移除，请改为 mysql，DATABASE_URL 使用 mysql://用户:密码@主机:3306/库名');
  }
  if (!isMysqlEnabled()) return null;
  if (!config.database?.url) throw new Error('DATABASE_BACKEND=mysql 时必须设置 DATABASE_URL');
  if (pool) return pool;
  const mysql = require('mysql2/promise');
  pool = mysql.createPool({
    uri: config.database.url,
    connectionLimit: config.database?.poolMax || 10,
    waitForConnections: true,
    connectTimeout: config.database?.connectTimeoutMs || 5000,
    // 本机无 TLS 时，caching_sha2_password 需要取回服务器公钥。只在未启用 SSL 时打开。
    allowPublicKeyRetrieval: config.database?.ssl !== true,
    enableKeepAlive: true,
    multipleStatements: true,
    timezone: 'Z',
  });
  pool.on('error', (error) => logEvent('error', 'mysql_pool_error', { error: error.message }));
  const rawQuery = pool.query.bind(pool);
  pool.query = async (sql, params = []) => pack(await rawQuery(toPlaceholders(sql), params));
  pool.connect = async () => wrapConnection(await pool.getConnection());
  return pool;
}

function migrations(directory = MIGRATIONS_DIR) {
  return fs.readdirSync(directory).filter((name) => /^\d+_.+\.sql$/i.test(name)).sort();
}

async function runMysqlMigrations(options = {}) {
  const client = options.client || await getPool(options)?.connect();
  if (!client) throw new Error('MySQL 未启用或 DATABASE_URL 未配置');
  const release = !options.client;
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS app_schema_migrations (
      version VARCHAR(255) PRIMARY KEY,
      checksum VARCHAR(64) NOT NULL,
      applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    )`);
    const applied = new Map((await client.query('SELECT version, checksum FROM app_schema_migrations')).rows.map((row) => [row.version, row.checksum]));
    const done = [];
    const migrationDir = options.migrationsDir || MIGRATIONS_DIR;
    const migrationNames = migrations(migrationDir);
    for (const name of migrationNames) {
      const sql = fs.readFileSync(path.join(migrationDir, name), 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');
      const existing = applied.get(name);
      if (existing) {
        if (existing !== checksum) throw new Error(`MySQL migration checksum mismatch: ${name}`);
        continue;
      }
      await client.query('START TRANSACTION');
      try {
        for (const statement of splitStatements(sql)) await client.query(statement);
        await client.query('INSERT INTO app_schema_migrations (version, checksum) VALUES (?, ?)', [name, checksum]);
        await client.query('COMMIT');
        done.push(name);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }
    return { applied: done, currentVersion: migrationNames.at(-1) || null };
  } finally {
    if (release) client.release();
  }
}

async function probeMysql(options = {}) {
  if (!isMysqlEnabled() && !options.pool) return { status: 'disabled', enabled: false };
  try {
    const activePool = getPool(options);
    await activePool.query('SELECT 1');
    return { status: 'ready', enabled: true };
  } catch (error) {
    return { status: 'unavailable', enabled: true, lastError: error.message };
  }
}

async function closeMysql() {
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end();
}

module.exports = {
  MIGRATIONS_DIR,
  isMysqlEnabled,
  getPool,
  migrations,
  runMysqlMigrations,
  probeMysql,
  closeMysql,
  toPlaceholders,
  splitStatements,
};
