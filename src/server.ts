import { buildApp } from './app.js';
import { config } from './config/index.js';
import { startJobs } from './jobs/index.js';
import { firebaseApp } from './providers/fcm/index.js';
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
  if (!firebaseApp()) app.log.warn('Firebase is not configured (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY): push notifications and the device list are off');
  app.log.info(`Quvex API (${config.APP_ENV}) on :${config.PORT}, docs at /docs`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
