/**
 * Comments on a Markdown file, on the `markdown` fixture file. The comments the
 * Docs editor shows on a Markdown file are readable only through the Docs API,
 * and no API can add or change them. So this test comments, replies and
 * resolves in the Docs editor, with real keyboard and mouse input, and checks
 * that docreview syncs each change and shows the thread read-only.
 *
 * Each run leaves one resolved comment in the file.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { listDocComments, GOOGLE_POLL } from '../shared/google-docs-api';
import { TEST_BASE_URL } from '../shared/test-env';
import {
  ensureTracked, gotoComments, refreshCommentsUntil, showAllThreads, threadRow, dbThread, uniqueWord,
} from '../shared/docreview-app';
import { test, expect, openGoogleDoc, sidebarThread } from './fixtures';

/** How long the extension's notice and docreview's sync may take together. */
const SYNCED = { timeout: 45_000 };

/** Whether keyboard focus is in a comment text box of the Docs tab. */
const focusInCommentBox = (): boolean => !!document.activeElement?.classList.contains('docos-input-textarea');

test('a comment made in the Docs editor reaches docreview, which shows it read-only', async ({ appPage, docsPage, owner }) => {
  const fixture = getFixtureDoc('markdown');
  const word = uniqueWord('md');
  await openGoogleDoc(docsPage, fixture.docId);
  await docsPage.bringToFront();

  // Select the last paragraph from the keyboard and comment on it.
  await docsPage.locator('.kix-appview-editor').click();
  await docsPage.keyboard.press('Control+End');
  await docsPage.keyboard.press('Shift+Home');
  await docsPage.keyboard.press('Control+Alt+m');
  // Keys typed with the focus in the document would change the file's text.
  await expect.poll(() => docsPage.evaluate(focusInCommentBox), { message: 'the new comment box has focus' }).toBe(true);
  await docsPage.keyboard.type(`Editor comment ${word}`);
  await docsPage.locator('[aria-label="Post Comment"]:visible').click();

  // Google gives the comment its ID. Find it through the Docs API.
  let commentId = '';
  await expect.poll(async () => {
    const found = (await listDocComments(owner.google, fixture.docId)).find((c) => c.headPost.content?.includes(word));
    commentId = found?.commentId ?? '';
    return commentId;
  }, { ...GOOGLE_POLL, message: 'the Docs API lists the new comment' }).not.toBe('');
  const thread = () => dbThread(owner, fixture.docId, commentId);

  const docId = await ensureTracked(owner, fixture.docId);
  await gotoComments(appPage, docId);
  await refreshCommentsUntil(appPage, async () => !!(await thread()));
  expect(await thread(), 'docreview records the comment').toMatchObject({ isThreadAuthor: true, resolved: false, replyCount: 0 });
  await showAllThreads(appPage);

  // The thread shows the comment, with no reply box or write actions, and says why.
  const row = threadRow(appPage, word);
  await expect(row).toHaveCount(1);
  await row.locator('tr').first().locator('td').first().click();
  await expect(row.getByText(/^Google doesn't allow apps to change comments on Markdown files\./)).toBeVisible();
  await expect(row.locator('textarea[placeholder="Reply..."]')).toHaveCount(0);
  await expect(row.getByRole('button', { name: /^(Resolve|Reopen|Reply)/ })).toHaveCount(0);
  // Open goes to the comment in the Docs editor.
  await expect(row.locator('a[title="Open the document at this comment"]').first())
    .toHaveAttribute('href', new RegExp(`docs\\.google\\.com/document/d/${fixture.docId}/.*disco=${commentId}`));
  // The write routes refuse the thread too.
  const reply = await owner.api.post(`${TEST_BASE_URL}/api/docs/${docId}/threads/reply`, {
    data: { commentId, content: 'Reply from the test' },
  });
  expect(reply.status(), 'the reply route refuses a Markdown comment').toBe(400);

  // A reply in the Docs sidebar reaches docreview by itself.
  await docsPage.bringToFront();
  const item = sidebarThread(docsPage, word);
  await item.click();
  await item.locator('.docos-input-textarea').click();
  await expect.poll(() => docsPage.evaluate(focusInCommentBox), { message: 'the reply box has focus' }).toBe(true);
  await docsPage.keyboard.type(`Editor reply ${word}`);
  await item.locator('[aria-label="Reply to comment"]').click();
  await expect.poll(async () => (await thread())?.replyCount, { message: 'docreview records the reply', ...SYNCED }).toBe(1);

  // So does resolving it.
  await item.getByRole('button', { name: /^Mark as resolved/ }).click();
  await expect.poll(async () => (await thread())?.resolved, { message: 'docreview records the resolve', ...SYNCED }).toBe(true);
  await expect(row.locator('span[title="This comment has been resolved"]'), 'the open comments page shows the thread resolved').toBeVisible(SYNCED);
});
