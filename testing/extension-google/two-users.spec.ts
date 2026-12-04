/**
 * The extension with both test users signed in, each in a browser of their
 * own: the owner's (as in the other specs) and the reviewer's, started with
 * `testing/open-browser-with-extension.sh --user 2`.
 *
 * The first test reads the `threads` fixture doc through the extension. The second one writes to the
 * `scratch` doc: the reviewer acts in the Docs editor, and the test checks how
 * each user's docreview page learns of it.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { scratchDocId, addComment, tidyScratchDoc, returnToInbox } from '../shared/scratch';
import {
  ensureTracked, gotoComments, refreshCommentsUntil, showAllThreads, threadRow, dbThread, uniqueWord,
} from '../shared/docreview-app';
import { test, expect, openGoogleDoc, ensureGoogleDocOpen, askExtension, sidebarThread } from './fixtures';

test.describe.configure({ mode: 'serial' });

test.describe('Extension with two signed-in users', () => {
  // The comments page asks for this only on Sheets and Slides; on a Doc, it
  // gets the same state from the Docs API. The extension still answers for a
  // Doc, here asked directly through the page bridge.
  test('the extension lists a commenter\'s threads from their own doc tab', async ({ reviewerBrowser }) => {
    const { appPage, docsPage, user: reviewer } = reviewerBrowser;
    const fixture = getFixtureDoc('threads');
    expect(fixture.reviewerRole).toBe('commenter');
    await ensureGoogleDocOpen(docsPage, fixture.docId);
    await gotoComments(appPage, await ensureTracked(reviewer, fixture.docId));

    type Scrape = { success: boolean; comments?: unknown[]; suggestions?: unknown[]; missingIdCount?: number; error?: string };
    const openThreads = Object.values(fixture.threads).filter((t) => t.status === 'open').length;
    await expect.poll(async () => {
      const r = await askExtension<Scrape>(appPage, { type: 'getCommentsAndSuggestions', docId: fixture.docId });
      if (!r.success) return `not available: ${r.error}`;
      if (r.missingIdCount) return `${r.missingIdCount} items without an ID`;
      return (r.comments?.length ?? 0) + (r.suggestions?.length ?? 0) >= openThreads ? 'complete' : 'too few items';
    }, { message: 'the extension lists the doc\'s threads', intervals: [2000], timeout: 45_000 }).toBe('complete');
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
      const item = sidebarThread(reviewerBrowser.docsPage, word);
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
