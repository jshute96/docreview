/**
 * When activity in a doc returns an archived doc to the Inbox, and when it
 * doesn't. As the reviewer, on the scratch doc. The owner's side of each
 * exchange is made through the Docs API.
 */

import { CommentStatus, DocStatus } from '@prisma/client';
import { batchUpdate, replyReq, acceptSuggestionReq, deleteSuggestionReq } from '../shared/google-docs-api';
import { scratchDocId, addComment, addReply, suggestWord, tidyScratchDoc, returnToInbox } from '../shared/scratch';
import {
  test, expect, ensureTracked, gotoComments, refreshComments, refreshCommentsUntil, showAllThreads, threadRow,
  dbThread, dbSuggestion, docStatus, setDocStatus, uniqueWord,
} from './fixtures';
import { getTestDb } from '../shared/test-db';

test.describe('Archived doc returning to the Inbox', () => {
  test.afterEach(async ({ owner, reviewer }) => {
    try {
      await tidyScratchDoc(owner);
    } finally {
      await returnToInbox(reviewer);
    }
  });

  test('my own suggestion leaves the doc archived, and a reply or an accept by someone else brings it back', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const page = reviewer.page;
    const docId = await ensureTracked(reviewer, googleDocId);
    await gotoComments(page, docId);
    const row = (suggestionId: string) => dbSuggestion(reviewer, googleDocId, suggestionId);
    // Sync first, until this record has no open thread. The cleanup after an
    // earlier test closes threads as the owner, and the sync that first sees
    // that could return the doc to the Inbox by itself.
    await refreshCommentsUntil(page, async () => (await getTestDb().comment.count({ where: { docId, resolved: false } })) === 0);

    // I make a suggestion while the doc is archived. That is my own activity.
    await setDocStatus(reviewer, docId, DocStatus.ARCHIVED);
    const first = await suggestWord(reviewer, uniqueWord('first'));
    await refreshCommentsUntil(page, async () => !!(await row(first)));
    expect(await row(first)).toMatchObject({ isThreadAuthor: true, resolved: false, status: CommentStatus.INBOX });
    expect(await docStatus(docId)).toBe(DocStatus.ARCHIVED);

    // The owner replies on it: new activity from someone else on a thread in my Inbox.
    await batchUpdate(owner.google, googleDocId, [replyReq({ suggestionId: first }, 'Owner reply on the suggestion')]);
    await refreshCommentsUntil(page, async () => (await row(first))?.replyCount === 1);
    expect(await docStatus(docId)).toBe(DocStatus.INBOX);

    // The owner accepts it, with the doc archived again.
    await setDocStatus(reviewer, docId, DocStatus.ARCHIVED);
    await batchUpdate(owner.google, googleDocId, [acceptSuggestionReq(first)]);
    await refreshCommentsUntil(page, async () => (await row(first))?.resolved === true);
    expect(await row(first)).toMatchObject({ resolved: true });
    expect(await docStatus(docId)).toBe(DocStatus.INBOX);

    // A suggestion I withdraw myself closes without bringing the doc back.
    const second = await suggestWord(reviewer, uniqueWord('second'));
    await refreshCommentsUntil(page, async () => !!(await row(second)));
    await setDocStatus(reviewer, docId, DocStatus.ARCHIVED);
    await batchUpdate(reviewer.google, googleDocId, [deleteSuggestionReq(second)]);
    await refreshCommentsUntil(page, async () => (await row(second))?.resolved === true);
    expect(await row(second)).toMatchObject({ resolved: true });
    expect(await docStatus(docId)).toBe(DocStatus.ARCHIVED);
  });

  test('a doc archived after someone else resolved my thread stays archived on later refreshes', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('done');
    const page = reviewer.page;
    const docId = await ensureTracked(reviewer, googleDocId);
    const thread = () => dbThread(reviewer, googleDocId, commentId);

    const commentId = await addComment(reviewer, `Reviewer comment ${word}`);
    await gotoComments(page, docId);
    await refreshCommentsUntil(page, async () => !!(await thread()));
    expect(await thread()).toMatchObject({ status: CommentStatus.INBOX, resolved: false });

    // The owner resolves it. The sync that first sees that keeps the doc in the Inbox.
    await batchUpdate(owner.google, googleDocId, [replyReq({ commentId }, undefined, 'RESOLVE')]);
    await refreshCommentsUntil(page, async () => (await thread())?.resolved === true);
    // The thread stays in the Inbox, so only the "already seen" rule can keep the doc archived below.
    expect(await thread()).toMatchObject({ resolved: true, status: CommentStatus.INBOX });

    // Archived now, the doc stays archived: the resolve is not news a second time.
    await setDocStatus(reviewer, docId, DocStatus.ARCHIVED);
    await refreshComments(page);
    await refreshComments(page);
    expect(await docStatus(docId)).toBe(DocStatus.ARCHIVED);
    expect(await thread()).toMatchObject({ resolved: true });
  });

  test('a reply on a muted thread leaves the doc archived, and a mention in a reply brings both back', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('hush');
    const page = reviewer.page;
    const docId = await ensureTracked(reviewer, googleDocId);
    const thread = () => dbThread(reviewer, googleDocId, commentId);

    const commentId = await addComment(reviewer, `Reviewer comment ${word}`);
    await gotoComments(page, docId);
    await refreshCommentsUntil(page, async () => !!(await thread()));
    await showAllThreads(page);
    await threadRow(page, `Reviewer comment ${word}`).getByTitle('Permanently hide this comment').click();
    await expect.poll(async () => (await thread())?.status).toBe(CommentStatus.MUTED);
    await setDocStatus(reviewer, docId, DocStatus.ARCHIVED);

    await addReply(owner, commentId, `Owner reply ${word}`);
    await refreshCommentsUntil(page, async () => (await thread())?.replyCount === 1);
    expect(await thread()).toMatchObject({ status: CommentStatus.MUTED });
    expect(await docStatus(docId)).toBe(DocStatus.ARCHIVED);

    await addReply(owner, commentId, `+${reviewer.email} this needs you ${word}`);
    await refreshCommentsUntil(page, async () => (await thread())?.replyCount === 2);
    expect(await thread()).toMatchObject({ status: CommentStatus.INBOX, mentionedMe: true });
    expect(await docStatus(docId)).toBe(DocStatus.INBOX);
  });
});
