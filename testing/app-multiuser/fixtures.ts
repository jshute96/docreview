/**
 * Fixtures and helpers for the two-user tests.
 *
 * Each test gets an `owner` and a `reviewer`: two docreview browser sessions
 * (signed in with session cookies from the test database) plus a Google API
 * client for each account. Tests change Google Docs through the API clients or
 * through the docreview UI, and check the result in the other one.
 */

import { test as base, expect, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test';
import type { OAuth2Client } from 'google-auth-library';
import { getTestDb, disconnectTestDb } from '../shared/test-db';
import { getTestAuthClient } from '../shared/test-drive';
import { getFixtureUsers, type FixtureRole } from '../shared/test-env';
import { getSessionCookie } from '../shared/test-session';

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

/**
 * The most docreview API requests one user's page may make in one test. Most of
 * these requests make docreview call Google, so a page stuck in a reload or
 * refetch loop would send Google hundreds of calls a minute. A test that goes
 * over the budget has its browser context closed at once and fails, and
 * `maxFailures: 1` in playwright.config.ts then stops the run.
 */
const API_REQUEST_BUDGET = 60;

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
  const overBudget = enforceRequestBudget(user);
  await use(user);
  await context.close();
  const report = overBudget();
  if (report) throw new Error(report);
}

/**
 * Close the user's context when its pages go over API_REQUEST_BUDGET. Returns a
 * function that gives a report of the recent page activity if that happened.
 */
function enforceRequestBudget(user: TestUser): () => string | undefined {
  let apiRequests = 0;
  let tripped = false;
  const recent: string[] = [];
  const note = (line: string) => { recent.push(line); if (recent.length > 40) recent.shift(); };
  user.context.on('page', watch);
  watch(user.page);

  function watch(page: Page) {
    page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) note(`navigated ${frame.url()}`); });
    page.on('pageerror', (err) => note(`page error: ${err.message.slice(0, 200)}`));
    page.on('console', (msg) => { if (msg.type() === 'error' || msg.type() === 'warning') note(`console ${msg.type()}: ${msg.text().slice(0, 200)}`); });
    page.on('request', (req) => {
      const { pathname } = new URL(req.url());
      if (req.isNavigationRequest()) note(`document request ${pathname}`);
      if (!pathname.startsWith('/api/')) return;
      note(`${req.method()} ${pathname}`);
      if (++apiRequests > API_REQUEST_BUDGET && !tripped) {
        tripped = true;
        void user.context.close();
      }
    });
  }

  return () => tripped
    ? `${user.role}'s page made more than ${API_REQUEST_BUDGET} docreview API requests in one test, ` +
      `so its browser was closed to protect Google API quota. Recent activity:\n  ${recent.join('\n  ')}`
    : undefined;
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

// ── Tracking docs in docreview ──

async function findDocId(user: TestUser, googleDocId: string): Promise<string | undefined> {
  const doc = await getTestDb().doc.findUnique({
    where: { userId_googleDocId: { userId: user.userId, googleDocId } },
    select: { docId: true },
  });
  return doc?.docId;
}

async function addDoc(user: TestUser, googleDocId: string): Promise<string> {
  const res = await user.api.post('/api/docs/add', {
    data: { url: `https://docs.google.com/document/d/${googleDocId}/edit` },
  });
  expect(res.ok(), `adding the doc as ${user.role} returned ${res.status()}`).toBe(true);
  const docId = await findDocId(user, googleDocId);
  if (!docId) throw new Error(`the doc was not added for ${user.role}`);
  return docId;
}

/**
 * Track a Google Doc in docreview from a clean slate: remove the user's
 * existing record (with its comment rows and read state), then add the doc
 * again. Returns the docreview doc ID.
 */
export async function trackFresh(user: TestUser, googleDocId: string): Promise<string> {
  const existing = await findDocId(user, googleDocId);
  if (existing) {
    const res = await user.api.delete(`/api/docs/${existing}`);
    expect(res.ok(), `removing the doc as ${user.role} returned ${res.status()}`).toBe(true);
  }
  return addDoc(user, googleDocId);
}

/** Track a Google Doc in docreview, keeping the user's existing record if there is one. */
export async function ensureTracked(user: TestUser, googleDocId: string): Promise<string> {
  return (await findDocId(user, googleDocId)) ?? addDoc(user, googleDocId);
}

// ── Comments page ──

/** Click Refresh on the comments page and wait for the refresh request to finish. */
export async function refreshComments(page: Page): Promise<void> {
  const [res] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/api\/docs\/[^/]+\/refresh$/.test(new URL(r.url()).pathname),
      { timeout: 60_000 },
    ),
    page.locator('button[title="Refresh comments"]').click(),
  ]);
  expect(res.ok(), `refresh returned ${res.status()}`).toBe(true);
  await expect(page.locator('button[title="Refresh comments"] svg.animate-spin')).toBeHidden();
}

/** Open a doc's comments page in `page` and wait until it can be used. */
export async function gotoComments(page: Page, docId: string): Promise<void> {
  // The page fetches the doc's threads from an effect, so that response shows
  // the page has hydrated. A click before hydration does nothing.
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === `/api/docs/${docId}/threads`, { timeout: 60_000 }),
    page.goto(`/comments/${docId}`),
  ]);
}

/** Open a doc's comments page, refresh it from Google and show all threads, closed ones included. */
export async function openComments(user: TestUser, docId: string): Promise<void> {
  await gotoComments(user.page, docId);
  await refreshComments(user.page);
  await showAllThreads(user.page);
}

/** Switch the comments page to show all threads, including resolved and archived ones. */
export async function showAllThreads(page: Page): Promise<void> {
  // The title continues with thread counts, so match its first words only.
  await page.locator('button[title^="Show all comments including resolved"]').click();
}

/**
 * A thread's block in the comment table (each thread is one `<tbody>`), found by
 * text it shows. The match is case-sensitive, unlike Playwright's plain-string
 * `hasText`, so "Owner comment" doesn't also match "Second owner comment".
 */
export function threadRow(page: Page, text: string): Locator {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return page.locator('tbody').filter({ hasText: new RegExp(escaped) });
}

/** Expand a collapsed thread by clicking its date cell. */
export async function expandThread(row: Locator): Promise<void> {
  await row.locator('tr').first().locator('td').first().click();
  await expect(row.locator('textarea[placeholder="Reply..."]')).toBeVisible();
}

/** A word no other thread in the doc contains, so it identifies one test's thread. */
export function uniqueWord(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}`;
}

// ── Database ──

/** The user's comment row for a thread, looked up by the thread's disco ID. */
export async function dbThread(user: TestUser, googleDocId: string, discoId: string) {
  return getTestDb().comment.findFirst({
    where: { googleCommentId: discoId, doc: { userId: user.userId, googleDocId } },
  });
}

/** The user's comment row for a suggestion, looked up by its `suggest.xxx` ID. */
export async function dbSuggestion(user: TestUser, googleDocId: string, suggestionId: string) {
  return getTestDb().comment.findFirst({
    where: { googleSuggestionId: suggestionId, doc: { userId: user.userId, googleDocId } },
  });
}
