import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'api-db',
    environment: 'node',
    // Vitest 5 caches compiled files on disk and misses tsconfig changes, so a broken setting could
    // still pass. It's set per project because the root config's setting doesn't reach projects.
    fsModuleCache: false,
    // Only source files count. A build leaves compiled copies in dist, and counting those would
    // double the tally.
    include: ['test-db/**/*.db.spec.ts'],
  },
});
