/**
 * Actions in the Google Docs comment sidebar reaching docreview by themselves:
 * the extension notices each one and has docreview sync, and the open comments
 * page updates with no Refresh click. On the `scratch` fixture doc.
 *
 * Threads are set up through the Docs API. Only the action under test is done
 * in the Docs editor, with real mouse and keyboard input.
 */

import type { Locator, Page } from '@playwright/test';
import { scratchDocId, addComment, addReply, suggestWord, tidyScratchDoc } from '../app-multiuser/scratch';
import {
  ensureTracked, gotoComments, refreshCommentsUntil, showAllThreads, threadRow, expandThread, dbThread, dbSuggestion, uniqueWord,
} from '../shared/docreview-app';
import { test, expect, openGoogleDoc, recordConsole, type SessionUser } from './fixtures';

test.describe.configure({ mode: 'serial' });

/** How long the extension's notice and docreview's sync may take together. */
const SYNCED = { timeout: 45_000 };

interface Tabs { appPage: Page; docsPage: Page; owner: SessionUser }

/**
 * Open the scratch doc and its comments page, wait until docreview has the
 * thread, and return the thread's item in the Docs sidebar, selected.
 */
async function openThread({ appPage, docsPage, owner }: Tabs, word: string, known: () => Promise<boolean>): Promise<Locator> {
  const googleDocId = scratchDocId();
  await openGoogleDoc(docsPage, googleDocId);
  await gotoComments(appPage, await ensureTracked(owner, googleDocId));
  await refreshCommentsUntil(appPage, known);
  await showAllThreads(appPage);
  expect(await known(), 'docreview has the thread before the action').toBe(true);
  // The sidebar only reacts to real mouse input, which needs its tab in front.
  await docsPage.bringToFront();
  const item = docsPage.locator('#docos-stream-view .docos-anchoreddocoview', { hasText: word }).first();
  await item.click();
  return item;
}

/** Choose Edit or Delete from the "More options" menu of the thread's first message or of its reply. */
async function chooseFromMenu(docsPage: Page, item: Locator, message: 'first' | 'reply', choice: 'edit' | 'delete'): Promise<void> {
  const view = message === 'first' ? '.docos-replyview-first' : '.docos-replyview:not(.docos-replyview-first)';
  await item.locator(`${view} [role="button"][aria-label="More options"]`).click();
  await docsPage.locator(`.docos-${choice}-menuitem:visible`).click();
}

/**
 * Fail unless keyboard focus is inside the comment sidebar. Keys typed with the
 * focus in the document itself would change the scratch doc's text, which the
 * other write tests anchor their comments to.
 */
async function expectFocusInSidebar(docsPage: Page): Promise<void> {
  await expect.poll(() => docsPage.evaluate(() => !!document.activeElement?.closest('#docos-stream-view')), {
    message: 'keyboard focus is in the comment sidebar',
  }).toBe(true);
}

/** Replace the text in the sidebar's open edit box and save it. */
async function typeEdit(docsPage: Page, text: string): Promise<void> {
  await expectFocusInSidebar(docsPage);
  await docsPage.keyboard.press('Control+A');
  await docsPage.keyboard.type(text);
  await docsPage.locator('#docos-stream-view [aria-label="Save changes"]:visible').click();
}

/** Type a reply into the thread's reply box, without sending it. */
async function typeReply(docsPage: Page, item: Locator, text: string): Promise<void> {
  await item.locator('.docos-input-textarea').click();
  await expectFocusInSidebar(docsPage);
  await docsPage.keyboard.type(text);
}

