import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineProject } from 'vitest/config';

export default defineProject({
  plugins: [vue()],
  resolve: {
    alias: {
      // Read the rules from source, not from the last build in dist. Otherwise a broken rule in src
      // still passes here until someone rebuilds.
      '@ledger/domain': fileURLToPath(new URL('../../packages/domain/src/index.ts', import.meta.url)),
    },
  },
  test: {
    name: 'web',
    // happy-dom is a light stand-in for a browser, so components render in Node with no browser install.
    environment: 'happy-dom',
    // Vitest 5 caches compiled files on disk and misses tsconfig changes, so a broken setting could
    // still pass. It's set per project because the root config's setting doesn't reach projects.
    fsModuleCache: false,
    // Only source files count. A build leaves compiled copies in dist, and counting those would
    // double the tally.
    include: ['src/**/*.spec.ts'],
  },
});
