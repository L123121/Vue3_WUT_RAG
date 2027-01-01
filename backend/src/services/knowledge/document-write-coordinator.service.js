"use strict";

const crypto = require("crypto");
const Database = require("better-sqlite3");
const { logEvent } = require("../observability/observability.service");
const { getDatabasePath } = require("../../db/migration-runner");

/**
 * 协调知识库的结构性写入（add / delete / reindex）。
 *
 * 锁放在独立的 sidecar SQLite 文件中，并用 BEGIN IMMEDIATE 跨进程互斥；
 * 不能直接锁业务库的连接，否则删除流程在持锁期间写元数据会被自己阻塞。
 * 锁一直持有到向量操作完成：add 的 30 秒只是 HTTP 等待窗口，后台索引仍继续持锁；
 * 全库重建覆盖 snapshot → reset → 写入，防止新文档被 reset 掉。
 *
 * 配置 REDIS_URL 时优先使用带续租的 Redis 全局锁，避免长任务持有本地事务。
 */
const WRITER_KEY = "knowledge:document-writer";
const WRITER_FIELD = "lock";
const LOCK_LEASE_MS = 30_000;
const LOCK_RENEW_MS = 10_000;

const localQueues = new Map();

function errorWithStatus(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function lockDatabasePath(store) {
  const dbPath = store?._db?.name || getDatabasePath();
  return `${dbPath}.write-lock`;
}

function queueFor(filePath) {
  let queue = localQueues.get(filePath);
  if (!queue) {
    queue = { tail: Promise.resolve() };
    localQueues.set(filePath, queue);
  }
  return queue;
}

function acquireLocalLock(store, operation) {
  const filePath = lockDatabasePath(store);
  const queue = queueFor(filePath);
  let releaseQueue;
  const previous = queue.tail;
  queue.tail = new Promise((resolve) => { releaseQueue = resolve; });

  return previous.then(() => {
    const db = new Database(filePath);
    let token;
    let released = false;
    try {
      db.pragma("busy_timeout = 5000");
      db.exec("CREATE TABLE IF NOT EXISTS write_lock (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL)");
      db.prepare("BEGIN IMMEDIATE").run();
      token = crypto.randomBytes(16).toString("hex");
      db.prepare("INSERT OR REPLACE INTO write_lock (id, token) VALUES (1, ?)").run(token);
    } catch (error) {
      try { if (db.inTransaction) db.prepare("ROLLBACK").run(); } catch { /* ignore */ }
      db.close();
      releaseQueue();
      if (/locked|busy/i.test(error.message)) {
        throw errorWithStatus("知识库重建任务正在执行，请稍后重试", 409, "DOCUMENT_WRITE_BUSY");
      }
      throw error;
    }

    logEvent("debug", "document_write_lock_acquired", {
      operation,
      mode: "sqlite-sidecar",
      owner: token.slice(0, 8),
    });
    return {
      token,
      mode: "sqlite-sidecar",
      release: async () => {
        if (released) return;
        released = true;
        try {
          db.prepare("DELETE FROM write_lock WHERE id = 1 AND token = ?").run(token);
        } finally {
          try {
            if (db.inTransaction) db.prepare("COMMIT").run();
          } finally {
            db.close();
            releaseQueue();
          }
        }
      },
      assertHeld: async () => {
        if (released) return false;
        try {
          const row = db.prepare("SELECT token FROM write_lock WHERE id = 1").get();
          return row?.token === token && db.inTransaction;
        } catch {
          return false;
        }
      },
    };
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireRedisLock(runtime, operation) {
  const token = crypto.randomBytes(16).toString("hex");
  const deadline = Date.now() + 5000;
  for (;;) {
    if (await runtime.command("SET", WRITER_KEY, token, "NX", "PX", LOCK_LEASE_MS) === "OK") break;
    if (Date.now() >= deadline) {
      throw errorWithStatus("知识库重建任务正在执行，请稍后重试", 409, "DOCUMENT_WRITE_BUSY");
    }
    await delay(100);
  }

  let released = false;
  let renewing = null;
  const renew = async () => {
    if (released) return;
    try {
      const result = await runtime.command("EVAL", "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end", 1, WRITER_KEY, token, LOCK_LEASE_MS);
      if (result !== 1) throw new Error("知识库写锁已失效");
    } catch (error) {
      logEvent("error", "document_write_lock_lost", { operation, error: error.message });
    }
  };
  const timer = setInterval(() => { renewing = renew(); }, LOCK_RENEW_MS);
  timer.unref();

  logEvent("debug", "document_write_lock_acquired", {
    operation,
    mode: "redis",
    owner: token.slice(0, 8),
  });
  return {
    token,
    mode: "redis",
    release: async () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      if (renewing) await renewing.catch(() => {});
      try {
        await runtime.command("EVAL", "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end", 1, WRITER_KEY, token);
      } catch (error) {
        logEvent("warn", "document_write_lock_release_failed", { operation, error: error.message });
      }
    },
    assertHeld: async () => {
      if (released) return false;
      try {
        return await runtime.command("GET", WRITER_KEY) === token;
      } catch (error) {
        logEvent("error", "document_write_lock_check_failed", { operation, error: error.message });
        return false;
      }
    },
  };
}

async function acquireWriteLock(store, operation) {
  const { getRedisRuntime } = require("../runtime/redis-runtime.service");
  const runtime = getRedisRuntime();
  if (runtime.enabled) {
    try {
      return await acquireRedisLock(runtime, operation);
    } catch (error) {
      if (error.code === "DOCUMENT_WRITE_BUSY") throw error;
      logEvent("warn", "document_write_redis_lock_fallback", { operation, error: error.message });
    }
  }
  return acquireLocalLock(store, operation);
}

async function nextRevisionToken(store) {
  const raw = await store.hget("document:revisions", "revision");
  const match = /^(\d+)_(\d+)$/.exec(String(raw || ""));
  const previous = match ? Number(match[2]) : Number(raw) || 0;
  const token = `${Date.now()}_${previous + 1}`;
  await store.hset("document:revisions", { revision: token });
  return token;
}

async function isCurrentRevision(store, docId, revision) {
  if (!docId || !revision) return false;
  const doc = await store.hgetall(`document:${docId}`);
  return Boolean(doc?.id && doc.indexRevision === revision);
}

async function withDocumentWriteLock(store, docId, operation, fn, { holdThroughIndex = false } = {}) {
  const lock = await acquireWriteLock(store, `${operation}:${docId}`);
  let released = false;
  const releaseLock = async () => {
    if (released) return;
    released = true;
    await lock.release();
  };
  const assertHeld = async () => {
    if (released) return false;
    if (typeof lock.assertHeld !== 'function') return true;
    return lock.assertHeld();
  };
  try {
    const revision = await nextRevisionToken(store);
    const result = await fn({ revision, lock, releaseLock, assertHeld });
    if (!holdThroughIndex) await releaseLock();
    return result;
  } catch (error) {
    await releaseLock();
    throw error;
  }
}

module.exports = {
  WRITER_KEY,
  WRITER_FIELD,
  acquireWriteLock,
  withDocumentWriteLock,
  nextRevisionToken,
  isCurrentRevision,
  errorWithStatus,
};
