require('dotenv').config();

const config = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  dbClient: (process.env.DB_CLIENT || 'sqlite').toLowerCase(),
  sqlitePath: process.env.SQLITE_PATH || './data/payflow.sqlite',
  databaseUrl: process.env.DATABASE_URL || 'postgresql://payflow:payflow_dev@localhost:5432/payflow',
  jwtSecret: process.env.JWT_SECRET || 'payflow-dev-secret-change-in-production',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',
  rateLimit: {
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000),
    maxRequests: Number(process.env.RATE_LIMIT_MAX_REQUESTS || 120),
    authMax: Number(process.env.AUTH_RATE_LIMIT_MAX || 20),
    transferMax: Number(process.env.TRANSFER_RATE_LIMIT_MAX || 30),
  },
};

module.exports = config;
