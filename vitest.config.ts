import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The database suites DROP and rebuild the public schema, so they must not run side by side.
    fileParallelism: !process.env.TEST_DATABASE_URL,
  },
});
