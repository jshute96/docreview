/**
 * Helpers for driving the docreview app in live tests: tracking a doc for a
 * user, the comments page, and reading the user's rows from the test database.
 * Shared by the suites that run against real Google Docs.
 *
 * URLs are absolute, because a browser the tests attach to has no `baseURL`.
 */

import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { DocStatus } from '@prisma/client';
import { getTestDb } from './test-db';
import { TEST_BASE_URL } from './test-env';

/** A signed-in docreview user, as far as these helpers need one. */
export interface AppUser {
  /** Docreview user ID in the test database. */
  userId: string;
  /** Docreview API requests signed in as this user. */
  api: APIRequestContext;
  /** Named in error messages when set. */
  role?: string;
}

// ── Tracking docs in docreview ──

async function findDocId(user: AppUser, googleDocId: string): Promise<string | undefined> {
  const doc = await getTestDb().doc.findUnique({
    where: { userId_googleDocId: { userId: user.userId, googleDocId } },
    select: { docId: true },
  });
  return doc?.docId;
}

async function addDoc(user: AppUser, googleDocId: string): Promise<string> {
  const res = await user.api.post(`${TEST_BASE_URL}/api/docs/add`, {
    data: { url: `https://docs.google.com/document/d/${googleDocId}/edit` },
  });
  expect(res.ok(), `adding the doc as ${user.role ?? 'the test user'} returned ${res.status()}`).toBe(true);
  const docId = await findDocId(user, googleDocId);
  if (!docId) throw new Error(`the doc was not added for ${user.role ?? 'the test user'}`);
  return docId;
}

/**
 * Track a Google Doc in docreview from a clean slate: remove the user's
 * existing record (with its comment rows and read state), then add the doc
 * again. Returns the docreview doc ID.
 */
export async function trackFresh(user: AppUser, googleDocId: string): Promise<string> {
  const existing = await findDocId(user, googleDocId);
  if (existing) {
    const res = await user.api.delete(`${TEST_BASE_URL}/api/docs/${existing}`);
    expect(res.ok(), `removing the doc as ${user.role ?? 'the test user'} returned ${res.status()}`).toBe(true);
  }
  return addDoc(user, googleDocId);
}

/** Track a Google Doc in docreview, keeping the user's existing record if there is one. */
export async function ensureTracked(user: AppUser, googleDocId: string): Promise<string> {
  return (await findDocId(user, googleDocId)) ?? addDoc(user, googleDocId);
}

/** The Inbox status of a user's docreview record of a doc. */
export async function docStatus(docId: string): Promise<DocStatus | undefined> {
  return (await getTestDb().doc.findUnique({ where: { docId }, select: { status: true } }))?.status;
}

/** Move a user's docreview record of a doc to the Inbox or out of it. */
export async function setDocStatus(user: AppUser, docId: string, status: DocStatus): Promise<void> {
  const res = await user.api.patch(`${TEST_BASE_URL}/api/docs/${docId}`, { data: { status } });
  expect(res.ok(), `setting the doc's status as ${user.role ?? 'the test user'} returned ${res.status()}`).toBe(true);
}

/** Sync a user's docreview record of a doc with Google, if they track it. */
export async function syncDocRecord(user: AppUser, googleDocId: string): Promise<void> {
  const docId = await findDocId(user, googleDocId);
  if (!docId) return;
  const res = await user.api.post(`${TEST_BASE_URL}/api/docs/${docId}/refresh`);
  expect(res.ok(), `refreshing the doc as ${user.role ?? 'the test user'} returned ${res.status()}`).toBe(true);
  await res.body(); // the route answers as a stream, which ends when the sync is done
}

/**
 * Take a filter button that is off to "exclude". That needs two clicks less
 * than a second apart: a later second click turns the filter off instead. An
 * excluded filter shows a strike across its button, so check for that, and
 * click twice again if the pair came out too slow.
 */
export async function clickToExclude(button: Locator): Promise<void> {
  const strike = button.locator('span[aria-hidden]');
  for (let attempt = 0; attempt < 3; attempt++) {
    await button.click();
    await button.click();
    if (await strike.count() > 0) return;
  }
  await expect(strike, 'the filter button shows its "exclude" strike').toHaveCount(1);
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

/**
 * Refresh the comments page until `arrived` reports that a change made through
 * a Google API has reached docreview, for at most three refreshes a few seconds
 * apart. A write to Google isn't always visible to the next read, more so when
 * it was made through one API and is read through another. Assert on the state
 * afterwards: this returns after the last refresh whether or not it arrived.
 */
export async function refreshCommentsUntil(page: Page, arrived: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await page.waitForTimeout(3000);
    await refreshComments(page);
    if (await arrived()) return;
  }
}

/** Open a doc's comments page in `page` and wait until it can be used. */
export async function gotoComments(page: Page, docId: string): Promise<void> {
  // The page fetches the doc's threads from an effect, so that response shows
  // the page has hydrated. A click before hydration does nothing.
  await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === `/api/docs/${docId}/threads`, { timeout: 60_000 }),
    page.goto(`${TEST_BASE_URL}/comments/${docId}`),
  ]);
}

/**
 * Open a doc's comments page, refresh it until `arrived` reports that a change
 * made through a Google API has reached docreview (see `refreshCommentsUntil`),
 * and show all threads, closed ones included.
 */
export async function openCommentsUntil(user: { page: Page }, docId: string, arrived: () => Promise<boolean>): Promise<void> {
  await gotoComments(user.page, docId);
  await refreshCommentsUntil(user.page, arrived);
  await showAllThreads(user.page);
}

/** Open a doc's comments page, refresh it from Google and show all threads, closed ones included. */
export async function openComments(user: { page: Page }, docId: string): Promise<void> {
  await gotoComments(user.page, docId);
  await refreshComments(user.page);
  await showAllThreads(user.page);
}

/** Switch the comments page to show only unresolved threads, whatever their Inbox status. */
export async function showOpenThreads(page: Page): Promise<void> {
  await page.locator('button[title^="Show all unresolved comments"]').click();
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
export async function dbThread(user: { userId: string }, googleDocId: string, discoId: string) {
  return getTestDb().comment.findFirst({
    where: { googleCommentId: discoId, doc: { userId: user.userId, googleDocId } },
  });
}

/** The user's comment row for a suggestion, looked up by its `suggest.xxx` ID. */
export async function dbSuggestion(user: { userId: string }, googleDocId: string, suggestionId: string) {
  return getTestDb().comment.findFirst({
    where: { googleSuggestionId: suggestionId, doc: { userId: user.userId, googleDocId } },
  });
}
