/**
 * Fixtures and helpers for the two-user tests.
 *
 * Each test gets an `owner` and a `reviewer`: two docreview browser sessions
 * (signed in with session cookies from the test database) plus a Google API
 * client for each account. Tests change Google Docs through the API clients or
 * through the docreview UI, and check the result in the other one.
 */

import { test as base, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import type { OAuth2Client } from 'google-auth-library';
import { getTestDb, disconnectTestDb } from '../shared/test-db';
import { getTestAuthClient } from '../shared/test-drive';
import { getFixtureUsers, type FixtureRole } from '../shared/test-env';
import { getSessionCookie } from '../shared/test-session';
import { watchRequestBudget } from '../shared/request-budget';

export interface TestUser {
  role: FixtureRole;
  email: string;
  /** Docreview user ID in the test database. */
  userId: string;
  context: BrowserContext;
  /** A docreview page signed in as this user. */
  page: Page;
  /** Docreview API requests signed in as this user. */
  api: APIRequestContext;
  /** Google API client acting as this user. */
  google: OAuth2Client;
}

export const test = base.extend<{ owner: TestUser; reviewer: TestUser }>({
  owner: async ({ browser, baseURL }, use) => {
    await withUser('owner', await browser.newContext({ baseURL }), use);
  },
  reviewer: async ({ browser, baseURL }, use) => {
    await withUser('reviewer', await browser.newContext({ baseURL }), use);
  },
});

async function withUser(role: FixtureRole, context: BrowserContext, use: (user: TestUser) => Promise<void>) {
  const user = await makeUser(role, context).catch(async (err) => {
    await context.close();
    throw err;
  });
  // Going over the budget closes the context, which fails the test, and
  // `maxFailures: 1` in playwright.config.ts then stops the run.
  const budget = await watchRequestBudget(context, `${role}'s pages`, () => void context.close()).catch(async (err) => {
    await context.close();
    throw err;
  });
  await use(user);
  await context.close();
  const report = budget.report();
  if (report) throw new Error(report);
}

test.afterAll(async () => {
  await disconnectTestDb();
});

export { expect };

async function makeUser(role: FixtureRole, context: BrowserContext): Promise<TestUser> {
  const email = getFixtureUsers()[role];
  await context.addCookies([await getSessionCookie(email)]);
  const dbUser = await getTestDb().user.findUnique({ where: { email } });
  if (!dbUser) throw new Error(`${email} is not in the test database`);
  return {
    role, email, userId: dbUser.id, context,
    page: await context.newPage(),
    api: context.request,
    google: await getTestAuthClient(email),
  };
}

export {
  trackFresh, ensureTracked, gotoComments, openComments, openCommentsUntil, refreshComments, refreshCommentsUntil, showAllThreads, showOpenThreads,
  threadRow, expandThread, uniqueWord, dbThread, dbSuggestion, docStatus, setDocStatus, syncDocRecord, clickToExclude,
} from '../shared/docreview-app';
