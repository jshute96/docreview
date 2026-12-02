/**
 * Comment anchor state from the Docs API, with no browser extension: which
 * comments lost the text they were anchored to. Docreview reads this from the
 * Docs API's `commentAnchors` in the same `documents.get` call that reads the
 * doc's text and suggestions, and returns it from `/content` and `/refresh`.
 *
 * The same data gives the text a comment is on now, which the thread shows in
 * place of the quoted text from when the comment was created.
 *
 * Writes to the scratch doc and removes the text it added. Its comments stay
 * in the doc, resolved, and those whose text was removed keep their Deleted
 * state.
 */

import { scratchDocId, addComment, tidyScratchDoc } from '../shared/scratch';
import {
  getDoc, docText, batchUpdate, insertTextReq, insertCommentReq, deleteRangeReq, replyReq, createdCommentIds, GOOGLE_POLL,
} from '../shared/google-docs-api';
import { TEST_BASE_URL } from '../shared/test-env';
import {
  test, expect, ensureTracked, gotoComments, refreshComments, refreshCommentsUntil, showAllThreads, threadRow, expandThread, dbThread, uniqueWord,
} from './fixtures';

type Anchors = Record<string, { originalContentDeleted: boolean; tabName?: string; currentText?: string }>;

test.describe('Comment anchors without the extension', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('a comment whose text was deleted gets the Deleted badge, filter and warning', async ({ owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('gone');

    // Add a word at the end of the doc, comment on it, then delete the word.
    const { text, base } = docText(await getDoc(owner.google, googleDocId));
    const end = base + text.length - 1; // before the final newline
    await batchUpdate(owner.google, googleDocId, [insertTextReq(end, ` ${word}`)]);
    const wordRange = { startIndex: end + 1, endIndex: end + 1 + word.length };
    let commentId: string;
    try {
      [commentId] = createdCommentIds(await batchUpdate(owner.google, googleDocId, [
        insertCommentReq(wordRange, `Comment on ${word}`),
      ]));
    } finally {
      // The word is deleted even if the comment couldn't be added: the cleanup after the test doesn't remove text.
      await batchUpdate(owner.google, googleDocId, [deleteRangeReq({ startIndex: end, endIndex: wordRange.endIndex })]);
    }
    // A second comment that keeps its text, resolved like most threads in the doc.
    const intact = uniqueWord('kept');
    const intactId = await addComment(owner, `Comment ${intact}`);
    await batchUpdate(owner.google, googleDocId, [replyReq({ commentId: intactId }, undefined, 'RESOLVE')]);

    const docId = await ensureTracked(owner, googleDocId);
    const page = owner.page;
    await gotoComments(page, docId);
    await refreshCommentsUntil(page, async () => (
      !!(await dbThread(owner, googleDocId, commentId)) && !!(await dbThread(owner, googleDocId, intactId))
    ));

    // Both endpoints that read the doc report each comment's anchor state. The
    // state isn't stored, and a read just after the delete can still find the
    // anchor, so poll /content (which the page also reads on load) until it
    // reports the deletion. Then a Refresh reports the same.
    const anchorsFrom = async (res: { json(): Promise<unknown> }) => {
      const { commentAnchors } = await res.json() as { commentAnchors?: Anchors };
      return [commentAnchors?.[commentId], commentAnchors?.[intactId]];
    };
    // A deleted anchor has no current text. The other comment has the text it is on.
    const expected = [{ originalContentDeleted: true }, { originalContentDeleted: false, currentText: expect.stringMatching(/\S/) }];
    await expect.poll(async () => {
      const content = await owner.api.get(`${TEST_BASE_URL}/api/docs/${docId}/content`);
      return content.ok() ? await anchorsFrom(content) : `HTTP ${content.status()}`;
    }, { ...GOOGLE_POLL, message: '/content reports the anchor states' }).toEqual(expected);
    const [refreshed] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/docs/${docId}/refresh`),
      refreshComments(page),
    ]);
    expect(await anchorsFrom(refreshed), '/refresh reports the anchor states').toEqual(expected);
    await showAllThreads(page);

    // The page shows the badge on that thread only.
    const badge = threadRow(page, word).getByText('Deleted', { exact: true });
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute('title', /^Original content deleted\./);
    await expect(threadRow(page, intact)).toHaveCount(1);
    await expect(threadRow(page, intact).getByText('Deleted', { exact: true })).toHaveCount(0);

    // The filter bar offers a Deleted filter, which narrows the table to that thread.
    const deletedFilter = page.locator('button[title^="Comments on deleted text"]');
    await expect(deletedFilter).toHaveCount(1);
    await deletedFilter.click(); // include
    await expect(threadRow(page, word)).toHaveCount(1);
    await expect(threadRow(page, intact)).toHaveCount(0);
    // A click more than a second after the last one turns an active filter off.
    await page.waitForTimeout(1100);
    await deletedFilter.click();
    await expect(threadRow(page, intact)).toHaveCount(1);

    // The expanded thread shows that its text is gone from the doc.
    const row = threadRow(page, word);
    await expandThread(row);
    await expect(row.locator('p.text-amber-600')).toHaveText(/^Original content deleted/);

    // A fresh page load, with no Refresh, gets the state from /content.
    await gotoComments(page, docId);
    await showAllThreads(page);
    await expect(threadRow(page, word).getByText('Deleted', { exact: true })).toBeVisible();
    await expect(threadRow(page, intact).getByText('Deleted', { exact: true })).toHaveCount(0);
  });
  test('a comment whose text was edited shows the text it is on now', async ({ owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('first');
    const phrase = `${word} last`;

    // Add a phrase at the end of the doc and comment on it.
    const { text, base } = docText(await getDoc(owner.google, googleDocId));
    const end = base + text.length - 1; // before the final newline
    await batchUpdate(owner.google, googleDocId, [insertTextReq(end, ` ${phrase}`)]);
    const start = end + 1;
    let added = phrase.length;
    try {
      const [commentId] = createdCommentIds(await batchUpdate(owner.google, googleDocId, [
        insertCommentReq({ startIndex: start, endIndex: start + phrase.length }, `Comment on ${word}`),
      ]));
      // Change the commented text: a word goes in the middle of it.
      await batchUpdate(owner.google, googleDocId, [insertTextReq(start + word.length, ' middle')]);
      added += ' middle'.length;

      const docId = await ensureTracked(owner, googleDocId);
      const page = owner.page;
      await gotoComments(page, docId);
      await refreshCommentsUntil(page, async () => !!(await dbThread(owner, googleDocId, commentId)));
      await showAllThreads(page);
      const row = threadRow(page, word);
      await expandThread(row);

      // The thread quotes the text as it is now, with no note about a changed quote.
      const quote = row.locator('div.border-l-2.bg-zinc-100');
      await expect(quote).toHaveText(`${word} middle last`, { timeout: 20_000 });
      await expect(row.locator('p.text-amber-600')).toHaveCount(0);
    } finally {
      // The cleanup after the test doesn't remove text.
      await batchUpdate(owner.google, googleDocId, [deleteRangeReq({ startIndex: end, endIndex: start + added })]);
    }
  });
});
