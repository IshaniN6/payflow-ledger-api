const { SqliteRepository } = require('./sqliteRepository');
const { PostgresRepository } = require('./postgresRepository');

function createRepository(config) {
  if (config.dbClient === 'postgres' || config.dbClient === 'postgresql') {
    return new PostgresRepository(config.databaseUrl);
  }
  return new SqliteRepository(config.sqlitePath);
}

module.exports = { createRepository };
