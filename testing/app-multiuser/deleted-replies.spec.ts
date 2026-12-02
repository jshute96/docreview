/**
 * Read state and Inbox state when replies are deleted in the doc. Drive keeps a
 * placeholder for a deleted reply, and docreview counts read state against
 * those fixed positions. Write tests on the scratch doc: the owner's comment,
 * with replies the reviewer posts and deletes through the Docs API.
 */

import { CommentStatus, DocStatus } from '@prisma/client';
import { batchUpdate, replyReq, deleteDriveComment, editDriveReply } from '../shared/google-docs-api';
import {
  test, expect, ensureTracked, gotoComments, openCommentsUntil, refreshComments, refreshCommentsUntil, showAllThreads,
  threadRow, expandThread, dbThread, docStatus, setDocStatus, uniqueWord, type TestUser,
} from './fixtures';
import { scratchDocId, addComment, addReply, deleteReply, tidyScratchDoc } from '../shared/scratch';

/** Archive the user's docreview record of a doc. `tidyScratchDoc` returns the scratch doc to the owner's Inbox. */
const archiveDoc = (user: TestUser, docId: string) => setDocStatus(user, docId, DocStatus.ARCHIVED);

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
    await gotoComments(owner.page, ownerDocId);
    await syncTo(2);
    await showAllThreads(owner.page);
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
    await openCommentsUntil(owner, ownerDocId, async () => !!(await row()));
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

  test('a deleted reply is not new activity: an archived thread and its archived doc stay archived, and a muted thread stays muted', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('quiet');
    const page = owner.page;
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const row = () => dbThread(owner, googleDocId, commentId);
    /** Refresh until the owner's row has this many reply positions, of which this many are live. */
    const syncTo = (slots: number, live: number) => refreshCommentsUntil(page, async () => {
      const r = await row();
      return r?.replySlotCount === slots && r.replyCount === live;
    });

    // Two replies from the reviewer. The second one stays, so someone else
    // wrote the thread's last message: the state in which new activity would
    // return the thread and the doc to the Inbox.
    const commentId = await addComment(owner, `Owner comment ${word}`);
    const first = await addReply(reviewer, commentId, `Zebra${word} reply`);
    await addReply(reviewer, commentId, `Lasting reply ${word}`);
    await gotoComments(owner.page, ownerDocId);
    await syncTo(2, 2);
    await showAllThreads(owner.page);
    const uiRow = threadRow(page, `Owner comment ${word}`);
    await uiRow.getByTitle('Mark as read', { exact: true }).click();
    await expect.poll(async () => (await row())?.readMessageCount).toBe(3);
    // The search finds the thread by a reply's text.
    const search = page.getByTitle('Filter by regex or substring');
    await search.fill(`Zebra${word}`);
    await expect(uiRow).toHaveCount(1);
    await search.fill('');
    await uiRow.getByTitle('Hide this comment', { exact: true }).click();
    await expect.poll(async () => (await row())?.status).toBe(CommentStatus.ARCHIVED);
    await archiveDoc(owner, ownerDocId);

    // A read reply is deleted. Nothing returns to the Inbox.
    await deleteReply(reviewer, commentId, first);
    await syncTo(2, 1);
    expect(await row()).toMatchObject({ status: CommentStatus.ARCHIVED, readMessageCount: 2 });
    expect(await docStatus(ownerDocId)).toBe(DocStatus.ARCHIVED);

    // A reply that is posted and deleted before the next sync doesn't either.
    const blip = await addReply(reviewer, commentId, `Short-lived reply ${word}`);
    await deleteReply(reviewer, commentId, blip);
    await syncTo(3, 1);
    expect(await row()).toMatchObject({ status: CommentStatus.ARCHIVED });
    expect(await docStatus(ownerDocId)).toBe(DocStatus.ARCHIVED);

    // The search no longer finds the thread by the deleted reply's text, nor by
    // the stand-in author name that Google gives a deleted reply.
    await search.fill(`Zebra${word}`);
    await expect(uiRow).toHaveCount(0);
    await search.fill('');
    await expect(uiRow).toHaveCount(1);
    await search.fill('Unknown');
    await expect(uiRow).toHaveCount(0);
    await search.fill('');
    await expect(uiRow).toHaveCount(1);

    // A muted thread stays muted when a reply comes and goes.
    await uiRow.getByTitle('Permanently hide this comment').click();
    await expect.poll(async () => (await row())?.status).toBe(CommentStatus.MUTED);
    const another = await addReply(reviewer, commentId, `Another short-lived reply ${word}`);
    await deleteReply(reviewer, commentId, another);
    await syncTo(4, 1);
    expect(await row()).toMatchObject({ status: CommentStatus.MUTED });
  });

  test('an edited reply returns an archived thread and its archived doc to the Inbox, unread', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('edit');
    const page = owner.page;
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const row = () => dbThread(owner, googleDocId, commentId);

    const commentId = await addComment(owner, `Owner comment ${word}`);
    const replyId = await addReply(reviewer, commentId, `First wording ${word}`);
    await gotoComments(owner.page, ownerDocId);
    await refreshCommentsUntil(page, async () => (await row())?.replyCount === 1);
    await showAllThreads(owner.page);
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
    expect(after!.readMessageCount).toBe(1); // the edited reply is unread again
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
    await gotoComments(reviewer.page, reviewerDocId);
    await refreshCommentsUntil(page, async () => (await row())?.replyCount === 1);
    await showAllThreads(reviewer.page);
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

  test('the read point keeps its place when replies on either side of it are deleted', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('slot');
    const page = owner.page;
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const row = () => dbThread(owner, googleDocId, commentId);
    const state = async () => {
      const r = await row();
      return r ? { live: r.replyCount, slots: r.replySlotCount, read: r.readMessageCount } : undefined;
    };
    const syncTo = (slots: number, live: number) => refreshCommentsUntil(page, async () => {
      const r = await row();
      return r?.replySlotCount === slots && r.replyCount === live;
    });

    const commentId = await addComment(owner, `Owner comment ${word}`);
    const first = await addReply(reviewer, commentId, `First reply ${word}`);
    await addReply(reviewer, commentId, `Second reply ${word}`);
    const third = await addReply(reviewer, commentId, `Third reply ${word}`);
    await gotoComments(owner.page, ownerDocId);
    await syncTo(3, 3);
    await showAllThreads(owner.page);
    const uiRow = threadRow(page, `Owner comment ${word}`);
    const readPoint = (action: string, position: number, total: number) =>
      uiRow.getByRole('button', { name: `${action} message ${position} of ${total}`, exact: true });

    // Read through the first reply: two of four messages read, two unread.
    await expandThread(uiRow);
    await readPoint('Mark read through', 2, 4).hover();
    await readPoint('Mark read through', 2, 4).click();
    await expect.poll(state).toEqual({ live: 3, slots: 3, read: 2 });

    // The read reply is deleted. The two unread replies stay unread: the read
    // point doesn't slide onto one of them.
    await deleteReply(reviewer, commentId, first);
    await syncTo(3, 2);
    expect(await state()).toEqual({ live: 2, slots: 3, read: 1 });
    await expect(uiRow.getByTitle('Messages below this line are unread')).toHaveText('2 unread');

    // The read-point button on the second message drawn, which sits after the
    // deleted reply, reads through that message and no further.
    await readPoint('Mark read through', 2, 3).hover();
    await readPoint('Mark read through', 2, 3).click();
    await expect.poll(state).toEqual({ live: 2, slots: 3, read: 2 });
    await expect(uiRow.getByTitle('Messages below this line are unread')).toHaveText('1 unread');

    // The unread reply is deleted. What was read stays read, and nothing is unread.
    await deleteReply(reviewer, commentId, third);
    await syncTo(3, 1);
    expect(await state()).toEqual({ live: 1, slots: 3, read: 2 });
    await expect(uiRow.locator('.ml-8')).toHaveCount(1);
    await expect(uiRow.locator('.ml-8')).toContainText(`Second reply ${word}`);
  });

  test('a deletion that comes with real activity does not hide it: a new reply, a mention and a resolve still count', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('mix');
    const page = owner.page;
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const row = () => dbThread(owner, googleDocId, commentId);
    const syncTo = (slots: number, live: number) => refreshCommentsUntil(page, async () => {
      const r = await row();
      return r?.replySlotCount === slots && r.replyCount === live;
    });
    const readAndArchive = async () => {
      const uiRow = threadRow(page, `Owner comment ${word}`);
      // Each time this runs, the thread is unread and in the Inbox.
      await uiRow.getByTitle('Mark as read', { exact: true }).click();
      await expect.poll(async () => { const r = await row(); return r ? r.readMessageCount - r.replyCount : undefined; }).toBe(1);
      await uiRow.getByTitle('Hide this comment', { exact: true }).click();
      await expect.poll(async () => (await row())?.status).toBe(CommentStatus.ARCHIVED);
      await archiveDoc(owner, ownerDocId);
    };

    const commentId = await addComment(owner, `Owner comment ${word}`);
    const first = await addReply(reviewer, commentId, `First reply ${word}`);
    await gotoComments(owner.page, ownerDocId);
    await syncTo(1, 1);
    await showAllThreads(owner.page);
    await readAndArchive();

    // One reply deleted and a new one posted before the next sync: the new
    // reply counts. The read count is the telling check: the new reply is
    // unread although the thread has as many live replies as before.
    await deleteReply(reviewer, commentId, first);
    await addReply(reviewer, commentId, `Second reply ${word}`);
    await syncTo(2, 1);
    expect(await row()).toMatchObject({ status: CommentStatus.INBOX, readMessageCount: 1 });
    expect(await docStatus(ownerDocId)).toBe(DocStatus.INBOX);
    await readAndArchive();

    // A reply posted and deleted, then a reply that mentions the owner: the
    // mention is picked up. The thread is muted first, because only a mention
    // in a new reply brings a muted thread back.
    await threadRow(page, `Owner comment ${word}`).getByTitle('Permanently hide this comment').click();
    await expect.poll(async () => (await row())?.status).toBe(CommentStatus.MUTED);
    const blip = await addReply(reviewer, commentId, `Short-lived reply ${word}`);
    await deleteReply(reviewer, commentId, blip);
    await addReply(reviewer, commentId, `+${owner.email} please check ${word}`);
    await syncTo(4, 2);
    expect(await row()).toMatchObject({ status: CommentStatus.INBOX, mentionedMe: true });
    expect(await docStatus(ownerDocId)).toBe(DocStatus.INBOX);
    await readAndArchive();

    // A reply posted and deleted, and the thread resolved by the reviewer: the resolve counts.
    const another = await addReply(reviewer, commentId, `Another short-lived reply ${word}`);
    await deleteReply(reviewer, commentId, another);
    await batchUpdate(reviewer.google, googleDocId, [replyReq({ commentId }, undefined, 'RESOLVE')]);
    await refreshCommentsUntil(page, async () => (await row())?.resolved === true);
    // The resolving post is the one unread message.
    const resolvedRow = await row();
    expect(resolvedRow).toMatchObject({ status: CommentStatus.INBOX, replyCount: 3 });
    expect(resolvedRow!.replyCount + 1 - resolvedRow!.readMessageCount).toBe(1);
    expect(await docStatus(ownerDocId)).toBe(DocStatus.INBOX);
  });
});
