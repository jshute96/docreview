/**
 * The doc list page for a doc with real threads: the `threads` fixture doc, as
 * the reviewer. Nothing is written to Google.
 */

import { CommentStatus, DocStatus } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, trackFresh, openComments, threadRow } from './fixtures';

const UNREAD = 'Unread comments in your Inbox';
const INBOX = 'Comments in your Inbox';
const OPEN = 'All unresolved comments in Google Drive';

test.describe('Doc list with the threads fixture doc', () => {
  test('the row shows the title and thread counts, and Archive moves it out of the Inbox and back', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const threads = Object.values(fixture.threads);
    const page = reviewer.page;
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId); // syncs the threads
    const status = async () => (await getTestDb().doc.findUnique({ where: { docId }, select: { status: true } }))?.status;
    // Unread threads in the Inbox, counted the way the doc list counts them.
    const unreadInDb = async () => (await getTestDb().comment.findMany({ where: { docId } }))
      .filter((r) => r.status === CommentStatus.INBOX && r.readMessageCount < r.replyCount + 1).length;

    // A first sync leaves the reviewer's Inbox threads read. Mark one unread, so
    // the unread count has something to show.
    expect(await unreadInDb()).toBe(0);
    await threadRow(page, fixture.threads.commentReviewerOpen.text).getByTitle('Mark as unread', { exact: true }).click();
    await expect.poll(unreadInDb).toBe(1);

    await page.goto(`${TEST_BASE_URL}/docs`);
    const link = page.locator(`a[href="/comments/${docId}"]`);
    const row = page.locator('tr', { has: link });
    await expect(link).toHaveText(fixture.title);
    // The reviewer doesn't own the doc.
    await expect(row.getByTitle('You are an author of this document')).toHaveCount(0);

    // Open: every unresolved thread. Inbox: the open ones the reviewer is part of.
    const open = threads.filter((t) => t.status === 'open');
    const inbox = open.filter((t) => t.author === 'reviewer' || t.repliedBy.includes('reviewer'));
    await expect(row.getByTitle(OPEN, { exact: true })).toHaveText(String(open.length));
    await expect(row.getByTitle(INBOX, { exact: true })).toHaveText(String(inbox.length));
    await expect(row.getByTitle(UNREAD, { exact: true })).toHaveText('1');

    // Archive hides the doc from the Inbox view.
    await row.getByTitle('Archive this document').click();
    await expect.poll(status).toBe(DocStatus.ARCHIVED);
    await expect(row).toHaveCount(0);

    // With the Inbox filter off it is listed again, and can be moved back.
    await page.getByTitle('Inbox (unarchived) docs').click();
    await expect(row).toHaveCount(1);
    await row.getByTitle('Move to inbox').click();
    await expect.poll(status).toBe(DocStatus.INBOX);
  });
});
