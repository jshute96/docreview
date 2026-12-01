/**
 * The comments page's show modes, filters and bulk actions, checked against the
 * static `threads` fixture doc as the reviewer.
 *
 * Nothing is written to Google. Each test tracks the doc from a clean slate, so
 * the bulk actions (which change read and archive state in docreview only)
 * don't carry over.
 */

import { CommentStatus } from '@prisma/client';
import { getFixtureDoc, type FixtureThread } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { test, expect, trackFresh, openComments } from './fixtures';
import { MODE, FILTER, Filters, byTitle, shown, expectShown } from './comments-view';

test.describe('Comments page on the threads fixture doc', () => {
  test('show modes and filters select the expected threads', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const { threads } = fixture;
    const page = reviewer.page;
    await openComments(reviewer, await trackFresh(reviewer, fixture.docId));
    const mine = (t: FixtureThread) => t.author === 'reviewer';
    const involved = (t: FixtureThread) => mine(t) || t.repliedBy.includes('reviewer');

    const filters = new Filters(page);
    const all = () => true;
    const open = (t: FixtureThread) => t.status === 'open';
    const suggestion = (t: FixtureThread) => t.kind === 'suggestion';

    // Show modes. On a doc the user only reviews, the Inbox starts with the open
    // threads they are part of.
    await byTitle(page, MODE.all).click();
    await expectShown(page, threads, all);
    await byTitle(page, MODE.open).click();
    await expectShown(page, threads, open);
    await byTitle(page, MODE.inbox).click();
    await expectShown(page, threads, (t) => open(t) && involved(t));

    // Filters, against all threads.
    await byTitle(page, MODE.all).click();
    await filters.set(FILTER.mine, 'include');
    await expectShown(page, threads, mine);
    await filters.set(FILTER.mine, 'exclude');
    await expectShown(page, threads, (t) => !mine(t));
    await filters.set(FILTER.mine, 'off');
    await expectShown(page, threads, all);

    await filters.set(FILTER.replied, 'include');
    await expectShown(page, threads, (t) => t.repliedBy.includes('reviewer'));
    await filters.set(FILTER.replied, 'off');

    await filters.set(FILTER.resolved, 'include');
    await expectShown(page, threads, (t) => !open(t));
    await filters.set(FILTER.resolved, 'off');

    await filters.set(FILTER.suggestions, 'exclude');
    await expectShown(page, threads, (t) => !suggestion(t));

    // Two filters combine, and both combine with the show mode: a thread must pass all of them.
    await filters.set(FILTER.suggestions, 'include');
    await expectShown(page, threads, suggestion);
    await filters.set(FILTER.mine, 'include');
    await expectShown(page, threads, (t) => suggestion(t) && mine(t));
    await byTitle(page, MODE.open).click();
    await expectShown(page, threads, (t) => suggestion(t) && mine(t) && open(t));
    await byTitle(page, MODE.all).click();
    await filters.set(FILTER.mine, 'off');
    await filters.set(FILTER.suggestions, 'off');
    await expectShown(page, threads, all);

    // Search matches comment text and suggestion text, whatever the letter case.
    const search = page.getByTitle('Filter by regex or substring');
    await search.fill('OWNER QUESTION');
    await expectShown(page, threads, (t) => t === threads.commentOwnerReplied);
    await search.fill('few extra');
    await expectShown(page, threads, (t) => t === threads.suggestionOwnerInsert);
  });

  test('bulk actions mark every thread read and archive the Inbox', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const page = reviewer.page;
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId);
    const rows = () => getTestDb().comment.findMany({ where: { docId } });
    const total = Object.keys(fixture.threads).length;

    // Expand all and collapse all, with every thread shown. A collapsed thread
    // has a one-line preview under its row, and an expanded one doesn't. (The
    // reply box can't tell them apart: a collapsed panel is clipped, not hidden.)
    const previews = page.locator('tbody p.truncate');
    await expect(previews).toHaveCount(total);
    await page.getByTitle('Expand all comment threads').click();
    await expect(previews).toHaveCount(0);
    await expect(page.locator('textarea[placeholder="Reply..."]')).toHaveCount(total);
    await page.getByTitle('Collapse all comment threads').click();
    await expect(previews).toHaveCount(total);

    // Mark all read acts on the threads shown, which in this mode is all of
    // them: every row's read count reaches its message count.
    await page.getByTitle('Mark all visible comments as read').click();
    await expect.poll(async () => (await rows()).filter((r) => r.readMessageCount < r.replyCount + 1).length).toBe(0);
    await expect(page.getByTitle('Expand all unread comment threads')).toBeDisabled();

    // Archive the Inbox: nothing is left in it.
    await byTitle(page, MODE.inbox).click();
    await page.getByTitle('Archive all visible inbox comments').click();
    await expect.poll(async () => (await rows()).filter((r) => r.status === CommentStatus.INBOX).length).toBe(0);
    await expect.poll(() => shown(page, fixture.threads)).toEqual([]);
  });
});
