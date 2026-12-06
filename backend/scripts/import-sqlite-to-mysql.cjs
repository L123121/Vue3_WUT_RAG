'use strict';

require('dotenv').config();
const { getDatabasePath } = require('../src/db/migration-runner');
const { getPool, closeMysql } = require('../src/db/mysql.service');
const { importSqliteToMysql } = require('../src/db/sqlite-mysql-import');

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('请设置 DATABASE_URL');
  const Database = require('better-sqlite3');
  const sqlite = new Database(process.env.SQLITE_DB_PATH || getDatabasePath(), { readonly: true });
  const pool = getPool();
  const client = await pool.connect();
  try {
    const summary = await importSqliteToMysql({ sqlite, client });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    client.release();
    sqlite.close();
    await closeMysql();
  }
}

main().catch((error) => {
  console.error(`[import-sqlite-to-mysql] ${error.message}`);
  process.exit(1);
});
