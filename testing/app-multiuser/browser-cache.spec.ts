/**
 * The cache of doc titles that the doc list keeps in the browser's local
 * storage, as the reviewer: it saves a request to Google on the next load, old
 * entries are dropped, the menu can clear it, and the page is shown whether or
 * not titles could be fetched.
 *
 * Nothing is written to Google.
 */

import type { Page, Request } from '@playwright/test';
import { getFixtureDoc } from '../shared/fixtures-file';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, ensureTracked, type TestUser } from './fixtures';
import { docLink } from './doc-list-state';

const isMetadata = (r: Request) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/docs/metadata';

/** The doc IDs each title request of a page load asks for. */
function recordTitleRequests(page: Page): { ids: string[]; stop(): void } {
  const ids: string[] = [];
  const onRequest = (r: Request) => {
    if (isMetadata(r)) ids.push(...((r.postDataJSON() as { googleDocIds?: string[] }).googleDocIds ?? []));
  };
  page.on('request', onRequest);
  return { ids, stop: () => page.off('request', onRequest) };
}

async function loadDocList(page: Page): Promise<void> {
  await page.goto(`${TEST_BASE_URL}/docs`);
  await page.waitForLoadState('networkidle');
}

/** The cache keys in the page's local storage. All of them start with "docr:". */
const cacheKeys = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('docr:')));
const titleKey = (user: TestUser, googleDocId: string) => `docr:${user.userId}:meta:${googleDocId}`;

/**
 * Record, in each page the context loads, how long the style that hides the
 * page until titles are in place stayed in the document.
 */
async function recordHideTime(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __hiddenMs?: number };
    let addedAt: number | undefined;
    new MutationObserver(() => {
      const present = !!document.getElementById('hide-until-titles');
      if (present && addedAt === undefined) addedAt = performance.now();
      if (!present && addedAt !== undefined && w.__hiddenMs === undefined) w.__hiddenMs = performance.now() - addedAt;
    }).observe(document, { childList: true, subtree: true });
  });
}

/**
 * Check that the page was hidden and then shown by the code that puts the
 * titles in place. The hiding style also removes itself after 2 seconds as a
 * fallback, so the check is on the time: well under that.
 */
async function expectPageShown(page: Page): Promise<void> {
  await expect(page.locator('#hide-until-titles')).toHaveCount(0);
  expect(await page.evaluate(() => getComputedStyle(document.body).visibility)).toBe('visible');
  const hiddenMs = await page.evaluate(() => (window as unknown as { __hiddenMs?: number }).__hiddenMs);
  expect(hiddenMs, 'the page was hidden for a moment').toBeDefined();
  expect(hiddenMs!, 'the page was shown before the 2 second fallback').toBeLessThan(1500);
}

test.describe('Doc title cache in the browser', () => {
  test('a title fetched once is cached, and the next load does not ask for it again', async ({ reviewer }) => {
    const page = reviewer.page;
    const fixture = getFixtureDoc('threads');
    const docId = await ensureTracked(reviewer, fixture.docId);

    // Load the page once first, so that the server has compiled it and the
    // time measured below doesn't include that. Then empty the cache again.
    await loadDocList(page);
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage).filter((k) => k.startsWith('docr:'))) localStorage.removeItem(key);
    });

    await recordHideTime(page);
    // With no cache, the load asks for the title.
    const first = recordTitleRequests(page);
    await loadDocList(page);
    first.stop();
    expect(first.ids).toContain(fixture.docId);
    await expect(docLink(page, docId)).toHaveText(fixture.title);
    await expectPageShown(page);
    const entry = await page.evaluate((key) => localStorage.getItem(key), titleKey(reviewer, fixture.docId));
    expect(JSON.parse(entry ?? '{}')).toMatchObject({ value: { title: fixture.title } });

    // The second load takes the title from the cache.
    const second = recordTitleRequests(page);
    await loadDocList(page);
    second.stop();
    expect(second.ids).not.toContain(fixture.docId);
    await expect(docLink(page, docId)).toHaveText(fixture.title);
    await expectPageShown(page);
  });

  test('an entry unused for over 30 days is dropped on load, and Clear cache empties the cache', async ({ reviewer }) => {
    const page = reviewer.page;
    const fixture = getFixtureDoc('threads');
    await ensureTracked(reviewer, fixture.docId);
    await loadDocList(page);
    expect(await cacheKeys(page)).toContain(titleKey(reviewer, fixture.docId));

    // Plant two entries for docs that don't exist: one old, one new.
    const oldKey = titleKey(reviewer, 'old-entry-for-the-eviction-test');
    const newKey = titleKey(reviewer, 'new-entry-for-the-eviction-test');
    await page.evaluate(([oldK, newK]) => {
      const entry = (cachedAt: Date) => JSON.stringify({ value: { title: 'x', owner: null }, syncedAt: cachedAt.toISOString(), cachedAt: cachedAt.toISOString() });
      localStorage.setItem(oldK, entry(new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)));
      localStorage.setItem(newK, entry(new Date()));
    }, [oldKey, newKey]);
    await loadDocList(page);
    const afterReload = await cacheKeys(page);
    expect(afterReload).not.toContain(oldKey);
    expect(afterReload).toContain(newKey);
    expect(afterReload).toContain(titleKey(reviewer, fixture.docId));

    // Clear cache removes every entry and reports how many.
    await page.getByTitle('More options').click();
    await page.getByRole('menuitem', { name: 'Clear cache', exact: true }).click();
    await expect(page.getByText(new RegExp(`^Cleared ${afterReload.length} cached items?$`))).toBeVisible();
    expect(await cacheKeys(page)).toEqual([]);
    // The next load fetches the titles again.
    const reload = recordTitleRequests(page);
    await loadDocList(page);
    reload.stop();
    expect(reload.ids).toContain(fixture.docId);
  });

  test('the list is shown without titles when the title request fails', async ({ reviewer }) => {
    const page = reviewer.page;
    const fixture = getFixtureDoc('threads');
    const docId = await ensureTracked(reviewer, fixture.docId);
    await recordHideTime(page);
    await page.route(`${TEST_BASE_URL}/api/docs/metadata`, (route) => route.abort());

    await loadDocList(page);
    // With no cache and no answer there is no title to show, but the list is there.
    await expectPageShown(page);
    await expect(docLink(page, docId)).toBeVisible();
    expect(await cacheKeys(page)).not.toContain(titleKey(reviewer, fixture.docId));
    await page.unroute(`${TEST_BASE_URL}/api/docs/metadata`);
  });
});
