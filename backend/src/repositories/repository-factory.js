'use strict';

const { isMysqlEnabled } = require('../db/mysql.service');
const { createMysqlRepositories } = require('./mysql.repositories');

let repositories = null;

function getRepositories(options = {}) {
  if (options.repositories) return options.repositories;
  if (!isMysqlEnabled()) return null;
  if (!repositories) repositories = createMysqlRepositories(options);
  return repositories;
}

function getRepositoryBackend() {
  return isMysqlEnabled() ? 'mysql' : 'sqlite';
}

function resetRepositoriesForTests() { repositories = null; }

module.exports = { getRepositories, getRepositoryBackend, resetRepositoriesForTests };
