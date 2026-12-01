/**
 * Write round trips for suggestions, between two users, on the scratch doc.
 *
 * Each test has one user make a suggestion through the Docs API, then drives
 * the docreview UI as one or both users and checks the result in Google and in
 * docreview's database. Every run adds a few closed suggestion threads to the
 * scratch doc; recreate it now and then with
 * `npx tsx testing/setup-fixtures.ts --recreate scratch`.
 */

import { CommentStatus } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import {
  getDoc, docText, batchUpdate, insertTextReq, deleteSuggestionReq, rejectSuggestionReq, createdSuggestionIds,
} from '../shared/google-docs-api';
import {
  test, expect, ensureTracked, openComments, refreshComments, showAllThreads,
  threadRow, expandThread, dbSuggestion, type TestUser,
} from './fixtures';

/** A word no other thread in the doc contains, so it identifies this test's suggestion. */
function uniqueWord(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}`;
}

/** As `user`, suggest adding `word` at the end of the scratch doc. Returns the suggestion ID. */
async function suggestWord(user: TestUser, googleDocId: string, word: string): Promise<string> {
  const { text, base } = docText(await getDoc(user.google, googleDocId));
  // The body ends with a newline that can't be written past, so insert before it.
  const res = await batchUpdate(user.google, googleDocId, [insertTextReq(base + text.length - 1, ` ${word}`)], { suggest: true });
  // Docs merges an insertion into an open suggestion by the same author right
  // next to it, and then reports no new suggestion. The afterEach below keeps
  // the doc free of open suggestions so that doesn't happen.
  return createdSuggestionIds(res)[0];
}

async function suggestionThread(user: TestUser, googleDocId: string, suggestionId: string) {
  const doc = await getDoc(user.google, googleDocId);
  return { doc, thread: doc.suggestions?.find((s) => s.suggestionId === suggestionId) };
}

test.describe('Suggestion round trips', () => {
  // The scratch doc should hold no open suggestions between tests. A test that
  // fails part way can leave one, so the owner rejects whatever is still open.
  test.afterEach(async ({ owner }) => {
    const { docId: googleDocId } = getFixtureDoc('scratch');
    const open = ((await getDoc(owner.google, googleDocId)).suggestions ?? []).filter((s) => s.status === 'OPEN');
    if (open.length > 0) {
      await batchUpdate(owner.google, googleDocId, open.map((s) => rejectSuggestionReq(s.suggestionId)));
    }
  });

  test('owner accepts a reviewer suggestion from docreview', async ({ owner, reviewer }) => {
    const { docId: googleDocId } = getFixtureDoc('scratch');
    const word = uniqueWord('accept');
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);

    const suggestionId = await suggestWord(reviewer, googleDocId, word);

    // The owner's refresh picks the suggestion up as an open thread by someone else.
    await openComments(owner, ownerDocId);
    const row = threadRow(owner.page, word);
    await expect(row).toHaveCount(1);
    await expect(row.getByTitle('You started this thread')).toHaveCount(0);
    expect(await dbSuggestion(owner, googleDocId, suggestionId)).toMatchObject({
      resolved: false, isThreadAuthor: false, status: CommentStatus.INBOX,
    });

    await expandThread(row);
    await row.getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(row.getByTitle('Suggestion accepted', { exact: true })).toBeVisible({ timeout: 30_000 });

    // Google has the suggestion accepted and the word in the text.
    const { doc, thread } = await suggestionThread(owner, googleDocId, suggestionId);
    expect(thread?.status).toBe('ACCEPTED');
    expect(docText(doc).text).toContain(word);

    // Accepting a suggestion myself archives it.
    expect(await dbSuggestion(owner, googleDocId, suggestionId)).toMatchObject({
      resolved: true, status: CommentStatus.ARCHIVED,
    });

    // The reviewer, who wrote it, sees it closed after a refresh.
    await openComments(reviewer, reviewerDocId);
    const reviewerRow = threadRow(reviewer.page, word);
    await expect(reviewerRow.getByTitle('You started this thread')).toHaveCount(1);
    await expect(reviewerRow.getByTitle('This suggestion has been resolved')).toHaveCount(1);
    expect(await dbSuggestion(reviewer, googleDocId, suggestionId)).toMatchObject({
      resolved: true, isThreadAuthor: true,
    });
  });

  test('reviewer replies from docreview and the owner rejects with a reply', async ({ owner, reviewer }) => {
    const { docId: googleDocId } = getFixtureDoc('scratch');
    const word = uniqueWord('reject');
    const reviewerReply = `Reviewer reply about ${word}`;
    const ownerReply = `Owner declines ${word}`;
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);

    const suggestionId = await suggestWord(owner, googleDocId, word);

    // The reviewer replies on the owner's suggestion.
    await openComments(reviewer, reviewerDocId);
    const reviewerRow = threadRow(reviewer.page, word);
    await expandThread(reviewerRow);
    await reviewerRow.locator('textarea[placeholder="Reply..."]').fill(reviewerReply);
    await reviewerRow.getByTitle('Reply to this suggestion').click();
    // Posted replies are drawn indented under the head post.
    await expect(reviewerRow.locator('.ml-8', { hasText: reviewerReply })).toBeVisible({ timeout: 30_000 });
    expect(await dbSuggestion(reviewer, googleDocId, suggestionId)).toMatchObject({
      resolved: false, isReplyAuthor: true, replyCount: 1,
    });

    // The owner's refresh shows the reply as unread on their own suggestion.
    await openComments(owner, ownerDocId);
    const ownerBefore = await dbSuggestion(owner, googleDocId, suggestionId);
    expect(ownerBefore).toMatchObject({ resolved: false, isThreadAuthor: true, replyCount: 1 });
    expect(ownerBefore!.readMessageCount).toBeLessThan(2);

    // The owner rejects it with a reply, in one action.
    const ownerRow = threadRow(owner.page, word);
    await expandThread(ownerRow);
    await expect(ownerRow.locator('.ml-8', { hasText: reviewerReply })).toBeVisible();
    await ownerRow.locator('textarea[placeholder="Reply..."]').fill(ownerReply);
    await ownerRow.getByRole('button', { name: 'Reject', exact: true }).click();
    await expect(ownerRow.getByTitle('Suggestion rejected', { exact: true })).toBeVisible({ timeout: 30_000 });

    // Google has both replies, the rejection, and no trace of the word in the text.
    const { doc, thread } = await suggestionThread(owner, googleDocId, suggestionId);
    expect(thread?.status).toBe('REJECTED');
    const replyTexts = (thread?.replies ?? []).map((p) => p.content ?? '');
    expect(replyTexts).toEqual(expect.arrayContaining([reviewerReply, ownerReply]));
    expect(docText(doc).text).not.toContain(word);

    expect(await dbSuggestion(owner, googleDocId, suggestionId)).toMatchObject({
      resolved: true, status: CommentStatus.ARCHIVED,
    });
  });

  test('a suggestion withdrawn by its author is resolved on the next refresh', async ({ owner, reviewer }) => {
    const { docId: googleDocId } = getFixtureDoc('scratch');
    const word = uniqueWord('withdraw');
    const ownerDocId = await ensureTracked(owner, googleDocId);

    const suggestionId = await suggestWord(reviewer, googleDocId, word);
    await openComments(owner, ownerDocId);
    await expect(threadRow(owner.page, word)).toHaveCount(1);
    expect(await dbSuggestion(owner, googleDocId, suggestionId)).toMatchObject({ resolved: false });

    await batchUpdate(reviewer.google, googleDocId, [deleteSuggestionReq(suggestionId)]);

    await refreshComments(owner.page);
    await showAllThreads(owner.page);
    expect(await dbSuggestion(owner, googleDocId, suggestionId)).toMatchObject({ resolved: true });
    await expect(threadRow(owner.page, word).getByTitle('This suggestion has been resolved')).toHaveCount(1);
  });
});
