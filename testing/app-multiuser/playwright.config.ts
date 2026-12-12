/**
 * Playwright config for two-user tests against real Google Docs.
 *
 * Runs docreview in online mode on port 3010 with the test database. The tests
 * act as two Google accounts (see `getFixtureUsers`) on fixture docs that
 * `testing/setup-fixtures.ts` created once. See README.md in this directory.
 *
 * Prerequisites:
 *   testing/setup-test-db.sh             # create and migrate the test database
 *   a manual login for both test users   # see README.md
 *   npx tsx testing/setup-fixtures.ts    # create the fixture docs
 */

import { defineConfig } from '@playwright/test';
import { TEST_BASE_URL, TEST_PORT, buildServerCommand, PROJECT_ROOT, browserEnv } from '../shared/test-env';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  timeout: 120_000, // each test makes several Google API round trips
  expect: { timeout: 15_000 },
  retries: 0, // a retry would repeat writes to Google
  // Stop at the first failure. A failed test may have left the scratch doc in
  // an unexpected state, and a test stopped by the request budget (see
  // fixtures.ts) must not be followed by more pages calling Google. A flag in
  // the fixtures module can't do this: Playwright starts a new worker process
  // after a failure, which resets module state.
  maxFailures: 1,
  workers: 1, // tests share the two accounts, the fixture docs and the test database
  use: {
    baseURL: TEST_BASE_URL,
    launchOptions: { env: browserEnv() },
    channel: 'chrome',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: buildServerCommand({ offline: false }),
    port: TEST_PORT,
    cwd: PROJECT_ROOT,
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
