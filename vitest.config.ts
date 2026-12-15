import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The database suites DROP and rebuild the public schema, so they must not run side by side.
    fileParallelism: !process.env.TEST_DATABASE_URL,
    // Every HTTP suite builds the whole app in beforeAll. With dozens of files starting at once (Windows is slowest) the 10s default is not enough.
    hookTimeout: 60_000,
    testTimeout: 30_000,
  },
});
