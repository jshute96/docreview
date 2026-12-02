/**
 * Write round trips for comments, between two users, on the scratch doc.
 *
 * One user adds a comment through the Docs API. The tests then drive the
 * docreview UI as one or both users and check the result in Google and in
 * docreview's database.
 */

import { CommentStatus } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { getDoc, batchUpdate, replyReq, viewedByMeTime } from '../shared/google-docs-api';
import { addComment, tidyScratchDoc } from '../shared/scratch';
import {
  test, expect, ensureTracked, openComments, refreshComments, showAllThreads,
  threadRow, expandThread, dbThread, uniqueWord, type TestUser,
} from './fixtures';

async function commentThread(user: TestUser, googleDocId: string, commentId: string) {
  return (await getDoc(user.google, googleDocId)).comments?.find((c) => c.commentId === commentId);
}

test.describe('Comment round trips', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('reviewer replies to the owner comment from docreview, then the owner resolves it', async ({ owner, reviewer }) => {
    const { docId: googleDocId } = getFixtureDoc('scratch');
    const word = uniqueWord('note');
    const commentText = `Owner comment ${word}`;
    const replyText = `Reviewer reply ${word}`;
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);

    const commentId = await addComment(owner, commentText);

    // A comment that doesn't involve the reviewer is tracked but kept out of their Inbox.
    await openComments(reviewer, reviewerDocId);
    const reviewerRow = threadRow(reviewer.page, word);
    await expect(reviewerRow).toHaveCount(1);
    expect(await dbThread(reviewer, googleDocId, commentId)).toMatchObject({
      resolved: false, isThreadAuthor: false, isReplyAuthor: false, status: CommentStatus.ARCHIVED,
    });

    // The reviewer replies from docreview.
    await expandThread(reviewerRow);
    await reviewerRow.locator('textarea[placeholder="Reply..."]').fill(replyText);
    await reviewerRow.getByTitle('Reply to this comment').click();
    await expect(reviewerRow.locator('.ml-8', { hasText: replyText })).toBeVisible({ timeout: 30_000 });
    expect((await commentThread(reviewer, googleDocId, commentId))?.replies?.map((p) => p.content)).toEqual([replyText]);

    // The owner sees the reply as unread on their own comment.
    await openComments(owner, ownerDocId);
    const ownerRow = threadRow(owner.page, word);
    await expect(ownerRow.getByTitle('You started this thread')).toHaveCount(1);
    const ownerBefore = await dbThread(owner, googleDocId, commentId);
    expect(ownerBefore).toMatchObject({ resolved: false, isThreadAuthor: true, replyCount: 1, status: CommentStatus.INBOX });
    expect(ownerBefore!.readMessageCount).toBe(1);

    // The owner resolves it from docreview.
    await expandThread(ownerRow);
    await ownerRow.getByTitle('Mark this comment as resolved').click();
    await expect.poll(async () => (await dbThread(owner, googleDocId, commentId))?.resolved, { timeout: 30_000 }).toBe(true);
    expect((await commentThread(owner, googleDocId, commentId))?.status).toBe('RESOLVED');

    // The reviewer sees it resolved after a refresh.
    await refreshComments(reviewer.page);
    await showAllThreads(reviewer.page);
    expect(await dbThread(reviewer, googleDocId, commentId)).toMatchObject({ resolved: true, isReplyAuthor: true });
    await expect(threadRow(reviewer.page, word).getByTitle('This comment has been resolved').first()).toBeVisible();
  });

  test('a reply from the owner returns the reviewer\'s archived comment to the Inbox', async ({ owner, reviewer }) => {
    const { docId: googleDocId } = getFixtureDoc('scratch');
    const word = uniqueWord('back');
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);

    const commentId = await addComment(reviewer, `Reviewer comment ${word}`);

    // My own comment starts in the Inbox. Archive it from the row.
    await openComments(reviewer, reviewerDocId);
    const row = threadRow(reviewer.page, word);
    expect(await dbThread(reviewer, googleDocId, commentId)).toMatchObject({
      isThreadAuthor: true, status: CommentStatus.INBOX,
    });
    await row.getByTitle('Hide this comment', { exact: true }).click();
    await expect.poll(async () => (await dbThread(reviewer, googleDocId, commentId))?.status).toBe(CommentStatus.ARCHIVED);

    await batchUpdate(owner.google, googleDocId, [replyReq({ commentId }, `Owner reply ${word}`)]);

    // The next refresh brings it back, with the reply unread.
    await refreshComments(reviewer.page);
    const after = await dbThread(reviewer, googleDocId, commentId);
    expect(after).toMatchObject({ status: CommentStatus.INBOX, replyCount: 1 });
    expect(after!.readMessageCount).toBeLessThan(2);
  });

  // Known failure, found while writing these tests: fails often. Docreview
  // notes the time the doc was last viewed before a reply and sets it back
  // afterwards, so that the write doesn't mark the doc as viewed in Drive. Its
  // log for one day ("[ViewedPin] ...") shows, for about 65 of 146 writes: the
  // time unchanged right after the write, and then, when read back after the
  // restore, moved to about the time of the write. So Drive seems to apply the
  // view a moment after docreview has already read and restored the time.
  // Remove `fixme` when the time is the same after a reply as before it.
  test.fixme('a reply from docreview leaves the time the doc was last viewed in Drive unchanged', async ({ owner, reviewer }) => {
    const { docId: googleDocId } = getFixtureDoc('scratch');
    const word = uniqueWord('seen');
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);
    const commentId = await addComment(owner, `Owner comment ${word}`);
    await openComments(reviewer, reviewerDocId);
    const row = threadRow(reviewer.page, word);
    await expandThread(row);

    const viewedBefore = await viewedByMeTime(reviewer.google, googleDocId);
    await row.locator('textarea[placeholder="Reply..."]').fill(`Reviewer reply ${word}`);
    await row.getByTitle('Reply to this comment').click();
    await expect.poll(async () => (await dbThread(reviewer, googleDocId, commentId))?.replyCount, { timeout: 30_000 }).toBe(1);
    // The test reads the view time here, before any Docs API read as the reviewer, because such a read may count as a view.
    expect(await viewedByMeTime(reviewer.google, googleDocId)).toBe(viewedBefore);
  });
});
