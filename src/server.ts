import { buildApp } from './app.js';
import { config } from './config/index.js';
import { closeDb } from './providers/supabase/index.js';

const app = await buildApp();

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await closeDb();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ port: config.PORT, host: config.HOST });
  app.log.info(`Quvex API (${config.APP_ENV}) on :${config.PORT}, docs at /docs`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
