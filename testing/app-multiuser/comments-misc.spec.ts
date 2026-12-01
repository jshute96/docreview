/**
 * More of the comments page: the count chips on its filter and view buttons,
 * row colors by read state, the menu's Untrack and Delete & re-add actions,
 * and a suggestion that was withdrawn while its row was on screen.
 *
 * The first two tests use fixture docs as the reviewer and write nothing to
 * Google. The last one writes to the `scratch` doc.
 */

import { getFixtureDoc, type FixtureThread } from '../shared/fixtures-file';
import { batchUpdate, deleteSuggestionReq, getDoc } from '../shared/google-docs-api';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import { scratchDocId, suggestWord, tidyScratchDoc } from './scratch';
import {
  test, expect, trackFresh, ensureTracked, gotoComments, openComments, refreshCommentsUntil, showAllThreads, showOpenThreads,
  threadRow, expandThread, dbSuggestion, uniqueWord,
} from './fixtures';
import { MODE, FILTER, byTitle } from './comments-view';

test.describe('Comments page counts and colors', () => {
  test('the view and filter buttons show how many threads they cover, and read rows are tinted', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const threads = Object.values(fixture.threads);
    const page = reviewer.page;
    await openComments(reviewer, await trackFresh(reviewer, fixture.docId)); // ends on the All view
    const count = (keep: (t: FixtureThread) => boolean) => String(threads.filter(keep).length);
    const chip = (title: string) => byTitle(page, title).locator('span.rounded-full');
    const mine = (t: FixtureThread) => t.author === 'reviewer';
    const involved = (t: FixtureThread) => mine(t) || t.repliedBy.includes('reviewer');
    const open = (t: FixtureThread) => t.status === 'open';

    // Each view button carries its own total.
    await expect(chip(MODE.all)).toHaveText(count(() => true));
    await expect(chip(MODE.open)).toHaveText(count(open));
    await expect(chip(MODE.inbox)).toHaveText(count((t) => open(t) && involved(t)));
    // A filter button counts the threads of the view that is on.
    await expect(chip(FILTER.mine)).toHaveText(count(mine));
    await expect(chip(FILTER.resolved)).toHaveText(count((t) => !open(t)));
    await expect(chip(FILTER.suggestions)).toHaveText(count((t) => t.kind === 'suggestion'));
    await showOpenThreads(page);
    await expect(chip(FILTER.mine)).toHaveText(count((t) => mine(t) && open(t)));
    await expect(chip(FILTER.resolved)).toHaveText('0');
    await expect(chip(FILTER.suggestions)).toHaveText(count((t) => t.kind === 'suggestion' && open(t)));

    // A read thread's row is tinted green. An unread one is not.
    const read = threadRow(page, fixture.threads.commentReviewerOpen.text).locator('tr').first();
    await page.mouse.move(0, 0); // a row under the mouse has another shade
    await expect(read).toHaveClass(/bg-green-50/);
    await threadRow(page, fixture.threads.commentReviewerOpen.text).getByTitle('Mark as unread', { exact: true }).click();
    await expect(read).not.toHaveClass(/bg-green/);
  });
});

test.describe('Comments page menu', () => {
  test.afterEach(async ({ reviewer }) => { await ensureTracked(reviewer, getFixtureDoc('viewer').docId); });

  test('Delete & re-add gives the doc a new record, and Untrack removes it', async ({ reviewer }) => {
    const fixture = getFixtureDoc('viewer');
    const page = reviewer.page;
    const record = () => getTestDb().doc.findUnique({ where: { userId_googleDocId: { userId: reviewer.userId, googleDocId: fixture.docId } } });
    const docId = await ensureTracked(reviewer, fixture.docId);
    await gotoComments(page, docId);

    // Delete & re-add: the dialog names the action, and confirming lands on the new record's page.
    await page.getByTitle('More options').click();
    await page.getByRole('menuitem', { name: 'Delete & re-add' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Delete & re-add document' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Delete & re-add', exact: true }).click();
    await expect.poll(async () => (await record())?.docId, { timeout: 30_000 }).not.toBe(docId);
    const newDocId = (await record())!.docId;
    await page.waitForURL(`${TEST_BASE_URL}/comments/${newDocId}`, { timeout: 30_000 });
    expect(await getTestDb().doc.findUnique({ where: { docId } })).toBeNull();

    // Untrack: after the confirmation the record is gone and the page goes to the doc list.
    await page.waitForLoadState('networkidle');
    await page.getByTitle('More options').click();
    await page.getByRole('menuitem', { name: 'Untrack this doc' }).click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm.getByRole('heading', { name: 'Untrack this document?' })).toBeVisible();
    await confirm.getByRole('button', { name: 'Continue' }).click();
    await page.waitForURL(`${TEST_BASE_URL}/docs`, { timeout: 30_000 });
    expect(await record()).toBeNull();
  });
});

test.describe('Withdrawn suggestion', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('opening a suggestion that its author withdrew shows that it no longer exists', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('unsay');
    const page = owner.page;
    const suggestionId = await suggestWord(reviewer, word);
    await gotoComments(page, await ensureTracked(owner, googleDocId));
    await refreshCommentsUntil(page, async () => !!(await dbSuggestion(owner, googleDocId, suggestionId)));
    // The All view, where the row stays listed once it is closed.
    await showAllThreads(page);
    const row = threadRow(page, word);
    await expect(row).toHaveCount(1);

    // The reviewer withdraws it. Wait until Google no longer lists it as open.
    await batchUpdate(reviewer.google, googleDocId, [deleteSuggestionReq(suggestionId)]);
    await expect.poll(async () => (
      (await getDoc(owner.google, googleDocId)).suggestions?.some((s) => s.suggestionId === suggestionId && s.status === 'OPEN') ?? false
    ), { intervals: [1000, 2000, 3000], timeout: 20_000 }).toBe(false);
    // The owner's page still lists the row, and now opens it and reads the thread again.
    await expandThread(row);
    await row.getByTitle('Refresh this thread').click();
    await expect(row.getByText('This suggestion no longer exists in the document (it was withdrawn).')).toBeVisible({ timeout: 30_000 });
    await expect(row.getByText(/Click Refresh to load it/)).toHaveCount(0);
  });
});
