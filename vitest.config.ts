import { defineConfig } from 'vitest/config';

// The no-database suite: runs on the laptop, Windows CI and Linux CI.
export default defineConfig({
  test: {
    projects: ['packages/domain', 'apps/api/vitest.config.mts', 'apps/web'],
    // Vitest 5 caches compiled files on disk and doesn't notice tsconfig changes, so a broken setting
    // could still pass. Off, every run compiles from what is on disk now.
    // Each project also turns it off in its own config: this root setting alone doesn't reach them.
    fsModuleCache: false,
  },
});
