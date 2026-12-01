/**
 * Playwright config for tests of the Chrome extension against real Google Docs.
 *
 * The tests attach to a browser that is already running with the extension
 * loaded and a Google account signed in (testing/open-browser-with-extension.sh),
 * and run docreview in online mode on port 3010. Playwright launches no browser
 * of its own. See README.md in this directory.
 */

import { defineConfig } from '@playwright/test';
import { TEST_PORT, buildServerCommand, PROJECT_ROOT } from '../shared/test-env';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: 1, // the tests share the attached browsers
  // Stop at the first failure, so a test stopped by the request budget (see
  // fixtures.ts) is not followed by more pages calling Google.
  maxFailures: 1,
  webServer: {
    command: buildServerCommand({ offline: false }),
    port: TEST_PORT,
    cwd: PROJECT_ROOT,
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
