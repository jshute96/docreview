import { defineConfig } from '@playwright/test';
import { browserEnv } from '../shared/test-env';

export default defineConfig({
  testDir: '.',
  testMatch: 'content-script.spec.ts',
  timeout: 30_000,
  use: {
    baseURL: 'http://localhost:8889',
    channel: 'chrome',
    launchOptions: { env: browserEnv() },
  },
  webServer: {
    command: 'python3 -m http.server 8889 -d snapshots',
    port: 8889,
    reuseExistingServer: true,
  },
});
