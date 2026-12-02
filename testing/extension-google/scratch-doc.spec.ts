/**
 * The extension on the `scratch` fixture doc, where tests can write: a comment
 * whose text was deleted, and activity in the Docs editor reaching docreview by
 * itself.
 *
 * For comments, docreview also gets the deleted-text state from the Docs API,
 * whose value wins over the extension's, so the Deleted badge test shows the
 * two sources together. `app-multiuser/comment-anchors.spec.ts` covers the API
 * alone. The extension is the only source for suggestions.
 *
 * Comments are set up through the Docs API. Only the action under test is done
 * in the Docs editor.
 */

import { scratchDocId, addComment, suggestWord, tidyScratchDoc } from '../shared/scratch';
import {
  getDoc, docText, batchUpdate, insertTextReq, insertCommentReq, deleteRangeReq, replyReq, createdCommentIds,
} from '../shared/google-docs-api';
import {
  ensureTracked, clickToExclude, gotoComments, refreshCommentsUntil, showAllThreads, threadRow, dbThread, dbSuggestion, uniqueWord,
} from '../shared/docreview-app';
import { test, expect, openGoogleDoc, waitForDocScrape, sidebarThread } from './fixtures';

test.describe.configure({ mode: 'serial' });

test.describe('Extension on the scratch doc', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('a comment whose text was deleted gets the Deleted badge', async ({ appPage, docsPage, owner }) => {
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
    // A second comment that keeps its text, to show the badge isn't on every
    // thread. It is resolved at once: an open comment with its text would put
    // the doc in the state of the known failure below.
    const intact = uniqueWord('kept');
    const intactId = await addComment(owner, `Comment ${intact}`);
    await batchUpdate(owner.google, googleDocId, [replyReq({ commentId: intactId }, undefined, 'RESOLVE')]);

    // Docreview learns that the comment lost its text from the Docs API, and
    // from the extension with the doc open in a tab.
    await openGoogleDoc(docsPage, googleDocId);
    await gotoComments(appPage, await ensureTracked(owner, googleDocId));
    // Make sure the doc tab can list its comments before docreview asks for
    // them again on the refresh.
    await waitForDocScrape(docsPage);
    await refreshCommentsUntil(appPage, async () => (
      !!(await dbThread(owner, googleDocId, commentId)) && !!(await dbThread(owner, googleDocId, intactId))
    ));
    await showAllThreads(appPage);
    expect(await dbThread(owner, googleDocId, commentId)).toMatchObject({ resolved: false });

    const badge = threadRow(appPage, word).getByText('Deleted', { exact: true });
    await expect(badge).toBeVisible({ timeout: 30_000 });
    await expect(badge).toHaveAttribute('title', /^Original content deleted\./);
    await expect(threadRow(appPage, intact)).toHaveCount(1);
    await expect(threadRow(appPage, intact).getByText('Deleted', { exact: true })).toHaveCount(0);

    // With a thread in that state, the filter bar offers a Deleted filter.
    const deletedFilter = appPage.locator('button[title^="Comments on deleted text"]');
    await expect(deletedFilter).toHaveCount(1);
    // In front, so that two clicks in a row land within a second of each other.
    await appPage.bringToFront();
    await deletedFilter.click(); // include
    await expect(threadRow(appPage, word)).toHaveCount(1);
    await expect(threadRow(appPage, intact)).toHaveCount(0);
    // A click more than a second after the last one turns an active filter
    // off. From off, two quick clicks reach "exclude".
    await appPage.waitForTimeout(1100);
    await deletedFilter.click();
    await expect(threadRow(appPage, intact)).toHaveCount(1);
    await clickToExclude(deletedFilter);
    await expect(threadRow(appPage, word)).toHaveCount(0);
    await expect(threadRow(appPage, intact)).toHaveCount(1);
    await appPage.waitForTimeout(1100);
    await deletedFilter.click();
    await expect(threadRow(appPage, word)).toHaveCount(1);

    // The expanded thread shows that its text is gone from the doc.
    const row = threadRow(appPage, word);
    await row.locator('tr').first().locator('td').first().click();
    const warning = row.locator('p.text-amber-600');
    await expect(warning).toHaveText(/^Original content deleted/, { timeout: 30_000 });
    // Refreshing the one thread reads it from Drive, which doesn't have this
    // state. The warning survives the refresh. (This doesn't show whether the
    // refresh asked the extension again: the page also keeps what it had.)
    const [reread] = await Promise.all([
      appPage.waitForResponse((r) => r.request().method() === 'POST' && /\/threads/.test(new URL(r.url()).pathname)),
      row.getByTitle('Refresh this thread').click(),
    ]);
    expect(reread.ok()).toBe(true);
    await expect(row.getByTitle('Refresh this thread')).toBeEnabled();
    await expect(warning).toHaveText(/^Original content deleted/);
    await expect(threadRow(appPage, word).getByText('Deleted', { exact: true })).toBeVisible();
  });

  // Known failure, found while writing these tests. While exactly one open
  // comment or suggestion with its text is in the doc, the extension's page
  // helper finds every comment item but no ID for any of them: docreview logs
  // "getThreadInfo: 0 items (N dropped: no disco ID)" and gives up after its
  // retries, so no thread gets its Deleted state or tab name. With no such
  // thread, or only one whose text was deleted, the same scrape returns every
  // item, and so it does on the `threads` fixture doc, which has several.
  // Likely cause: `discoverIdPath` in background-injected.js compares only the
  // first two items it finds, and with a single thread in the sidebar those are
  // the same thread, once in the sidebar and once in the comments pane.
  // Remove `fixme` when the extension handles this.
  test.fixme('thread state is available while the doc has an open comment', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    await addComment(owner, `Comment ${uniqueWord('open')}`);
    await openGoogleDoc(docsPage, googleDocId);
    await gotoComments(appPage, await ensureTracked(owner, googleDocId));
    await waitForDocScrape(docsPage);
  });

  test('resolving a comment in the Docs sidebar reaches docreview without a refresh', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('sync');
    const commentId = await addComment(owner, `Comment ${word}`);

    await openGoogleDoc(docsPage, googleDocId);
    await gotoComments(appPage, await ensureTracked(owner, googleDocId));
    await refreshCommentsUntil(appPage, async () => !!(await dbThread(owner, googleDocId, commentId)));
    await showAllThreads(appPage);
    expect(await dbThread(owner, googleDocId, commentId)).toMatchObject({ resolved: false });

    // Resolve it in the Docs editor. The sidebar only reacts to real mouse
    // input, which needs its tab in front.
    await docsPage.bringToFront();
    const item = sidebarThread(docsPage, word);
    await item.click();
    await item.locator('[aria-label="Mark as resolved and hide discussion"]').click();

    // The extension notices the action, has docreview sync the doc's comments,
    // and the open comments page updates. Nothing here clicks Refresh. (With one
    // open comment in the doc, the known failure above keeps the extension from
    // naming the comment, so docreview syncs all of them instead of that one.)
    await expect.poll(async () => (await dbThread(owner, googleDocId, commentId))?.resolved, {
      message: 'docreview records the comment as resolved', timeout: 45_000,
    }).toBe(true);
    await expect(threadRow(appPage, word).getByTitle('This comment has been resolved').first()).toBeVisible({ timeout: 15_000 });
  });

  // Known failure, found while writing these tests: fails about three runs in
  // four. The extension notices the accept and docreview syncs the suggestion
  // within a second or two, but that sync records the accept post (reply count
  // goes to 1) while leaving the row unresolved, and nothing syncs again until
  // the next refresh. The Docs API read just after an accept seems to return
  // the new post with the thread's status still OPEN, and `resolved` is taken
  // from the status alone (docs-suggestion-threads.ts). Remove `fixme` when the
  // sync treats a thread with an accept or reject post as closed, or reads again.
  test.fixme('accepting a suggestion in the Docs sidebar reaches docreview without a refresh', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('take');
    const suggestionId = await suggestWord(owner, word);

    await openGoogleDoc(docsPage, googleDocId);
    await gotoComments(appPage, await ensureTracked(owner, googleDocId));
    await refreshCommentsUntil(appPage, async () => !!(await dbSuggestion(owner, googleDocId, suggestionId)));
    await showAllThreads(appPage);
    expect(await dbSuggestion(owner, googleDocId, suggestionId)).toMatchObject({ resolved: false });

    await docsPage.bringToFront();
    const item = sidebarThread(docsPage, word);
    await item.click();
    await item.locator('[aria-label="Accept suggestion"]').click();

    await expect.poll(async () => (await dbSuggestion(owner, googleDocId, suggestionId))?.resolved, {
      message: 'docreview records the suggestion as closed', timeout: 45_000,
    }).toBe(true);
    await expect(threadRow(appPage, word).getByTitle('This suggestion has been resolved').first()).toBeVisible({ timeout: 15_000 });
    // The doc has the suggested word as plain text now.
    const doc = await getDoc(owner.google, googleDocId);
    expect(doc.suggestions?.find((t) => t.suggestionId === suggestionId)?.status).toBe('ACCEPTED');
  });
});
