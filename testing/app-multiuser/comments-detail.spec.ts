/**
 * The comments page in detail, on the static `threads` fixture doc as the
 * reviewer: the header, the default view, the filters and bulk actions that
 * comments-page.spec.ts leaves out, what a row shows, and the thread panel.
 *
 * Nothing is written to Google. Each test tracks the doc from a clean slate,
 * so stars, read state and Inbox state don't carry over.
 */

import { CommentStatus, DocStatus } from '@prisma/client';
import type { Page } from '@playwright/test';
import { getFixtureDoc, type FixtureThread } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import {
  test, expect, trackFresh, gotoComments, openComments, refreshComments, showAllThreads, threadRow, expandThread, dbThread,
} from './fixtures';
import { MODE, FILTER, Filters, byTitle, expectShown } from './comments-view';

const mine = (t: FixtureThread) => t.author === 'reviewer';
const involved = (t: FixtureThread) => mine(t) || t.repliedBy.includes('reviewer');
const open = (t: FixtureThread) => t.status === 'open';

/**
 * Mark every thread shown as read. A first sync leaves the threads that don't
 * involve the user unread, so tests of read state start from here.
 */
async function markAllRead(page: Page, docId: string): Promise<void> {
  await page.getByTitle('Mark all visible comments as read').click();
  await expect.poll(async () => (await getTestDb().comment.findMany({ where: { docId } }))
    .filter((r) => r.readMessageCount < r.replyCount + 1).length).toBe(0);
}

