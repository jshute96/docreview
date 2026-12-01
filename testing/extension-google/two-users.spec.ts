/**
 * The extension with both test users signed in, each in a browser of their
 * own: the owner's (as in the other specs) and the reviewer's, started with
 * `testing/open-browser-with-extension.sh --user 2`.
 *
 * The first test reads the `threads` fixture doc. The second one writes to the
 * `scratch` doc: the reviewer acts in the Docs editor, and the test checks how
 * each user's docreview page learns of it.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { scratchDocId, addComment, tidyScratchDoc, returnToInbox } from '../app-multiuser/scratch';
import {
  ensureTracked, gotoComments, refreshCommentsUntil, showAllThreads, threadRow, dbThread, uniqueWord,
} from '../shared/docreview-app';
import { test, expect, openGoogleDoc, ensureGoogleDocOpen, recordConsole } from './fixtures';

test.describe.configure({ mode: 'serial' });

/** A complete thread-info result logged by docreview: a count, and no items dropped. */
const THREAD_INFO = /^\[extension\] getThreadInfo: (\d+) items(?!.*dropped)/;

test.describe('Extension with two signed-in users', () => {
  test('a commenter\'s docreview reads thread state from their own doc tab', async ({ reviewerBrowser }) => {
    const { appPage, docsPage, user: reviewer } = reviewerBrowser;
    const fixture = getFixtureDoc('threads');
    expect(fixture.reviewerRole).toBe('commenter');
    await ensureGoogleDocOpen(docsPage, fixture.docId);
    const docId = await ensureTracked(reviewer, fixture.docId);

    const appConsole = recordConsole(appPage);
    await gotoComments(appPage, docId);
    await expect.poll(() => appConsole.lines.some((l) => THREAD_INFO.test(l)), {
      message: 'docreview logs a complete thread-info result from the extension',
      timeout: 30_000,
    }).toBe(true);
    appConsole.stop();

    const items = Number(appConsole.lines.find((l) => THREAD_INFO.test(l))!.match(THREAD_INFO)![1]);
    const openThreads = Object.values(fixture.threads).filter((t) => t.status === 'open').length;
    expect(items).toBeGreaterThanOrEqual(openThreads);
  });

  test.describe('on the scratch doc', () => {
    test.afterEach(async ({ owner, reviewerBrowser }) => {
      try {
        await tidyScratchDoc(owner);
      } finally {
        await returnToInbox(reviewerBrowser.user);
      }
    });

    test('a commenter resolving the owner\'s comment in the Docs sidebar reaches their own docreview at once, and the owner\'s on refresh', async ({ appPage, docsPage, owner, reviewerBrowser }) => {
      const reviewer = reviewerBrowser.user;
      const googleDocId = scratchDocId();
      const word = uniqueWord('pair');
      const commentId = await addComment(owner, `Owner comment ${word}`);

      // Both users have the doc open, and its comments page in docreview.
      for (const { pages, user } of [
        { pages: { docsPage, appPage }, user: owner },
        { pages: reviewerBrowser, user: reviewer },
      ]) {
        await openGoogleDoc(pages.docsPage, googleDocId);
        await gotoComments(pages.appPage, await ensureTracked(user, googleDocId));
        await refreshCommentsUntil(pages.appPage, async () => !!(await dbThread(user, googleDocId, commentId)));
        await showAllThreads(pages.appPage);
        expect(await dbThread(user, googleDocId, commentId)).toMatchObject({ resolved: false });
      }

      // The reviewer resolves the comment in the Docs editor. The sidebar only
      // reacts to real mouse input, which needs its tab in front.
      await reviewerBrowser.docsPage.bringToFront();
      const item = reviewerBrowser.docsPage.locator('#docos-stream-view .docos-anchoreddocoview', { hasText: word }).first();
      await item.click();
      await item.locator('[aria-label="Mark as resolved and hide discussion"]').click();

      // The reviewer's extension notices the action and has docreview sync.
      await expect.poll(async () => (await dbThread(reviewer, googleDocId, commentId))?.resolved, {
        message: "the reviewer's docreview records the comment as resolved", timeout: 45_000,
      }).toBe(true);
      await expect(threadRow(reviewerBrowser.appPage, word).getByTitle('This comment has been resolved').first()).toBeVisible({ timeout: 15_000 });
      expect(await dbThread(reviewer, googleDocId, commentId)).toMatchObject({ isReplyAuthor: true });

      // The extension reports only what its own user does in the editor, so the
      // owner's docreview learns of the resolve from its next refresh, although
      // the owner has the doc open too.
      expect(await dbThread(owner, googleDocId, commentId)).toMatchObject({ resolved: false });
      await refreshCommentsUntil(appPage, async () => (await dbThread(owner, googleDocId, commentId))?.resolved === true);
      expect(await dbThread(owner, googleDocId, commentId)).toMatchObject({ resolved: true, isThreadAuthor: true });
      await expect(threadRow(appPage, word).getByTitle('This comment has been resolved').first()).toBeVisible();
    });
  });
});
