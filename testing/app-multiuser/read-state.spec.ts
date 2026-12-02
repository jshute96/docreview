/**
 * Read state of threads and Inbox state of the doc, as activity arrives from
 * the other user. Write tests on the scratch doc.
 */

import { CommentStatus, DocStatus } from '@prisma/client';
import { batchUpdate, replyReq } from '../shared/google-docs-api';
import {
  test, expect, ensureTracked, openComments, openCommentsUntil, refreshComments, refreshCommentsUntil, showAllThreads,
  threadRow, expandThread, dbSuggestion, dbThread, uniqueWord, docStatus,
} from './fixtures';
import { scratchDocId, suggestWord, addComment, tidyScratchDoc, returnToInbox } from '../shared/scratch';

test.describe('Read state and Inbox state', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('a suggestion is unread until I act, stays read across refreshes, and a new reply makes it unread again', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('read');
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const read = async () => {
      const row = await dbSuggestion(owner, googleDocId, suggestionId);
      if (!row) return 'no row for the suggestion';
      return { total: row.replyCount + 1, read: row.readMessageCount };
    };

    const suggestionId = await suggestWord(reviewer, word);

    // Someone else's new suggestion arrives unread.
    await openCommentsUntil(owner, ownerDocId, async () => !!(await dbSuggestion(owner, googleDocId, suggestionId)));
    expect(await read()).toEqual({ total: 1, read: 0 });

    // Marking it read from the row sticks across a refresh with no new activity.
    const row = threadRow(owner.page, word);
    await row.getByTitle('Mark as read', { exact: true }).click();
    await expect.poll(read).toEqual({ total: 1, read: 1 });
    await refreshComments(owner.page);
    expect(await read()).toEqual({ total: 1, read: 1 });

    // A reply from the other user leaves one message unread.
    await batchUpdate(reviewer.google, googleDocId, [replyReq({ suggestionId }, `Reviewer follow-up ${word}`)]);
    await refreshCommentsUntil(owner.page, async () => (await dbSuggestion(owner, googleDocId, suggestionId))?.replyCount === 1);
    expect(await read()).toEqual({ total: 2, read: 1 });

    // My own reply from docreview marks the whole thread read.
    await showAllThreads(owner.page);
    await expandThread(row);
    await row.locator('textarea[placeholder="Reply..."]').fill(`Owner answer ${word}`);
    await row.getByTitle('Reply to this suggestion').click();
    await expect.poll(read, { timeout: 30_000 }).toEqual({ total: 3, read: 3 });
  });

  test('an archived doc returns to the Inbox on a new comment from someone else, not on my own', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('inbox');
    const ownerDocId = await ensureTracked(owner, googleDocId);
    // The page only offers Archive while the doc is in the Inbox, and a run
    // that was killed part way can have left it archived.
    await returnToInbox(owner);

    await openComments(owner, ownerDocId);
    await owner.page.getByTitle('Archive this document').click();
    await expect.poll(() => docStatus(ownerDocId)).toBe(DocStatus.ARCHIVED);

    // My own new comment is tracked, but doesn't bring the doc back.
    const mine = await addComment(owner, `Owner note ${word}`);
    await refreshCommentsUntil(owner.page, async () => !!(await dbThread(owner, googleDocId, mine)));
    expect(await dbThread(owner, googleDocId, mine)).toMatchObject({ isThreadAuthor: true, status: CommentStatus.INBOX });
    expect(await docStatus(ownerDocId)).toBe(DocStatus.ARCHIVED);

    // A comment from the reviewer does.
    const theirs = await addComment(reviewer, `Reviewer note ${word}`);
    await refreshCommentsUntil(owner.page, async () => !!(await dbThread(owner, googleDocId, theirs)));
    expect(await dbThread(owner, googleDocId, theirs)).toMatchObject({ isThreadAuthor: false, status: CommentStatus.INBOX });
    expect(await docStatus(ownerDocId)).toBe(DocStatus.INBOX);
  });
});
