import { loadEnvFile, parseEnv, resolveAppEnv } from './env.js';
import type { Env } from './env.js';

/** Loads `.env.<APP_ENV>` then validates. Import this once, everywhere else import `config`. */
const appEnv = resolveAppEnv();
process.env.APP_ENV = appEnv;
loadEnvFile(appEnv);

export const config: Env = parseEnv();
export const isProd = config.APP_ENV === 'prod';
export type { Env } from './env.js';
