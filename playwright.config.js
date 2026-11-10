import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  // All tests share one server and its state.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:8099',
    browserName: 'chromium',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'sh tests/e2e/server.sh',
    url: 'http://127.0.0.1:8099/',
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
