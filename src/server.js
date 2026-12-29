const config = require('./config');
const { createRepository } = require('./db');
const { createApp } = require('./app');

async function start() {
  const repository = createRepository(config);
  await repository.init();

  const app = createApp({ config, repository });
  const server = app.listen(config.port, () => {
    console.log(`[PayFlow] Listening on http://localhost:${config.port} (db=${repository.dialect})`);
  });

  const shutdown = async (signal) => {
    console.log(`\n[PayFlow] Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      await repository.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err) => {
  console.error('[PayFlow] Failed to start:', err);
  process.exit(1);
});