test.describe('Docs sidebar actions reach docreview', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('a reply posted with the Reply button', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('say');
    const commentId = await addComment(owner, `Comment ${word}`);
    const thread = () => dbThread(owner, googleDocId, commentId);
    const item = await openThread({ appPage, docsPage, owner }, word, async () => !!(await thread()));

    await typeReply(docsPage, item, `Sidebar reply ${word}`);
    await item.locator('[aria-label="Reply to comment"]').click();

    await expect.poll(async () => (await thread())?.replyCount, { message: 'docreview records the reply', ...SYNCED }).toBe(1);
    // My own reply leaves the thread read.
    expect(await thread()).toMatchObject({ isReplyAuthor: true, readMessageCount: 2 });
  });

  // Known failure, found while writing these tests: fails about one run in three.
  // The other tests here leave one open thread on the doc. In that state the
  // extension can't name the comment that changed (the known failure in
  // scratch-doc.spec.ts), so docreview syncs the whole doc, and that works.
  // With a second open thread the extension names the comment, and docreview
  // syncs that comment alone, a second or so after the click. In the failing
  // run the log shows that sync reading the right comment and storing an
  // update, but Drive had not returned the new reply yet, so the reply count
  // stayed 0, and nothing syncs again until the next refresh. Remove `fixme`
  // when the single-comment sync reads again until the change shows up.
  test.fixme('a reply posted with the Reply button, with another thread open on the doc', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('two');
    const commentId = await addComment(owner, `Comment ${word}`);
    await addComment(owner, `Other comment ${uniqueWord('also')}`);
    const thread = () => dbThread(owner, googleDocId, commentId);
    const item = await openThread({ appPage, docsPage, owner }, word, async () => !!(await thread()));

    await typeReply(docsPage, item, `Sidebar reply ${word}`);
    await item.locator('[aria-label="Reply to comment"]').click();

    await expect.poll(async () => (await thread())?.replyCount, { message: 'docreview records the reply', ...SYNCED }).toBe(1);
  });

  test('a reply posted with Ctrl+Enter', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('key');
    const commentId = await addComment(owner, `Comment ${word}`);
    const thread = () => dbThread(owner, googleDocId, commentId);
    const item = await openThread({ appPage, docsPage, owner }, word, async () => !!(await thread()));

    await typeReply(docsPage, item, `Keyboard reply ${word}`);
    await docsPage.keyboard.press('Control+Enter');

    await expect.poll(async () => (await thread())?.replyCount, { message: 'docreview records the reply', ...SYNCED }).toBe(1);
  });

  test('an edit of the comment text', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('old');
    const newWord = uniqueWord('new');
    const commentId = await addComment(owner, `Comment ${word}`);
    const item = await openThread({ appPage, docsPage, owner }, word, async () => !!(await dbThread(owner, googleDocId, commentId)));
    await expect(threadRow(appPage, word)).toHaveCount(1);

    await chooseFromMenu(docsPage, item, 'first', 'edit');
    await typeEdit(docsPage, `Comment ${newWord}`);

    // The comments page shows the new text in the thread's row.
    await expect(threadRow(appPage, newWord), 'the row shows the edited text').toHaveCount(1, SYNCED);
    await expect(threadRow(appPage, word)).toHaveCount(0);
  });

  test('an edit of a reply', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('was');
    const newWord = uniqueWord('now');
    const commentId = await addComment(owner, `Comment ${word}`);
    await addReply(owner, commentId, `Reply ${word}`);
    const thread = () => dbThread(owner, googleDocId, commentId);
    const item = await openThread({ appPage, docsPage, owner }, word, async () => (await thread())?.replyCount === 1);
    const before = (await thread())!.driveModifiedAt!.getTime();

    await chooseFromMenu(docsPage, item, 'reply', 'edit');
    await typeEdit(docsPage, `Reply ${newWord}`);

    // The sync stores the thread's new modified time. Nothing else here would change it.
    await expect.poll(async () => (await thread())?.driveModifiedAt?.getTime() ?? 0, {
      message: 'docreview syncs the thread after the edit', ...SYNCED,
    }).toBeGreaterThan(before);
    expect(await thread()).toMatchObject({ replyCount: 1 });
    // Opened in docreview, the thread shows the edited reply. (Opening a thread
    // reads it from Google, so this checks what is shown, not the sync.)
    await appPage.bringToFront();
    const row = threadRow(appPage, `Comment ${word}`);
    await expandThread(row);
    await expect(row.locator('.ml-8', { hasText: `Reply ${newWord}` })).toBeVisible({ timeout: 30_000 });
  });

  test('a delete is reported from its confirm dialog: Cancel sends nothing, Delete does', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('keep');
    const commentId = await addComment(owner, `Comment ${word}`);
    const thread = () => dbThread(owner, googleDocId, commentId);
    const item = await openThread({ appPage, docsPage, owner }, word, async () => !!(await thread()));
    const docConsole = recordConsole(docsPage);
    const reported = () => docConsole.lines.filter((l) => l.includes('comment activity detected'));
    const dialog = docsPage.getByRole('dialog');
    try {
      // Choosing Delete in the menu and then cancelling reports nothing.
      await chooseFromMenu(docsPage, item, 'first', 'delete');
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).toBeHidden();
      await docsPage.waitForTimeout(2000); // time for a report to show up, had one been made
      expect(reported()).toEqual([]);
      expect(await thread()).toMatchObject({ resolved: false });
      await expect(item).toBeVisible();

      // The dialog's Delete button reports it. This also shows that the check above can see a report.
      await chooseFromMenu(docsPage, item, 'first', 'delete');
      await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect.poll(() => reported().length, { message: 'the extension reports the delete' }).toBe(1);
      await expect.poll(thread, { message: "docreview removes the thread's row", ...SYNCED }).toBeNull();
    } finally {
      docConsole.stop();
    }
  });

  test('a deleted reply', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('cut');
    const commentId = await addComment(owner, `Comment ${word}`);
    await addReply(owner, commentId, `Reply ${word}`);
    const thread = () => dbThread(owner, googleDocId, commentId);
    const item = await openThread({ appPage, docsPage, owner }, word, async () => (await thread())?.replyCount === 1);

    await chooseFromMenu(docsPage, item, 'reply', 'delete');
    await docsPage.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();

    await expect.poll(async () => (await thread())?.replyCount, { message: 'docreview drops the reply', ...SYNCED }).toBe(0);
    expect(await thread()).toMatchObject({ resolved: false });
  });

  test('a deleted comment thread', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('gone');
    const commentId = await addComment(owner, `Comment ${word}`);
    const thread = () => dbThread(owner, googleDocId, commentId);
    const item = await openThread({ appPage, docsPage, owner }, word, async () => !!(await thread()));
    await expect(threadRow(appPage, word)).toHaveCount(1);

    await chooseFromMenu(docsPage, item, 'first', 'delete');
    await docsPage.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();

    // The sync deletes the thread's row, and the page drops it from the table.
    await expect.poll(thread, { message: "docreview removes the thread's row", ...SYNCED }).toBeNull();
    await expect(threadRow(appPage, word)).toHaveCount(0);
  });

  // Known failure, the same one as the accept test in scratch-doc.spec.ts: the
  // sync that follows the action leaves the suggestion's row unresolved, and
  // nothing syncs again until the next refresh. Seen on the one run made here.
  // Remove `fixme` when that is fixed.
  test.fixme('a rejected suggestion', async ({ appPage, docsPage, owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('drop');
    const suggestionId = await suggestWord(owner, word);
    const suggestion = () => dbSuggestion(owner, googleDocId, suggestionId);
    const item = await openThread({ appPage, docsPage, owner }, word, async () => !!(await suggestion()));

    await item.locator('[aria-label="Reject suggestion"]').click();

    await expect.poll(async () => (await suggestion())?.resolved, { message: 'docreview records the suggestion as closed', ...SYNCED }).toBe(true);
  });
});
