import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  resolve: {
    alias: {
      // The agreement test reads the rules from source, the same way the unit tests do.
      '@ledger/domain': fileURLToPath(new URL('../../packages/domain/src/index.ts', import.meta.url)),
    },
  },
  test: {
    name: 'api-db',
    environment: 'node',
    // Vitest 5 caches compiled files on disk and misses tsconfig changes, so a broken setting could
    // still pass. It's set per project because the root config's setting doesn't reach projects.
    fsModuleCache: false,
    // Only source files count. A build leaves compiled copies in dist, and counting those would
    // double the tally.
    include: ['test-db/**/*.db.spec.ts'],
    // One file at a time. Every file makes its own database, but they share the ledger_app role, and the
    // step 4 race tests will want the server to themselves.
    fileParallelism: false,
  },
});
