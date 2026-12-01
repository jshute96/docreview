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
  getDoc, docText, batchUpdate, insertTextReq, replyReq, acceptSuggestionReq, deleteSuggestionReq,
  rejectSuggestionReq, createdSuggestionIds,
} from '../shared/google-docs-api';
import {
  test, expect, ensureTracked, gotoComments, openComments, refreshComments, showAllThreads,
  threadRow, expandThread, dbSuggestion, uniqueWord, type TestUser,
} from './fixtures';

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

/**
 * Polling for reads that follow an edit or delete of a post. Google can return
 * the old post for a second or two after the write succeeds. The intervals keep
 * this to about six reads at most.
 */
const GOOGLE_POLL = { intervals: [1000, 2000, 3000], timeout: 15_000 };

/** The text of each reply on a suggestion thread that isn't deleted. */
async function liveReplyTexts(user: TestUser, googleDocId: string, suggestionId: string): Promise<string[]> {
  const { thread } = await suggestionThread(user, googleDocId, suggestionId);
  return (thread?.replies ?? []).filter((p) => !p.deleted).map((p) => p.content ?? '');
}

test.describe('Suggestion round trips', () => {
  // The scratch doc should hold no open suggestions between tests. Some tests
  // end with theirs still open, and a test that fails part way can too, so the
  // owner rejects whatever is open.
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

  test('a commenter can reject only their own suggestion, and the owner accepts with a reply', async ({ owner, reviewer }) => {
    const { docId: googleDocId } = getFixtureDoc('scratch');
    const reviewerWord = uniqueWord('mine');
    const ownerWord = uniqueWord('theirs');
    const ownerReply = `Owner accepts ${ownerWord}`;
    const ownerDocId = await ensureTracked(owner, googleDocId);
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);

    const reviewerSuggestion = await suggestWord(reviewer, googleDocId, reviewerWord);
    const ownerSuggestion = await suggestWord(owner, googleDocId, ownerWord);

    // The reviewer has comment access only: no Accept anywhere, Reject on their own suggestion only.
    await openComments(reviewer, reviewerDocId);
    const mine = threadRow(reviewer.page, reviewerWord);
    const theirs = threadRow(reviewer.page, ownerWord);
    // Each disabled button's tooltip says why.
    const needsEdit = 'Accepting a suggestion needs edit access to the document';
    const notMine = "Only editors and the suggestion's author can reject it";
    await expandThread(theirs);
    const theirAccept = theirs.getByRole('button', { name: 'Accept', exact: true });
    const theirReject = theirs.getByRole('button', { name: 'Reject', exact: true });
    await expect(theirAccept).toBeDisabled();
    await expect(theirAccept).toHaveAttribute('title', needsEdit);
    await expect(theirReject).toBeDisabled();
    await expect(theirReject).toHaveAttribute('title', notMine);
    await expandThread(mine);
    const myAccept = mine.getByRole('button', { name: 'Accept', exact: true });
    await expect(myAccept).toBeDisabled();
    await expect(myAccept).toHaveAttribute('title', needsEdit);
    await expect(mine.getByRole('button', { name: 'Reject', exact: true })).toBeEnabled();

    await mine.getByRole('button', { name: 'Reject', exact: true }).click();
    await expect(mine.getByTitle('Suggestion rejected', { exact: true })).toBeVisible({ timeout: 30_000 });
    expect((await suggestionThread(reviewer, googleDocId, reviewerSuggestion)).thread?.status).toBe('REJECTED');

    // The owner accepts their own suggestion with text in the reply box.
    await openComments(owner, ownerDocId);
    const ownerRow = threadRow(owner.page, ownerWord);
    await expandThread(ownerRow);
    await ownerRow.locator('textarea[placeholder="Reply..."]').fill(ownerReply);
    let replyRequests = 0;
    owner.page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/threads/reply')) replyRequests++;
    });
    await ownerRow.getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(ownerRow.getByTitle('Suggestion accepted', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(ownerRow.locator('.ml-8', { hasText: ownerReply })).toBeVisible();
    // The row's badge and the panel's bar both carry this title once the thread is closed.
    await expect(ownerRow.getByTitle('This suggestion has been resolved').first()).toBeVisible();
    // The reply and the accept went to docreview as one request.
    expect(replyRequests).toBe(1);

    // Google has the reply and the accept on the thread.
    const { thread } = await suggestionThread(owner, googleDocId, ownerSuggestion);
    expect(thread?.status).toBe('ACCEPTED');
    expect((thread?.replies ?? []).map((p) => p.content ?? '')).toContain(ownerReply);
    expect((thread?.replies ?? []).some((p) => p.suggestionAction === 'ACCEPT')).toBe(true);

    // My own reply and accept leave the thread archived and fully read.
    const row = await dbSuggestion(owner, googleDocId, ownerSuggestion);
    expect(row).toMatchObject({ resolved: true, status: CommentStatus.ARCHIVED });
    expect(row!.readMessageCount).toBe(row!.replyCount + 1);
  });

  test('reviewer edits and deletes their reply on a suggestion', async ({ owner, reviewer }) => {
    const { docId: googleDocId } = getFixtureDoc('scratch');
    const word = uniqueWord('reply');
    const original = `First wording ${word}`;
    const edited = `Second wording ${word}`;
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);

    const suggestionId = await suggestWord(owner, googleDocId, word);
    await batchUpdate(reviewer.google, googleDocId, [replyReq({ suggestionId }, original)]);

    await openComments(reviewer, reviewerDocId);
    const row = threadRow(reviewer.page, word);
    await expandThread(row);
    await expect(row.locator('.ml-8', { hasText: original })).toBeVisible();

    // Edit the reply. The menu is drawn outside the table, so its items are found on the page.
    await row.getByTitle(/^Edit or delete this/).click();
    await reviewer.page.getByRole('menuitem', { name: 'Edit' }).click();
    await row.locator('textarea:not([placeholder])').fill(edited);
    await row.getByTitle('Save this edit').click();
    await expect(row.locator('.ml-8', { hasText: edited })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => liveReplyTexts(reviewer, googleDocId, suggestionId), GOOGLE_POLL).toEqual([edited]);

    // Delete it.
    await row.getByTitle(/^Edit or delete this/).click();
    await reviewer.page.getByRole('menuitem', { name: 'Delete' }).click();
    await reviewer.page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(row.locator('.ml-8', { hasText: edited })).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => liveReplyTexts(reviewer, googleDocId, suggestionId), GOOGLE_POLL).toEqual([]);
    await expect.poll(async () => (await dbSuggestion(reviewer, googleDocId, suggestionId))?.replyCount).toBe(0);
  });

  test('a refresh in one tab updates an expanded suggestion in another tab', async ({ owner, reviewer }) => {
    const { docId: googleDocId } = getFixtureDoc('scratch');
    const word = uniqueWord('tabs');
    const ownerDocId = await ensureTracked(owner, googleDocId);

    const suggestionId = await suggestWord(reviewer, googleDocId, word);
    await openComments(owner, ownerDocId);
    const row = threadRow(owner.page, word);
    await expandThread(row);
    await expect(row.getByRole('button', { name: 'Accept', exact: true })).toBeVisible();

    // The suggestion is accepted outside docreview, as if in the Google Docs editor.
    await batchUpdate(owner.google, googleDocId, [acceptSuggestionReq(suggestionId)]);

    // Refreshing a second tab brings the first tab's open thread up to date.
    const secondTab = await owner.context.newPage();
    await gotoComments(secondTab, ownerDocId);
    await refreshComments(secondTab);
    await expect(row.getByTitle('Suggestion accepted', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(row.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(0);
  });
});
