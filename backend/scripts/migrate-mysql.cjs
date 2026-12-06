'use strict';

require('dotenv').config();
const { runMysqlMigrations, closeMysql } = require('../src/db/mysql.service');

runMysqlMigrations()
  .then((result) => { console.log(JSON.stringify(result, null, 2)); })
  .catch((error) => { console.error(`[db:mysql:migrate] ${error.message}`); process.exitCode = 1; })
  .finally(() => closeMysql());
