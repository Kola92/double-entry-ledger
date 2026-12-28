import { defineConfig } from 'vitest/config';

// The Postgres suite: Linux CI only. With no database it fails, it never skips.
export default defineConfig({
  test: {
    // Show console output from passing tests too, so CI prints the server's full version.
    silent: false,
    projects: ['apps/api/vitest.db.config.mts'],
    // Each project also turns it off in its own config: this root setting alone doesn't reach them.
    fsModuleCache: false,
  },
});
