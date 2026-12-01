/**
 * The refresh actions in the doc list's menu, as the owner: Refresh selected,
 * Refresh from Drive and Full refresh. This spec doesn't run the Gmail refresh.
 *
 * A comment added to the scratch doc through the Docs API shows whether a
 * refresh synced that doc. A real Full refresh makes docreview call Google for
 * each doc the account tracks (43 docs and over 100 calls in 7 seconds when
 * measured), so that test answers the request itself and checks what the page
 * sends and shows.
 */

import type { Page, Request } from '@playwright/test';
import { scratchDocId, addComment, tidyScratchDoc } from './scratch';
import { getDriveComment } from '../shared/google-docs-api';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, ensureTracked, dbThread, uniqueWord, type TestUser } from './fixtures';
import { gotoDocList, docRow } from './doc-list-state';

const OPEN = 'All unresolved comments in Google Drive';
const REFRESH_ITEMS = ['Refresh from Drive', 'Refresh from Gmail', 'Refresh selected', 'Full refresh'];

const isRefresh = (r: Request) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/docs/refresh';

/** Choose an item of the doc list's menu, and return the refresh request it sends. */
async function chooseRefresh(page: Page, item: string): Promise<Request> {
  await page.getByTitle('More options').click();
  const [request] = await Promise.all([
    page.waitForRequest(isRefresh),
    page.getByRole('menuitem', { name: item, exact: true }).click(),
  ]);
  return request;
}

async function trackedDocIds(user: TestUser): Promise<string[]> {
  return (await getTestDb().doc.findMany({ where: { userId: user.userId }, select: { docId: true } })).map((d) => d.docId);
}

test.describe('Doc list refresh menu', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('Refresh selected syncs the docs the list shows, and Refresh from Drive scans for changes', async ({ owner }) => {
    const page = owner.page;
    const googleDocId = scratchDocId();
    const docId = await ensureTracked(owner, googleDocId);
    const word = uniqueWord('menu');
    const commentId = await addComment(owner, `Owner comment ${word}`);
    expect(await dbThread(owner, googleDocId, commentId)).toBeNull();
    // The refresh reads comments through the Drive API. Wait until that API has
    // the new comment, so one refresh is enough.
    await expect.poll(() => getDriveComment(owner.google, googleDocId, commentId).then((c) => c.id, () => undefined), {
      intervals: [1000, 2000, 3000], timeout: 20_000,
    }).toBe(commentId);

    await gotoDocList(page);
    // Narrow the list to the scratch doc. Refresh selected acts on what is shown.
    await page.getByTitle('Filter by regex or substring').fill('fixture: scratch$');
    await expect(page.locator('tbody a[href^="/comments/"]')).toHaveCount(1);
    await expect(docRow(page, docId)).toHaveCount(1);

    const selected = await chooseRefresh(page, 'Refresh selected');
    expect((selected.postDataJSON() as { docIds: string[] }).docIds).toEqual([docId]);
    await expect(page.getByText(/^Refresh complete/)).toBeVisible({ timeout: 60_000 });
    // The new comment is synced, and the row's open count shows it without a reload.
    expect(await dbThread(owner, googleDocId, commentId)).toMatchObject({ resolved: false });
    const openCount = await getTestDb().comment.count({ where: { docId, resolved: false } });
    await expect(docRow(page, docId).getByTitle(OPEN, { exact: true })).toHaveText(String(openCount));

    // Refresh from Drive adds files the account owns that it doesn't track yet.
    // Remove what it added, so the account's list doesn't grow with each run.
    const before = new Set(await trackedDocIds(owner));
    const drive = await chooseRefresh(page, 'Refresh from Drive');
    expect(drive.postDataJSON()).toEqual({ sources: ['drive'] });
    await expect(page.getByText(/^Drive refresh complete/)).toBeVisible({ timeout: 60_000 });
    for (const added of (await trackedDocIds(owner)).filter((id) => !before.has(id))) {
      expect((await owner.api.delete(`${TEST_BASE_URL}/api/docs/${added}`)).ok()).toBe(true);
    }
  });

  test('Full refresh asks for every doc, and turns the refresh actions off while it runs', async ({ owner }) => {
    const page = owner.page;
    await gotoDocList(page);

    // Answer the request here, after a pause, in the stream format the page reads.
    let finish = () => {};
    const held = new Promise<void>((resolve) => { finish = resolve; });
    await page.route(`${TEST_BASE_URL}/api/docs/refresh`, async (route) => {
      await held;
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: `event: result\ndata: ${JSON.stringify({ totalDocuments: 3, updated: 2, added: 0, deleted: 0 })}\n\n`,
      });
    });

    const full = await chooseRefresh(page, 'Full refresh');
    expect(full.postDataJSON()).toEqual({ mode: 'full' });
    // While the refresh runs, each refresh action is turned off.
    await page.getByTitle('More options').click();
    for (const item of REFRESH_ITEMS) {
      await expect(page.getByRole('menuitem', { name: item, exact: true }), item).toBeDisabled();
    }
    await page.keyboard.press('Escape');

    finish();
    await expect(page.getByText('Full refresh complete — 3 documents (2 updated)')).toBeVisible({ timeout: 30_000 });
    await page.unroute(`${TEST_BASE_URL}/api/docs/refresh`);
    // The actions are available again.
    await page.getByTitle('More options').click();
    await expect(page.getByRole('menuitem', { name: 'Full refresh', exact: true })).toBeEnabled();
    await page.keyboard.press('Escape');
  });
});
