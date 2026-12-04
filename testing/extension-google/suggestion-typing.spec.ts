/**
 * Typing in Suggesting mode reaching docreview by itself: the extension sees
 * the suggestion's card appear, change and go away in the Docs sidebar, and
 * the open comments page shows each change with no Refresh click. Erasing or
 * undoing the typing deletes the suggestion; erasing the text a deletion
 * suggestion is on, in Editing mode, rejects it instead. On the `scratch`
 * fixture doc, with real keyboard input.
 */

import type { Page } from '@playwright/test';
import { scratchDocId, tidyScratchDoc } from '../shared/scratch';
import { getDoc, docText } from '../shared/google-docs-api';
import { ensureTracked, gotoComments, showAllThreads, threadRow, uniqueWord } from '../shared/docreview-app';
import { test, expect, openGoogleDoc, recordConsole, emulateFocus, type SessionUser } from './fixtures';

test.describe.configure({ mode: 'serial' });

/** How long Google's save, the extension's notice and docreview's sync may take together. */
const SYNCED = { timeout: 45_000 };

/** Switch the Docs editor between Suggesting and Editing mode from the keyboard. */
async function setMode(docsPage: Page, mode: 'Suggesting' | 'Editing'): Promise<void> {
  await docsPage.keyboard.press(mode === 'Suggesting' ? 'Control+Alt+Shift+X' : 'Control+Alt+Shift+Z');
  await expect(docsPage.locator('#docs-toolbar-mode-switcher')).toContainText(mode);
}

/**
 * Open the scratch doc fresh (so the editor's undo history holds only this
 * test's typing), and its comments page in the All view, which also lists
 * closed threads. Then click into the editor.
 */
async function openDocs(appPage: Page, docsPage: Page, owner: SessionUser): Promise<void> {
  await openGoogleDoc(docsPage, scratchDocId());
  await gotoComments(appPage, await ensureTracked(owner, scratchDocId()));
  await showAllThreads(appPage);
  // The extension ignores sidebar changes for its first 5 seconds on a page,
  // while Docs fills the sidebar in.
  await docsPage.waitForTimeout(5000);
  await emulateFocus(docsPage);
  await docsPage.locator('.kix-appview-editor').click({ position: { x: 300, y: 200 } });
}

/** Open the docs with `openDocs`, then type ` word` in Suggesting mode at the end of the doc and wait for docreview to show it. */
async function typeSuggestion(appPage: Page, docsPage: Page, owner: SessionUser, word: string): Promise<void> {
  await openDocs(appPage, docsPage, owner);
  await setMode(docsPage, 'Suggesting');
  await docsPage.keyboard.press('Control+End');
  await docsPage.keyboard.type(` ${word}`, { delay: 50 });
  await expect(threadRow(appPage, `Suggested add: ${word}`)).toHaveCount(1, SYNCED);
}

test.describe('Typing a suggestion in the Docs editor', () => {
  test.afterEach(async ({ owner, docsPage }) => {
    await setMode(docsPage, 'Editing').catch(() => {});
    await tidyScratchDoc(owner);
  });

  test('docreview follows the suggestion as it is typed, extended and erased', async ({ appPage, docsPage, owner }) => {
    const word = uniqueWord('typed');
    const docsConsole = recordConsole(docsPage);
    try {
      await typeSuggestion(appPage, docsPage, owner, word);
      expect(docsConsole.lines.some((l) => l.startsWith('[docreview] suggestion edit detected'))).toBe(true);
    } finally {
      docsConsole.stop();
    }

    // More typing extends it.
    await docsPage.keyboard.type(' more', { delay: 50 });
    await expect(threadRow(appPage, `Suggested add: ${word} more`)).toHaveCount(1, SYNCED);

    // Erasing that typing shrinks it back.
    for (let i = 0; i < ' more'.length; i++) await docsPage.keyboard.press('Backspace');
    await expect(threadRow(appPage, `Suggested add: ${word} more`)).toHaveCount(0, SYNCED);
    await expect(threadRow(appPage, `Suggested add: ${word}`)).toHaveCount(1);

    // Erasing the rest deletes the suggestion, so its row goes even from the All view.
    for (let i = 0; i < ` ${word}`.length; i++) await docsPage.keyboard.press('Backspace');
    await expect(threadRow(appPage, word)).toHaveCount(0, SYNCED);
  });

  test('undoing the typing deletes the suggestion from docreview', async ({ appPage, docsPage, owner }) => {
    const word = uniqueWord('undone');
    await typeSuggestion(appPage, docsPage, owner, word);

    await expect.poll(async () => {
      await docsPage.keyboard.press('Control+Z');
      return docText(await getDoc(owner.google, scratchDocId())).text.includes(word);
    }, { message: 'undo removes the typed text from the doc', intervals: [1000], timeout: 30_000 }).toBe(false);
    await expect(threadRow(appPage, word)).toHaveCount(0, SYNCED);
  });

  test('erasing the text a suggestion is on, in Editing mode, rejects the suggestion', async ({ appPage, docsPage, owner }) => {
    const word = uniqueWord('erased');
    await openDocs(appPage, docsPage, owner);

    // Plain text first, then a suggestion to delete it.
    await setMode(docsPage, 'Editing');
    await docsPage.keyboard.press('Control+End');
    await docsPage.keyboard.type(` ${word}`, { delay: 50 });
    await setMode(docsPage, 'Suggesting');
    for (let i = 0; i < word.length; i++) await docsPage.keyboard.press('Shift+ArrowLeft');
    await docsPage.keyboard.press('Backspace');
    await expect(threadRow(appPage, `Suggested delete: ${word}`)).toHaveCount(1, SYNCED);

    // Erasing that text in Editing mode.
    await setMode(docsPage, 'Editing');
    await docsPage.keyboard.press('Control+End');
    for (let i = 0; i < word.length; i++) await docsPage.keyboard.press('Shift+ArrowLeft');
    await docsPage.keyboard.press('Backspace');

    // The suggestion stays in Google's list as rejected, so docreview keeps its row, resolved.
    const row = threadRow(appPage, `Suggested delete: ${word}`);
    await expect(row.getByTitle('This suggestion has been resolved')).toHaveCount(1, SYNCED);
  });

  test('docreview picks up a second suggestion identical to an open one', async ({ appPage, docsPage, owner }) => {
    const word = uniqueWord('twice');
    await typeSuggestion(appPage, docsPage, owner, word);
    // Past the first suggestion's settle sync, so only the extension noticing
    // the second one can bring it in.
    await docsPage.waitForTimeout(6000);

    // The same text at the start of the doc is a separate suggestion with the same summary.
    await docsPage.keyboard.press('Control+Home');
    await docsPage.keyboard.type(` ${word}`, { delay: 50 });
    await expect(threadRow(appPage, `Suggested add: ${word}`)).toHaveCount(2, SYNCED);
  });
});