test.describe('Comments page in detail', () => {
  test('the header shows the doc, and stars, archives and opens it', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const page = reviewer.page;
    const docId = await trackFresh(reviewer, fixture.docId);
    await gotoComments(page, docId);
    const doc = () => getTestDb().doc.findUnique({ where: { docId } });

    const titleLink = page.getByTitle('Open document', { exact: true });
    await expect(titleLink).toHaveText(fixture.title);
    await expect(titleLink).toHaveAttribute('href', new RegExp(fixture.docId));
    await expect(page.getByTitle('Open the document', { exact: true })).toHaveAttribute('href', new RegExp(fixture.docId));
    // Each of the three has a value after its label, not the dash shown for a missing one.
    for (const label of ['Owner:', 'Created:', 'Modified:']) {
      await expect(page.getByText(label, { exact: true }).locator('..')).toHaveText(new RegExp(`^${label}\\s*[^\\s\u2014]`));
    }

    // The doc's own star is the one on the "Labels:" line.
    const labels = page.getByText('Labels:', { exact: true }).locator('..');
    await labels.getByTitle('Not starred', { exact: true }).click();
    await expect(labels.getByTitle('Starred', { exact: true })).toHaveCount(1);
    await expect.poll(async () => (await doc())?.isStarred).toBe(true);
    await labels.getByTitle('Starred', { exact: true }).click();
    await expect.poll(async () => (await doc())?.isStarred).toBe(false);

    await page.getByTitle('Archive this document').click();
    await expect.poll(async () => (await doc())?.status).toBe(DocStatus.ARCHIVED);
    await page.getByTitle('Move this document to inbox').click();
    await expect.poll(async () => (await doc())?.status).toBe(DocStatus.INBOX);
    await expect(page.getByTitle('Archive this document')).toHaveCount(1);

    // Refresh syncs the doc's threads from Google. Its button spins and is off while the sync runs.
    // The request is held back here until both have been seen.
    const refresh = page.getByTitle('Refresh comments');
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`${TEST_BASE_URL}/api/docs/${docId}/refresh`, async (route) => {
      await held;
      await route.continue();
    });
    await refresh.click();
    await expect(refresh.locator('svg.animate-spin')).toBeVisible();
    await expect(refresh).toBeDisabled();
    release();
    await expect(refresh.locator('svg.animate-spin')).toBeHidden({ timeout: 60_000 });
    await expect(refresh).toBeEnabled();
    await expect(page.getByText('Comments synced')).toBeVisible();
    await page.unroute(`${TEST_BASE_URL}/api/docs/${docId}/refresh`);
    await showAllThreads(page);
    await expect(page.locator('tbody')).toHaveCount(Object.keys(fixture.threads).length);
  });

  test('the Inbox view is the default, and a muted thread leaves it but stays in the other views', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const { threads } = fixture;
    const page = reviewer.page;
    await gotoComments(page, await trackFresh(reviewer, fixture.docId));
    await refreshComments(page);

    // No show mode was clicked: the page starts on the Inbox.
    const inbox = (t: FixtureThread) => open(t) && involved(t);
    await expectShown(page, threads, inbox);

    // Mute one Inbox thread. It leaves the Inbox. The other two views list
    // threads whatever their Inbox state, so they still show it.
    const muted = threads.commentReviewerOpen;
    await threadRow(page, muted.text).getByTitle('Permanently hide this comment').click();
    await expect.poll(async () => (await dbThread(reviewer, fixture.docId, muted.discoId))?.status).toBe(CommentStatus.MUTED);
    await expectShown(page, threads, (t) => inbox(t) && t !== muted);
    await byTitle(page, MODE.open).click();
    await expectShown(page, threads, open);
    await byTitle(page, MODE.all).click();
    await expectShown(page, threads, () => true);
    await threadRow(page, muted.text).getByTitle('Permanently hidden — click to unhide').click();
    await expect.poll(async () => (await dbThread(reviewer, fixture.docId, muted.discoId))?.status).toBe(CommentStatus.INBOX);
    await byTitle(page, MODE.inbox).click();
    await expectShown(page, threads, inbox);
  });

  test('filters exclude replied and resolved threads, and select unread and starred ones', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const { threads } = fixture;
    const page = reviewer.page;
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId);
    const filters = new Filters(page);
    const all = () => true;
    await expectShown(page, threads, all);

    await filters.set(FILTER.replied, 'exclude');
    await expectShown(page, threads, (t) => !t.repliedBy.includes('reviewer'));
    await filters.set(FILTER.replied, 'off');
    await filters.set(FILTER.resolved, 'exclude');
    await expectShown(page, threads, open);
    await filters.set(FILTER.resolved, 'off');

    // With everything read, mark one thread unread and star another.
    await markAllRead(page, docId);
    const unread = threads.commentOwnerOpen;
    const starred = threads.suggestionOwnerInsert;
    await filters.set(FILTER.unread, 'include');
    await expectShown(page, threads, () => false);
    await filters.set(FILTER.unread, 'off');
    await threadRow(page, unread.text).getByTitle('Mark as unread', { exact: true }).click();
    await threadRow(page, starred.text).getByTitle('Not starred', { exact: true }).click();
    await expect.poll(async () => (await dbThread(reviewer, fixture.docId, starred.discoId))?.isStarred).toBe(true);

    await filters.set(FILTER.unread, 'include');
    await expectShown(page, threads, (t) => t === unread);
    await filters.set(FILTER.unread, 'exclude');
    await expectShown(page, threads, (t) => t !== unread);
    await filters.set(FILTER.unread, 'off');
    await filters.set(FILTER.starred, 'include');
    await expectShown(page, threads, (t) => t === starred);
    await filters.set(FILTER.starred, 'exclude');
    await expectShown(page, threads, (t) => t !== starred);
    await filters.set(FILTER.starred, 'off');

    // Search takes a regex, and the matched text is highlighted in the row.
    const search = page.getByTitle('Filter by regex or substring');
    await search.fill('owner (question|comment)');
    await expectShown(page, threads, (t) => /owner (question|comment)/i.test(t.text));
    await expect(threadRow(page, threads.commentOwnerReplied.text).locator('mark').first()).toHaveText(/^owner question$/i);
    await page.getByTitle('Clear search').click();
    await expectShown(page, threads, all);
  });

  test('a row shows its badges, dates and message counts', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const { threads } = fixture;
    const page = reviewer.page;
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId);
    await markAllRead(page, docId);

    for (const [name, thread] of Object.entries(threads)) {
      const row = threadRow(page, thread.text);
      const cells = row.locator('tr').first().locator('td');
      // Created date, then the modified date or a dash when nothing came after.
      await expect(cells.nth(0), name).toHaveText(/\S/);
      await expect(cells.nth(1), name).toHaveText(/\S/);
      // "unread / total": everything is read, so only the total shows, and only for a thread with replies.
      await expect(cells.nth(2), name).toHaveText(thread.replies > 0 ? new RegExp(`^\\s*/\\s*${thread.replies + 1}\\s*$`) : /^\s*$/);
      await expect(row.getByTitle('You started this thread'), name).toHaveCount(mine(thread) ? 1 : 0);
      await expect(row.getByTitle('You replied in this thread'), name).toHaveCount(thread.repliedBy.includes('reviewer') ? 1 : 0);
      const resolvedBadge = `This ${thread.kind} has been resolved`;
      await expect(row.getByTitle(resolvedBadge), name).toHaveCount(open(thread) ? 0 : 1);
      // The collapsed row previews the thread's text.
      await expect(row.locator('p.truncate'), name).toContainText(thread.text);
    }

    // Marking a thread unread fills in the unread count.
    const replied = threads.commentOwnerReplied;
    const row = threadRow(page, replied.text);
    await row.getByTitle('Mark as unread', { exact: true }).click();
    await expect(row.locator('tr').first().locator('td').nth(2)).toHaveText(new RegExp(`^\\s*\\d+\\s*/\\s*${replied.replies + 1}\\s*$`));
    await expect(row.getByTitle('Mark as read', { exact: true })).toHaveCount(1);
  });

  test('the thread panel shows the quoted text, the replies and the controls that fit the thread', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const { threads } = fixture;
    const page = reviewer.page;
    await openComments(reviewer, await trackFresh(reviewer, fixture.docId));
    const menu = /^Edit or delete this/;

    // An open comment by the other user: quoted doc text, comment controls, nothing of mine to edit.
    const theirs = threadRow(page, threads.commentOwnerOpen.text);
    await expandThread(theirs);
    const quote = theirs.locator('div.border-l-2.bg-zinc-100');
    await expect(quote).toHaveText(/\S/);
    await expect(quote).not.toContainText(threads.commentOwnerOpen.text);
    await expect(theirs.getByTitle('Reply to this comment')).toHaveCount(1);
    await expect(theirs.getByTitle('Mark this comment as resolved')).toHaveCount(1);
    await expect(theirs.getByTitle('Reply and archive this comment')).toHaveCount(1);
    await expect(theirs.getByTitle(menu)).toHaveCount(0);
    await expect(theirs.getByTitle('Open the document at this comment').first()).toHaveAttribute('href', new RegExp(threads.commentOwnerOpen.discoId));
    // Refresh in the panel reads this one thread again.
    const refreshed = page.waitForResponse((r) => r.request().method() === 'POST' && /\/threads/.test(new URL(r.url()).pathname));
    await theirs.getByTitle('Refresh this thread').click();
    expect((await refreshed).ok()).toBe(true);

    // My own open comment has the edit and delete menu.
    const own = threadRow(page, threads.commentReviewerOpen.text);
    await expandThread(own);
    await expect(own.getByTitle(menu)).toHaveCount(1 + (threads.commentReviewerOpen.repliedBy.includes('reviewer') ? 1 : 0));

    // A thread with a reply lists it under the comment.
    const replied = threadRow(page, threads.commentOwnerReplied.text);
    await expandThread(replied);
    await expect(replied.locator('.ml-8')).toHaveCount(threads.commentOwnerReplied.replies);
    await expect(replied.getByTitle(menu)).toHaveCount(threads.commentOwnerReplied.repliedBy.includes('reviewer') ? 1 : 0);

    // A resolved comment has the Resolved bar across the panel, and Reopen in place of Resolve.
    const resolved = threadRow(page, threads.commentResolved.text);
    await expandThread(resolved);
    await expect(resolved.locator('div[title="This comment has been resolved"]')).toBeVisible();
    await expect(resolved.getByTitle('Reopen this resolved comment')).toHaveCount(1);
    await expect(resolved.getByTitle('Mark this comment as resolved')).toHaveCount(0);

    // An open suggestion: Reply, Accept, Reject and Reply & Archive, and no Resolve.
    const openSuggestion = threadRow(page, threads.suggestionOwnerInsert.text);
    await expandThread(openSuggestion);
    await expect(openSuggestion.getByTitle('Reply to this suggestion')).toHaveCount(1);
    await expect(openSuggestion.getByText('Accept', { exact: true })).toHaveCount(1);
    await expect(openSuggestion.getByText('Reject', { exact: true })).toHaveCount(1);
    await expect(openSuggestion.getByTitle('Reply and archive this suggestion')).toHaveCount(1);
    await expect(openSuggestion.getByTitle('Mark this comment as resolved')).toHaveCount(0);

    // My own suggestion has no menu on its first entry: a suggestion's text can't be edited.
    const ownSuggestion = threadRow(page, threads.suggestionReviewerDelete.text);
    await expandThread(ownSuggestion);
    await expect(ownSuggestion.getByText('Reject', { exact: true })).toHaveCount(1); // the thread loaded
    await expect(ownSuggestion.getByTitle(menu)).toHaveCount(0);

    // A closed suggestion keeps Reply and Reply & Archive only.
    const closed = threadRow(page, threads.suggestionAccepted.text);
    await expandThread(closed);
    await expect(closed.locator('div[title="This suggestion has been resolved"]')).toBeVisible();
    await expect(closed.getByTitle('Suggestion accepted', { exact: true })).toHaveCount(1);
    await expect(closed.getByTitle('Reply to this suggestion')).toHaveCount(1);
    await expect(closed.getByTitle('Reply and archive this suggestion')).toHaveCount(1);
    await expect(closed.getByText('Accept', { exact: true })).toHaveCount(0);
    await expect(closed.getByText('Reject', { exact: true })).toHaveCount(0);
  });

  test('bulk actions: expand unread, mark unread, archive resolved and return to the Inbox', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const { threads } = fixture;
    const page = reviewer.page;
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId);
    const rows = () => getTestDb().comment.findMany({ where: { docId } });
    const total = Object.keys(threads).length;
    const moreActions = async (title: string) => {
      await page.getByTitle('More actions').click();
      await page.getByTitle(title).click();
    };

    // With everything read there is nothing to expand.
    await markAllRead(page, docId);
    const expandUnread = page.getByTitle('Expand all unread comment threads');
    await expect(expandUnread).toBeDisabled();

    // With two threads unread, Expand unread opens those two only.
    for (const thread of [threads.commentOwnerOpen, threads.commentResolved]) {
      await threadRow(page, thread.text).getByTitle('Mark as unread', { exact: true }).click();
    }
    await expect(expandUnread).toBeEnabled();
    await expandUnread.click();
    const previews = page.locator('tbody p.truncate'); // a collapsed thread has a one-line preview
    await expect(previews).toHaveCount(total - 2);
    await expect(threadRow(page, threads.commentOwnerOpen.text).locator('p.truncate')).toHaveCount(0);
    await page.getByTitle('Collapse all comment threads').click();
    await expect(previews).toHaveCount(total);

    await page.getByTitle('Mark all visible comments as read').click();
    await expect.poll(async () => (await rows()).filter((r) => r.readMessageCount < r.replyCount + 1).length).toBe(0);
    await moreActions('Mark all visible read comments as unread');
    await expect.poll(async () => (await rows()).filter((r) => r.readMessageCount < r.replyCount + 1).length).toBe(total);

    // Start with every thread in the Inbox: a first sync archives the ones that
    // don't involve the user.
    const archived = async () => (await rows()).filter((r) => r.status === CommentStatus.ARCHIVED).map((r) => r.googleCommentId).sort();
    await moreActions('Move all visible archived comments back to inbox');
    await expect.poll(archived).toEqual([]);

    // Archive resolved takes the closed threads out of the Inbox and leaves the open ones in it.
    const closedIds = Object.values(threads).filter((t) => !open(t)).map((t) => t.discoId).sort();
    await moreActions('Archive all visible comments that are Resolved');
    await expect.poll(archived).toEqual(closedIds);

    // Move archived back returns them.
    await moreActions('Move all visible archived comments back to inbox');
    await expect.poll(archived).toEqual([]);
  });

  test('a change to one thread suspends the sort, until a header is clicked', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const page = reviewer.page;
    await openComments(reviewer, await trackFresh(reviewer, fixture.docId));
    const created = page.getByTitle('Thread creation time');

    await created.click();
    await expect(created).toContainText(/[↑↓]/);

    // After a change to one thread the rows stay where they are, and the
    // header shows no sort. (Whether rows would have moved can't be seen here:
    // archiving a thread doesn't change what the table sorts on.)
    const row = threadRow(page, fixture.threads.commentReviewerOpen.text); // in the Inbox after a first sync
    await row.getByTitle('Hide this comment', { exact: true }).click();
    await expect(row.getByTitle('Unhide this comment', { exact: true })).toHaveCount(1);
    await expect(created).toContainText('↕');

    // A click on the header sorts again.
    await created.click();
    await expect(created).toContainText(/[↑↓]/);
  });
});
