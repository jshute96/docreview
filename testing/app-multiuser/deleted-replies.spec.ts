/**
 * Read state and Inbox state when replies are deleted in the doc. Drive keeps a
 * placeholder for a deleted reply, and docreview counts read state against
 * those fixed positions. Write tests on the scratch doc: the owner's comment,
 * with replies the reviewer posts and deletes through the Docs API.
 */

import { CommentStatus } from '@prisma/client';
import {
  test, expect, ensureTracked, openComments, refreshComments, refreshCommentsUntil, threadRow, expandThread, dbThread, uniqueWord,
} from './fixtures';
import { scratchDocId, addComment, addReply, deleteReply, tidyScratchDoc } from './scratch';

test.describe('Deleted replies', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('deleting replies keeps the read state of the messages that remain', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('gone');
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const row = async () => {
      const r = await dbThread(owner, googleDocId, commentId);
      if (!r) return 'no row for the comment';
      return { live: r.replyCount, slots: r.replySlotCount, read: r.readMessageCount, status: r.status };
    };
    /** Refresh until the owner's row has this many reply positions, deleted ones included. */
    const syncTo = (slots: number) => refreshCommentsUntil(owner.page, async () => (
      (await dbThread(owner, googleDocId, commentId))?.replySlotCount === slots
    ));

    const commentId = await addComment(owner, `Owner comment ${word}`);
    const first = await addReply(reviewer, commentId, `First reply ${word}`);
    await addReply(reviewer, commentId, `Second reply ${word}`);

    // Two replies from someone else arrive unread. Mark the thread read.
    await openComments(owner, ownerDocId);
    await syncTo(2);
    expect(await row()).toMatchObject({ live: 2, read: 1, status: CommentStatus.INBOX });
    const uiRow = threadRow(owner.page, word);
    await uiRow.getByTitle('Mark as read', { exact: true }).click();
    await expect.poll(row).toMatchObject({ live: 2, read: 3 });

    // A reply that was already read is deleted: it goes, and what remains stays read.
    await deleteReply(reviewer, commentId, first);
    await refreshCommentsUntil(owner.page, async () => (await dbThread(owner, googleDocId, commentId))?.replyCount === 1);
    expect(await row()).toMatchObject({ live: 1, slots: 2, read: 2 });
    await expandThread(uiRow);
    await expect(uiRow.getByText(`Second reply ${word}`).first()).toBeVisible();
    await expect(uiRow.getByText(`First reply ${word}`)).toHaveCount(0);
    // It stays gone on another refresh.
    await refreshComments(owner.page);
    expect(await row()).toMatchObject({ live: 1, slots: 2, read: 2 });
    await expect(uiRow.getByText(`First reply ${word}`)).toHaveCount(0);

    // A new reply after the deletion is still noticed: one message unread.
    const third = await addReply(reviewer, commentId, `Third reply ${word}`);
    await syncTo(3);
    expect(await row()).toMatchObject({ live: 2, slots: 3, read: 2 });

    // Deleting that only unread reply leaves the thread fully read.
    await deleteReply(reviewer, commentId, third);
    await refreshCommentsUntil(owner.page, async () => (await dbThread(owner, googleDocId, commentId))?.replyCount === 1);
    expect(await row()).toMatchObject({ live: 1, slots: 3, read: 2 });
  });

  test('a reply posted and deleted between two syncs leaves an archived thread archived, and a live one after it brings it back', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('blip');
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const row = () => dbThread(owner, googleDocId, commentId);
    const syncTo = (slots: number) => refreshCommentsUntil(owner.page, async () => (await row())?.replySlotCount === slots);

    const commentId = await addComment(owner, `Owner comment ${word}`);
    await openComments(owner, ownerDocId);
    await threadRow(owner.page, word).getByTitle('Hide this comment', { exact: true }).click();
    await expect.poll(async () => (await row())?.status).toBe(CommentStatus.ARCHIVED);

    // The reply is gone before docreview ever sees it. Its position still
    // arrives, which is how the test knows the sync covered it.
    const blip = await addReply(reviewer, commentId, `Short-lived reply ${word}`);
    await deleteReply(reviewer, commentId, blip);
    await syncTo(1);
    expect(await row()).toMatchObject({ replyCount: 0, replySlotCount: 1, status: CommentStatus.ARCHIVED });

    // Another one posted and deleted, then a reply that stays: the live reply is noticed.
    const second = await addReply(reviewer, commentId, `Another short-lived reply ${word}`);
    await deleteReply(reviewer, commentId, second);
    await addReply(reviewer, commentId, `Lasting reply ${word}`);
    await syncTo(3);
    const after = await row();
    expect(after).toMatchObject({ replyCount: 1, replySlotCount: 3, status: CommentStatus.INBOX });
    expect(after!.readMessageCount).toBe(1);
  });
});
