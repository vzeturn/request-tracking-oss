import { configDefaults, defineConfig } from 'vitest/config';

// Tests import web modules directly; they resolve `@shared` the same way the web build does.
// e2e/ holds the Playwright journeys (`pnpm e2e`), not unit tests; .worktrees/ holds other branches checked out locally.
// Coverage is opt-in (`pnpm test:coverage`) and checked by scripts/coverage-ratchet.mjs.
export default defineConfig({
  // 'cloudflare:workers' only exists inside workerd; tests that import src/index.ts get a stub of its Workflow base class.
  resolve: { alias: { '@shared': new URL('./src/shared.ts', import.meta.url).pathname, 'cloudflare:workers': new URL('./test/stubs/cloudflareWorkers.ts', import.meta.url).pathname } },
  test: {
    // Cap workers: an uncapped run spawned ~20 node workers and froze the shared iMac.
    pool: 'threads',
    maxWorkers: 4,
    // The iMac runs many sessions at once; the default 5 s timeout flaked the deploy gate under load.
    testTimeout: 30000,
    hookTimeout: 30000,
    exclude: [...configDefaults.exclude, 'e2e/**', '.worktrees/**', '.claude/worktrees/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      reporter: ['text-summary', 'json-summary'],
      reportsDirectory: 'coverage',
      reportOnFailure: true,
    },
  },
});
