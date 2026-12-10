import { buildApp } from './app.js';
import { config } from './config/index.js';
import { startJobs } from './jobs/index.js';
import { closeDb } from './providers/supabase/index.js';

const app = await buildApp();

let jobs: { stop: () => void } | null = null;

const shutdown = async (signal: string) => {
  jobs?.stop();
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await closeDb();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ port: config.PORT, host: config.HOST });
  jobs = startJobs(app.log);
  app.log.info(`Quvex API (${config.APP_ENV}) on :${config.PORT}, docs at /docs`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
