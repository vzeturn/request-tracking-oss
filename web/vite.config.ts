import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { defineConfig, type Plugin } from 'vite';

/** Serves axe-core from the hub at /vendor/axe.min.js for the page-shot accessibility check (RT-0318, src/services/pageQuality.ts). */
function axeAsset(): Plugin {
  const source = (): string => readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
  return {
    name: 'rt-axe-asset',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'vendor/axe.min.js', source: source() });
    },
  };
}

/** Serves agent/ai_usage_push.py at /cloud/ai-usage-push.py for cloud lead sessions (RT-0605, ADR 0095): one source, no copy. */
function aiUsagePushAsset(): Plugin {
  return {
    name: 'rt-ai-usage-push',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'cloud/ai-usage-push.py', source: readFileSync(new URL('../agent/ai_usage_push.py', import.meta.url), 'utf8') });
    },
  };
}

/** Serves agent/cloud_limits_push.py at /cloud/claude-limits-push.py: a cloud session pushes its account's limits (RT-0699). */
function cloudLimitsPushAsset(): Plugin {
  return {
    name: 'rt-cloud-limits-push',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'cloud/claude-limits-push.py', source: readFileSync(new URL('../agent/cloud_limits_push.py', import.meta.url), 'utf8') });
    },
  };
}

export default defineConfig({
  root: __dirname,
  plugins: [react(), axeAsset(), aiUsagePushAsset(), cloudLimitsPushAsset()],
  resolve: { alias: { '@shared': new URL('../src/shared.ts', import.meta.url).pathname } },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
  // `pnpm dev` runs the Worker on 8787; the Vite dev server forwards API calls to it.
  server: { port: 5183, proxy: { '/api': 'http://127.0.0.1:8787' } },
});
