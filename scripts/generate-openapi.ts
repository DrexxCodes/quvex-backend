/** Writes docs/openapi.json from the Fastify route schemas. No secrets needed. */
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';

import { mkdir, writeFile } from 'node:fs/promises';

const { buildApp } = await import('../src/app.js');
const app = await buildApp();
await app.ready();
await mkdir('docs', { recursive: true });
await writeFile('docs/openapi.json', `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
console.log('wrote docs/openapi.json');
