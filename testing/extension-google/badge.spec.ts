/**
 * The docreview badge the extension adds to a Google Doc's titlebar: clicking
 * it opens the doc in docreview. Uses the `tabs`, `sheet` and `slides` fixture
 * files. Nothing is written to Google. The first test removes and restores the
 * owner's docreview record of the doc.
 */

import type { Page } from '@playwright/test';
import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked, showAllThreads, threadRow } from '../shared/docreview-app';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, openGoogleDoc, openGoogleFile } from './fixtures';

/** Browser tabs the badge opened, closed after each test so none is left in the attached browser. */
const openedTabs: Page[] = [];

/** Click the titlebar badge and return the browser tab it opens. */
async function clickBadge(docsPage: Page): Promise<Page> {
  await docsPage.bringToFront();
  // The Docs page's own popup event, so another new tab in the browser can't be mistaken for it.
  const [opened] = await Promise.all([
    docsPage.waitForEvent('popup'),
    docsPage.locator('#dr-badge .dr-link').click(),
  ]);
  openedTabs.push(opened);
  return opened;
}

test.describe('Titlebar badge', () => {
  // The first test leaves the doc untracked for a while. Track it again whatever happens.
  test.afterEach(async ({ owner }) => {
    for (const tab of openedTabs.splice(0)) await tab.close().catch(() => { /* already closed */ });
    await ensureTracked(owner, getFixtureDoc('tabs').docId);
  });

  test('opens the comments page for a tracked doc and the Add page for one that is not', async ({ docsPage, owner }) => {
    const fixture = getFixtureDoc('tabs');
    const docId = await ensureTracked(owner, fixture.docId);
    await openGoogleDoc(docsPage, fixture.docId);

    // Tracked: docreview's /open route sends the new tab to the comments page.
    // Wait for the page's own thread request too: it shows the comments page
    // really loaded, and it is done before the record is removed below.
    const threadsLoaded = docsPage.context().waitForEvent('response', {
      predicate: (r) => new URL(r.url()).pathname === `/api/docs/${docId}/threads`, timeout: 60_000,
    });
    const comments = await clickBadge(docsPage);
    await comments.waitForURL(`${TEST_BASE_URL}/comments/${docId}`, { timeout: 30_000 });
    await threadsLoaded;
    await comments.close();

    // Not tracked: the same click lands on the Add page, with the doc filled in.
    const removed = await owner.api.delete(`${TEST_BASE_URL}/api/docs/${docId}`);
    expect(removed.ok()).toBe(true);
    const add = await clickBadge(docsPage);
    await add.waitForURL(/\/add\?/, { timeout: 30_000 });
    await expect(add.getByPlaceholder('URL or doc ID')).toHaveValue(new RegExp(fixture.docId));
    await add.close();
  });

  for (const { name, kind } of [
    { name: 'sheet', kind: 'spreadsheets' },
    { name: 'slides', kind: 'presentation' },
  ] as const) {
    test(`opens the comments page from a Google ${name === 'sheet' ? 'Sheet' : 'Slides file'}`, async ({ docsPage, owner }) => {
      const fixture = getFixtureDoc(name);
      const docId = await ensureTracked(owner, fixture.docId);
      await openGoogleFile(docsPage, kind, fixture.docId);

      const comments = await clickBadge(docsPage);
      await comments.waitForURL(`${TEST_BASE_URL}/comments/${docId}`, { timeout: 30_000 });
      // The comments page lists the file's comments.
      await showAllThreads(comments);
      await expect(threadRow(comments, fixture.threads.commentReviewerReplied.text)).toHaveCount(1, { timeout: 30_000 });
      await comments.close();
    });
  }
});
