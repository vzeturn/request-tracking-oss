import { defineConfig, devices } from '@playwright/test';
import { BASE_URL } from './e2e/accounts.mjs';

// Browser journeys of the hub (RT-0318, M3), against a local Worker over a throw-away D1 (e2e/serve.mjs).
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: { baseURL: BASE_URL, trace: 'off', locale: 'vi-VN' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
  ],
  webServer: {
    command: 'node e2e/serve.mjs',
    url: `${BASE_URL}/healthz`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
