/**
 * The extension with a Google Sheet and a Slides file open, on the `sheet` and
 * `slides` fixture files: thread info for the comments page, navigation from a
 * thread's Open button, and a reply made in the file's comment list reaching
 * docreview.
 *
 * The first two tests of each kind write nothing to Google. The last one adds
 * a comment of its own through the Drive API and deletes it afterwards.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { addDriveComment } from '../shared/google-docs-api';
import { deleteUnrecordedComments } from '../app-multiuser/fixture-comments';
import {
  ensureTracked, gotoComments, refreshCommentsUntil, showAllThreads, threadRow, dbThread, uniqueWord,
} from '../shared/docreview-app';
import { test, expect, openGoogleFile, activeCommentId, recordConsole, waitForDocScrape } from './fixtures';

test.describe.configure({ mode: 'serial' });

/** A complete thread-info result logged by docreview: a count, and no items dropped. */
const THREAD_INFO = /^\[extension\] getThreadInfo: (\d+) items(?!.*dropped)/;

for (const { name, kind, label } of [
  { name: 'sheet', kind: 'spreadsheets', label: 'Google Sheet' },
  { name: 'slides', kind: 'presentation', label: 'Slides file' },
] as const) {
  test.describe(`Extension with a ${label} open`, () => {
    test('docreview reads thread state from the file\'s tab', async ({ appPage, docsPage, owner }) => {
      const fixture = getFixtureDoc(name);
      await openGoogleFile(docsPage, kind, fixture.docId);
      const docId = await ensureTracked(owner, fixture.docId);
      // Wait until the file's tab can list its comments. Asked too early, the
      // extension has nothing complete to give, as was seen once on Slides.
      await waitForDocScrape(docsPage);

      const appConsole = recordConsole(appPage);
      try {
        await gotoComments(appPage, docId);
        await expect.poll(() => appConsole.lines.some((l) => THREAD_INFO.test(l)), {
          message: 'docreview logs a complete thread-info result from the extension', timeout: 45_000,
        }).toBe(true);
      } finally {
        appConsole.stop();
      }
      const items = Number(appConsole.lines.find((l) => THREAD_INFO.test(l))!.match(THREAD_INFO)![1]);
      expect(items).toBeGreaterThanOrEqual(Object.keys(fixture.threads).length);
    });

    test('Open on a thread selects that comment in the file\'s tab, without a reload', async ({ appPage, docsPage, owner, session }) => {
      const fixture = getFixtureDoc(name);
      const thread = fixture.threads.commentOwnerOpen;
      await openGoogleFile(docsPage, kind, fixture.docId);
      await gotoComments(appPage, await ensureTracked(owner, fixture.docId));
      await showAllThreads(appPage);
      expect(await activeCommentId(docsPage)).not.toBe(thread.discoId);

      await docsPage.evaluate(() => { (window as unknown as { __drStillHere?: boolean }).__drStillHere = true; });
      const tabsBefore = session.context.pages().length;
      await appPage.bringToFront();
      await threadRow(appPage, thread.text).getByTitle('Open the document at this comment').click();

      await expect.poll(() => activeCommentId(docsPage), {
        message: "the comment is the selected one in the file's tab", timeout: 45_000,
      }).toBe(thread.discoId);
      expect(await docsPage.evaluate(() => (window as unknown as { __drStillHere?: boolean }).__drStillHere)).toBe(true);
      expect(session.context.pages().length).toBe(tabsBefore);
    });

    test.describe('writing', () => {
      test.afterEach(async ({ owner }) => { await deleteUnrecordedComments(owner.google, name, /^Owner comment pane/); });

      test('a reply posted in the file\'s comment list reaches docreview without a refresh', async ({ appPage, docsPage, owner }) => {
        const fixture = getFixtureDoc(name);
        const word = uniqueWord('pane');
        const commentId = await addDriveComment(owner.google, fixture.docId, `Owner comment ${word}`);
        const thread = () => dbThread(owner, fixture.docId, commentId);

        await openGoogleFile(docsPage, kind, fixture.docId);
        await gotoComments(appPage, await ensureTracked(owner, fixture.docId));
        await refreshCommentsUntil(appPage, async () => !!(await thread()));
        expect(await thread()).toMatchObject({ replyCount: 0 });

        // The comment has no place in the file, so it is only in the list of all
        // comments. The extension's page helper opens that list.
        await docsPage.bringToFront();
        await docsPage.evaluate(async () => {
          const helper = (window as unknown as { __docreviewDisco: { loadAllComments(): Promise<void>; openCommentsPane(): unknown } }).__docreviewDisco;
          await helper.loadAllComments();
          await helper.openCommentsPane();
        });
        const item = docsPage.locator('#docos-stream-view [role="listitem"]', { hasText: word }).first();
        await item.click();
        await item.locator('.docos-input-textarea').click();
        await expect.poll(() => docsPage.evaluate(() => !!document.activeElement?.closest('#docos-stream-view'))).toBe(true);
        await docsPage.keyboard.type(`Pane reply ${word}`);
        await item.locator('[aria-label="Reply to comment"]').click();

        await expect.poll(async () => (await thread())?.replyCount, {
          message: 'docreview records the reply', timeout: 45_000,
        }).toBe(1);
      });
    });
  });
}
