/**
 * Read state and Inbox state when replies are deleted in the doc. Drive keeps a
 * placeholder for a deleted reply, and docreview counts read state against
 * those fixed positions. Write tests on the scratch doc: the owner's comment,
 * with replies the reviewer posts and deletes through the Docs API.
 */

import { CommentStatus, DocStatus } from '@prisma/client';
import { deleteDriveComment, editDriveReply } from '../shared/google-docs-api';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import {
  test, expect, ensureTracked, openComments, refreshComments, refreshCommentsUntil, showAllThreads,
  threadRow, expandThread, dbThread, uniqueWord, type TestUser,
} from './fixtures';
import { scratchDocId, addComment, addReply, deleteReply, tidyScratchDoc } from './scratch';

async function docStatus(docId: string): Promise<DocStatus | undefined> {
  return (await getTestDb().doc.findUnique({ where: { docId }, select: { status: true } }))?.status;
}

/** Archive the user's docreview record of a doc. `tidyScratchDoc` returns the scratch doc to the owner's Inbox. */
async function archiveDoc(user: TestUser, docId: string): Promise<void> {
  const res = await user.api.patch(`${TEST_BASE_URL}/api/docs/${docId}`, { data: { status: DocStatus.ARCHIVED } });
  expect(res.ok()).toBe(true);
}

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

  test('deleting a read reply leaves an archived thread and an archived doc archived, and a muted thread muted', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('quiet');
    const page = owner.page;
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const row = () => dbThread(owner, googleDocId, commentId);
    const syncTo = (slots: number) => refreshCommentsUntil(page, async () => (await row())?.replySlotCount === slots);

    const commentId = await addComment(owner, `Owner comment ${word}`);
    const first = await addReply(reviewer, commentId, `Zebra${word} reply`);
    await openComments(owner, ownerDocId);
    await syncTo(1);
    const uiRow = threadRow(page, `Owner comment ${word}`);
    await uiRow.getByTitle('Mark as read', { exact: true }).click();
    await expect.poll(async () => (await row())?.readMessageCount).toBe(2);
    await uiRow.getByTitle('Hide this comment', { exact: true }).click();
    await expect.poll(async () => (await row())?.status).toBe(CommentStatus.ARCHIVED);
    await archiveDoc(owner, ownerDocId);

    // The read reply is deleted. That is not new activity: nothing returns to the Inbox.
    await deleteReply(reviewer, commentId, first);
    await refreshCommentsUntil(page, async () => (await row())?.replyCount === 0);
    expect(await row()).toMatchObject({ replyCount: 0, replySlotCount: 1, status: CommentStatus.ARCHIVED });
    expect(await docStatus(ownerDocId)).toBe(DocStatus.ARCHIVED);

    // The search doesn't find the thread by the deleted reply's text.
    const search = page.getByTitle('Filter by regex or substring');
    await search.fill(`Zebra${word}`);
    await expect(page.locator('tbody')).toHaveCount(0);
    await expect(page.getByText('No comments match the current filters.')).toBeVisible();
    await search.fill('');
    await expect(uiRow).toHaveCount(1);

    // A muted thread stays muted when a reply comes and goes.
    await uiRow.getByTitle('Permanently hide this comment').click();
    await expect.poll(async () => (await row())?.status).toBe(CommentStatus.MUTED);
    const second = await addReply(reviewer, commentId, `Short-lived reply ${word}`);
    await deleteReply(reviewer, commentId, second);
    await syncTo(2);
    expect(await row()).toMatchObject({ replyCount: 0, status: CommentStatus.MUTED });
    expect(await docStatus(ownerDocId)).toBe(DocStatus.ARCHIVED);
  });

  test('an edited reply returns an archived thread and its archived doc to the Inbox, unread', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('edit');
    const page = owner.page;
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const row = () => dbThread(owner, googleDocId, commentId);

    const commentId = await addComment(owner, `Owner comment ${word}`);
    const replyId = await addReply(reviewer, commentId, `First wording ${word}`);
    await openComments(owner, ownerDocId);
    await refreshCommentsUntil(page, async () => (await row())?.replyCount === 1);
    const uiRow = threadRow(page, `Owner comment ${word}`);
    await uiRow.getByTitle('Mark as read', { exact: true }).click();
    await expect.poll(async () => (await row())?.readMessageCount).toBe(2);
    await uiRow.getByTitle('Hide this comment', { exact: true }).click();
    await expect.poll(async () => (await row())?.status).toBe(CommentStatus.ARCHIVED);
    await archiveDoc(owner, ownerDocId);
    const modifiedBefore = (await row())!.driveModifiedAt!.getTime();

    await editDriveReply(reviewer.google, googleDocId, commentId, replyId, `Second wording ${word}`);
    await refreshCommentsUntil(page, async () => ((await row())?.driveModifiedAt?.getTime() ?? 0) > modifiedBefore);

    const after = await row();
    expect(after).toMatchObject({ replyCount: 1, status: CommentStatus.INBOX });
    expect(after!.readMessageCount).toBeLessThan(2);
    expect(await docStatus(ownerDocId)).toBe(DocStatus.INBOX);
    await expandThread(uiRow);
    await expect(uiRow.locator('.ml-8', { hasText: `Second wording ${word}` })).toBeVisible();
  });

  test('a deleted thread loses its row, and later refreshes do not bring it back', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('whole');
    const page = reviewer.page;
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);
    const row = () => dbThread(reviewer, googleDocId, commentId);

    const commentId = await addComment(owner, `Owner comment ${word}`);
    await addReply(reviewer, commentId, `Reviewer reply ${word}`);
    await openComments(reviewer, reviewerDocId);
    await refreshCommentsUntil(page, async () => (await row())?.replyCount === 1);
    await showAllThreads(page);
    const uiRow = threadRow(page, `Owner comment ${word}`);
    await expect(uiRow).toHaveCount(1);

    await deleteDriveComment(owner.google, googleDocId, commentId);
    await refreshCommentsUntil(page, async () => (await row()) === null);
    expect(await row()).toBeNull();
    await expect(uiRow).toHaveCount(0);
    // Google still lists the deleted thread as a placeholder. Another refresh must not add it again.
    await refreshComments(page);
    expect(await row()).toBeNull();
    await expect(uiRow).toHaveCount(0);
  });
});
