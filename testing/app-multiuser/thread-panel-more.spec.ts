/**
 * These tests cover more of the comments page's threads: the expanded panel's
 * own status controls, a suggestion's row controls and author, links in
 * comment text, and a failed edit.
 *
 * The first two tests read the static `threads` fixture doc as the reviewer.
 * The last two write to the `scratch` doc and leave it with no open threads.
 */

import { CommentStatus } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { deleteDriveComment } from '../shared/google-docs-api';
import { scratchDocId, addComment, tidyScratchDoc } from '../shared/scratch';
import {
  test, expect, trackFresh, ensureTracked, gotoComments, openComments, refreshCommentsUntil, showAllThreads,
  threadRow, expandThread, dbThread, dbSuggestion, uniqueWord,
} from './fixtures';

test.describe('Thread panel controls on the threads fixture doc', () => {
  test('the status controls inside an expanded thread archive, mute and mark it', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const thread = fixture.threads.commentReviewerOpen;
    const page = reviewer.page;
    await openComments(reviewer, await trackFresh(reviewer, fixture.docId));
    const stored = () => dbThread(reviewer, fixture.docId, thread.discoId);
    const row = threadRow(page, thread.text);
    await expandThread(row);
    // The collapsed row has the same buttons. The panel's copies come after them.
    const inPanel = (title: string) => row.getByTitle(title, { exact: true }).last();
    for (const title of ['Hide this comment', 'Mark as unread', 'Permanently hide this comment']) {
      await expect(row.getByTitle(title, { exact: true }), title).toHaveCount(2);
    }

    await inPanel('Mark as unread').click();
    await expect.poll(async () => (await stored())?.readMessageCount).toBe(0);
    await inPanel('Mark as read').click();
    await expect.poll(async () => (await stored())?.readMessageCount).toBe(thread.replies + 1);

    await inPanel('Hide this comment').click();
    await expect.poll(async () => (await stored())?.status).toBe(CommentStatus.ARCHIVED);
    await inPanel('Unhide this comment').click();
    await expect.poll(async () => (await stored())?.status).toBe(CommentStatus.INBOX);

    await inPanel('Permanently hide this comment').click();
    await expect.poll(async () => (await stored())?.status).toBe(CommentStatus.MUTED);
    await inPanel('Permanently hidden — click to unhide').click();
    await expect.poll(async () => (await stored())?.status).toBe(CommentStatus.INBOX);
  });

  test('a suggestion can be starred, archived and muted like a comment, and shows its author', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const theirs = fixture.threads.suggestionOwnerInsert;
    const mine = fixture.threads.suggestionReviewerDelete;
    const page = reviewer.page;
    await openComments(reviewer, await trackFresh(reviewer, fixture.docId));
    const stored = () => dbSuggestion(reviewer, fixture.docId, theirs.suggestionId!);
    const row = threadRow(page, theirs.text);

    await row.getByTitle('Not starred', { exact: true }).click();
    await expect.poll(async () => (await stored())?.isStarred).toBe(true);
    // This suggestion is in the Inbox after a first sync.
    expect((await stored())?.status).toBe(CommentStatus.INBOX);
    await row.getByTitle('Hide this comment', { exact: true }).click();
    await expect.poll(async () => (await stored())?.status).toBe(CommentStatus.ARCHIVED);
    await row.getByTitle('Unhide this comment', { exact: true }).click();
    await expect.poll(async () => (await stored())?.status).toBe(CommentStatus.INBOX);
    await row.getByTitle('Permanently hide this comment').click();
    await expect.poll(async () => (await stored())?.status).toBe(CommentStatus.MUTED);
    await row.getByTitle('Permanently hidden — click to unhide').click();
    await expect.poll(async () => (await stored())?.status).toBe(CommentStatus.INBOX);

    // Expanded, each suggestion shows who made it: a name, not "Unknown author",
    // and not the same name for the two users.
    const authors: string[] = [];
    for (const thread of [theirs, mine]) {
      const panel = threadRow(page, thread.text);
      await expandThread(panel);
      await expect(panel.getByText('Reject', { exact: true })).toHaveCount(1);
      await expect(panel.getByText(/not loaded yet/)).toHaveCount(0);
      await expect(panel.getByText('Unknown author')).toHaveCount(0);
      // The author is the first name in the panel's message header.
      const author = panel.locator('tr').nth(1).locator('span.text-zinc-900').first();
      await expect(author).toHaveText(/\S/);
      authors.push((await author.innerText()).trim());
    }
    expect(authors[0]).not.toBe(authors[1]);
  });
});

test.describe('Thread panel on the scratch doc', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('a link in a comment opens in a new tab', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('link');
    const url = `https://example.com/${word}`;
    const page = reviewer.page;
    const commentId = await addComment(owner, `See ${url} for ${word}`);

    await gotoComments(page, await ensureTracked(reviewer, googleDocId));
    await refreshCommentsUntil(page, async () => !!(await dbThread(reviewer, googleDocId, commentId)));
    await showAllThreads(page);
    const row = threadRow(page, `for ${word}`);
    await expandThread(row);
    // Google may wrap the address in its own redirect. Find the link by its text.
    const link = row.locator('a', { hasText: url });
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute('href', new RegExp(word));
    // The link opens in a new tab. The docreview page keeps its filters and its place.
    await expect(link).toHaveAttribute('target', '_blank');
  });

  test('an edit that fails keeps the editor open with the edited text and shows the error', async ({ reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('fail');
    const page = reviewer.page;
    const commentId = await addComment(reviewer, `Reviewer comment ${word}`);

    await gotoComments(page, await ensureTracked(reviewer, googleDocId));
    await refreshCommentsUntil(page, async () => !!(await dbThread(reviewer, googleDocId, commentId)));
    await showAllThreads(page);
    const row = threadRow(page, `Reviewer comment ${word}`);
    await expandThread(row);
    await row.getByTitle('Edit or delete this comment').click();
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
    // While the editor is open the comment's own text is not on the page, so
    // find the thread by its editor from here on.
    const editing = page.locator('tbody', { has: page.locator('textarea:not([placeholder])') });
    const editor = editing.locator('textarea:not([placeholder])');
    await editor.fill(`Edited comment ${word}`);

    // The comment is deleted elsewhere before the edit is saved. The save can't succeed.
    await deleteDriveComment(reviewer.google, googleDocId, commentId);
    await editing.getByTitle('Save this edit').click();

    // The error is shown beside the editor's buttons.
    const error = editing.getByTitle('Save this edit').locator('..').locator('span.text-red-600');
    // Google answers an edit of a deleted comment with an unnamed error, not
    // "not found", so docreview shows its general failure message here and not
    // "This comment no longer exists in the document." Either one is a failure.
    await expect(error).toHaveText(/Failed to edit comment|no longer exists/, { timeout: 30_000 });
    await expect(editor).toBeVisible();
    await expect(editor).toHaveValue(`Edited comment ${word}`);
    await expect(editing.getByTitle('Save this edit')).toBeEnabled();
  });
});
