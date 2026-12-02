/**
 * Actions on a thread from the docreview UI that change the Google Doc: editing
 * and deleting my own comment, Reply & Archive, and Accept with edit access.
 * Write tests on the scratch doc.
 */

import { CommentStatus } from '@prisma/client';
import { getDoc, setShareRole, waitForEditAccess } from '../shared/google-docs-api';
import {
  test, expect, ensureTracked, openCommentsUntil, threadRow, expandThread, dbThread, dbSuggestion, uniqueWord, type TestUser,
} from './fixtures';
import { scratchDocId, suggestWord, addComment, tidyScratchDoc, restoreScratchShare } from './scratch';

/** Polling for reads that follow an edit or delete: Google can return the old state for a second or two. */
const GOOGLE_POLL = { intervals: [1000, 2000, 3000], timeout: 15_000 };

async function googleComment(user: TestUser, commentId: string) {
  return (await getDoc(user.google, scratchDocId())).comments?.find((c) => c.commentId === commentId);
}

test.describe('Thread actions from docreview', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('reviewer edits and then deletes their own comment', async ({ reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('mine');
    const edited = `Reworded comment ${word}`;
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);

    const commentId = await addComment(reviewer, `First wording ${word}`);
    await openCommentsUntil(reviewer, reviewerDocId, async () => !!(await dbThread(reviewer, googleDocId, commentId)));
    const row = threadRow(reviewer.page, word);
    await expandThread(row);

    // Edit. The menu is drawn outside the table, so its items are found on the page.
    await row.getByTitle('Edit or delete this comment').click();
    await reviewer.page.getByRole('menuitem', { name: 'Edit' }).click();
    await row.locator('textarea:not([placeholder])').fill(edited);
    await row.getByTitle('Save this edit').click();
    // The editor closes when the save has gone through and the thread has been
    // re-read. Deleting before that would overlap the two requests.
    await expect(row.locator('textarea:not([placeholder])')).toHaveCount(0, { timeout: 30_000 });
    await expect(row.getByText(edited).first()).toBeVisible();
    await expect.poll(async () => (await googleComment(reviewer, commentId))?.headPost.content, GOOGLE_POLL).toBe(edited);

    // Delete. The whole thread goes, in Google and in docreview.
    await row.getByTitle('Edit or delete this comment').click();
    await reviewer.page.getByRole('menuitem', { name: 'Delete' }).click();
    await reviewer.page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(threadRow(reviewer.page, word)).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => dbThread(reviewer, googleDocId, commentId)).toBeNull();
    await expect.poll(async () => (await googleComment(reviewer, commentId)) ?? null, GOOGLE_POLL).toBeNull();
  });

  test('Reply & Archive posts the reply and takes the thread out of the Inbox', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('later');
    const reply = `Will do ${word}`;
    const ownerDocId = await ensureTracked(owner, googleDocId);

    const commentId = await addComment(reviewer, `Reviewer request ${word}`);
    await openCommentsUntil(owner, ownerDocId, async () => !!(await dbThread(owner, googleDocId, commentId)));
    expect(await dbThread(owner, googleDocId, commentId)).toMatchObject({ status: CommentStatus.INBOX });

    const row = threadRow(owner.page, word);
    await expandThread(row);
    await row.locator('textarea[placeholder="Reply..."]').fill(reply);
    await row.getByTitle('Reply and archive this comment').click();

    await expect.poll(async () => (await dbThread(owner, googleDocId, commentId))?.status, { timeout: 30_000 }).toBe(CommentStatus.ARCHIVED);
    expect(await dbThread(owner, googleDocId, commentId)).toMatchObject({ resolved: false, isReplyAuthor: true, replyCount: 1 });
    // The comment stays open in Google, with the reply on it.
    await expect.poll(async () => (await googleComment(owner, commentId))?.replies?.map((p) => p.content), GOOGLE_POLL).toEqual([reply]);
    expect((await googleComment(owner, commentId))?.status).toBe('OPEN');
  });

  test.describe('with the reviewer as an editor', () => {
    // The reviewer normally has comment access. Give them edit access for this
    // test, and put the usual share back afterwards.
    test.beforeEach(async ({ owner, reviewer }) => {
      await setShareRole(owner.google, scratchDocId(), reviewer.email, 'writer');
      // Docreview offers Accept by the access Google reports, which changes a moment after the role.
      await waitForEditAccess(reviewer.google, scratchDocId(), true);
    });
    test.afterEach(async ({ owner, reviewer }) => { await restoreScratchShare(owner, reviewer); });

    test('an editor can accept someone else\'s suggestion', async ({ owner, reviewer }) => {
      const googleDocId = scratchDocId();
      const word = uniqueWord('edit');
      const reviewerDocId = await ensureTracked(reviewer, googleDocId);

      const suggestionId = await suggestWord(owner, word);
      await openCommentsUntil(reviewer, reviewerDocId, async () => !!(await dbSuggestion(reviewer, googleDocId, suggestionId)));
      const row = threadRow(reviewer.page, word);
      await expandThread(row);

      const accept = row.getByRole('button', { name: 'Accept', exact: true });
      await expect(accept).toBeEnabled();
      await expect(row.getByRole('button', { name: 'Reject', exact: true })).toBeEnabled();
      await accept.click();
      await expect(row.getByTitle('Suggestion accepted', { exact: true })).toBeVisible({ timeout: 30_000 });

      const thread = (await getDoc(owner.google, googleDocId)).suggestions?.find((s) => s.suggestionId === suggestionId);
      expect(thread?.status).toBe('ACCEPTED');
      expect(await dbSuggestion(reviewer, googleDocId, suggestionId)).toMatchObject({ resolved: true, isThreadAuthor: false });
    });
  });
});
