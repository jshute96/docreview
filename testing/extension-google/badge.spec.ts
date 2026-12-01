/**
 * The docreview badge the extension adds to a Google Doc's titlebar: clicking
 * it opens the doc in docreview. Uses the `tabs` fixture doc. Nothing is
 * written to Google; the test removes and restores the owner's docreview
 * record of the doc.
 */

import type { Page } from '@playwright/test';
import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked } from '../shared/docreview-app';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, openGoogleDoc, type ExtensionSession } from './fixtures';

/** Click the titlebar badge and return the browser tab it opens. */
async function clickBadge(session: ExtensionSession, docsPage: Page): Promise<Page> {
  await docsPage.bringToFront();
  const [opened] = await Promise.all([
    session.context.waitForEvent('page'),
    docsPage.locator('#dr-badge .dr-link').click(),
  ]);
  return opened;
}

test.describe('Titlebar badge', () => {
  // The test leaves the doc untracked for a while. Track it again whatever happens.
  test.afterEach(async ({ owner }) => {
    await ensureTracked(owner, getFixtureDoc('tabs').docId);
  });

  test('opens the comments page for a tracked doc and the Add page for one that is not', async ({ docsPage, owner, session }) => {
    const fixture = getFixtureDoc('tabs');
    const docId = await ensureTracked(owner, fixture.docId);
    await openGoogleDoc(docsPage, fixture.docId);

    // Tracked: docreview's /open route sends the new tab to the comments page.
    const comments = await clickBadge(session, docsPage);
    await comments.waitForURL(`${TEST_BASE_URL}/comments/${docId}`, { timeout: 30_000 });
    await comments.close();

    // Not tracked: the same click lands on the Add page, with the doc filled in.
    const removed = await owner.api.delete(`${TEST_BASE_URL}/api/docs/${docId}`);
    expect(removed.ok()).toBe(true);
    const add = await clickBadge(session, docsPage);
    await add.waitForURL(/\/add\?/, { timeout: 30_000 });
    await expect(add.getByPlaceholder('URL or doc ID')).toHaveValue(new RegExp(fixture.docId));
    await add.close();
  });
});
