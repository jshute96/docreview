/**
 * Test object for the app-live suite.
 *
 * Adds the request budget from shared/request-budget.ts to every test: a test
 * whose pages make too many docreview API requests or page loads has its
 * browser context closed and fails, and `maxFailures: 1` in playwright.config.ts stops the run.
 */

import { test as base } from '@playwright/test';
import { watchRequestBudget } from '../shared/request-budget';

export const test = base.extend<{ requestBudget: void }>({
  // `page` is listed so the test's page exists, and is watched, before the test starts.
  requestBudget: [async ({ context, page: _page }, use) => {
    const budget = await watchRequestBudget(context, "The test's pages", () => void context.close());
    await use();
    const report = budget.report();
    if (report) throw new Error(report);
  }, { auto: true }],
});

export { expect } from '@playwright/test';
export type { Page } from '@playwright/test';
