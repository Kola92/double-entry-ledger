import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  resolve: {
    alias: {
      // Read the rules from source, not from the last build in dist. Otherwise a broken rule in src
      // still passes here until someone rebuilds.
      '@ledger/domain': fileURLToPath(new URL('../../packages/domain/src/index.ts', import.meta.url)),
    },
  },
  test: {
    name: 'api',
    environment: 'node',
    // Vitest 5 caches compiled files on disk and misses tsconfig changes, so a broken setting could
    // still pass. It's set per project because the root config's setting doesn't reach projects.
    fsModuleCache: false,
    // Only source files count. A build leaves compiled copies in dist, and counting those would
    // double the tally.
    include: ['src/**/*.spec.ts'],
  },
});
