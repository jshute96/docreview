/**
 * What the extension adds to Google pages other than a document's own page:
 * its icons in the file list of Google Drive, and its link on the page Google
 * shows for a document the signed-in user has no access to.
 *
 * Nothing is written to Google's documents. The access test removes the
 * reviewer's share of the `scratch` doc through the Drive API and restores it.
 */

import type { ExtensionSession, SessionUser } from './fixtures';
import { getFixtureDoc } from '../shared/fixtures-file';
import { unshareDoc } from '../shared/google-docs-api';
import { restoreScratchShare } from '../shared/scratch';
import { ensureTracked, gotoComments } from '../shared/docreview-app';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, closeAfterTest, askExtension } from './fixtures';


test.describe('Extension in Google Drive', () => {
  test('a file in the list has a docreview icon that opens the file in docreview', async ({ docsPage, owner }) => {
    const fixture = getFixtureDoc('threads');
    const docId = await ensureTracked(owner, fixture.docId);
    // Search for the fixture files. The results show as a list or as a grid, depending on the account's setting.
    await docsPage.goto(`https://drive.google.com/drive/search?q=${encodeURIComponent('title:"Docreview fixture"')}`, { waitUntil: 'domcontentloaded' });
    const row = docsPage.locator(`[data-id="${fixture.docId}"]`).first();
    await row.waitFor({ timeout: 60_000 });
    const icons = docsPage.locator('.dr-link');
    await expect.poll(() => icons.count(), { message: 'the listed files have docreview icons', timeout: 30_000 }).toBeGreaterThan(1);
    // The fixture file has exactly one icon.
    const fileRow = docsPage.locator('tr[role="row"], [role="gridcell"]', { has: docsPage.locator(`[data-id="${fixture.docId}"]`) })
      .or(docsPage.locator(`[role="gridcell"][data-id="${fixture.docId}"]`)).first();
    const icon = fileRow.locator('.dr-link');
    await expect(icon).toHaveCount(1);
    await expect(icon).toHaveAttribute('title', 'Open in Docreview');

    // A click opens docreview's /open link for the file, which lands on its comments page.
    await docsPage.bringToFront();
    const [opened] = await Promise.all([
      docsPage.waitForEvent('popup', { timeout: 30_000 }), // the Drive page's own new tab
      icon.click(),
    ]);
    closeAfterTest(opened);
    await opened.waitForURL(`${TEST_BASE_URL}/comments/${docId}`, { timeout: 30_000 });
  });

  test('files listed after moving to another Drive view, with no page load, get icons too', async ({ docsPage }) => {
    await docsPage.goto('https://drive.google.com/drive/my-drive', { waitUntil: 'domcontentloaded' });
    const icons = docsPage.locator('.dr-link');
    await expect.poll(() => icons.count(), { message: 'My Drive files have docreview icons', timeout: 60_000 }).toBeGreaterThan(0);

    // Drive changes views inside the page. Mark the page, so a full load would show.
    await docsPage.evaluate(() => { (window as unknown as { drMark: boolean }).drMark = true; });
    await docsPage.locator('[role="treeitem"]:visible', { hasText: /^Recent$/ }).first().click();
    await docsPage.waitForURL(/\/drive\/recent/, { timeout: 30_000 });
    // The Recent view's own file list, rendered after the move, has icons.
    const recentRow = docsPage.locator('[role="main"] [data-id]:visible').first();
    await recentRow.waitFor({ timeout: 30_000 });
    // Count visible icons only: Drive can keep the previous view's rows in the page, hidden.
    await expect.poll(() => docsPage.locator('[role="main"] .dr-link:visible').count(),
      { message: 'the Recent files have docreview icons', timeout: 30_000 }).toBeGreaterThan(0);
    expect(await docsPage.evaluate(() => (window as unknown as { drMark?: boolean }).drMark)).toBe(true);
  });
});

test.describe('Extension on a "You need access" page', () => {
  const restoreShare = ({ owner, reviewerBrowser }: { owner: SessionUser; reviewerBrowser: ExtensionSession }) => (
    restoreScratchShare(owner, reviewerBrowser.user)
  );
  test.beforeEach(restoreShare);
  test.afterEach(restoreShare);

  test('a doc the user has no access to gets an "Add in Docreview" link with the doc and a note filled in', async ({ owner, reviewerBrowser }) => {
    const fixture = getFixtureDoc('scratch');
    const { docsPage, user: reviewer } = reviewerBrowser;
    expect(await unshareDoc(owner.google, fixture.docId, reviewer.email)).toBe(true);

    const docUrl = `https://docs.google.com/document/d/${fixture.docId}/edit`;
    // Leave the doc first if the tab has it open: an open doc that loses its
    // share shows a "Your access has expired" dialog, not the page under test.
    // Google can also still serve the doc for a moment after the share is gone,
    // so load it again until the access page comes up.
    const needAccess = docsPage.getByRole('heading', { name: 'You need access' });
    await expect(async () => {
      await docsPage.goto('about:blank');
      await docsPage.goto(docUrl, { waitUntil: 'domcontentloaded' });
      await expect(needAccess).toBeVisible({ timeout: 10_000 });
    }).toPass({ intervals: [3000], timeout: 60_000 });
    const link = docsPage.locator('#dr-access-denied a');
    await expect(link).toHaveText('Add in Docreview', { timeout: 30_000 });
    await expect(docsPage.locator('#dr-access-denied')).toHaveCount(1);

    // The link goes to docreview's Add page for this doc, with a dated note.
    const href = new URL((await link.getAttribute('href'))!);
    expect(`${href.origin}${href.pathname}`).toBe(`${TEST_BASE_URL}/add`);
    expect(href.searchParams.get('doc')).toContain(fixture.docId);
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    expect(href.searchParams.get('notes')).toBe(`You requested access on ${today}.`);
    // It sits before the "Request access" button.
    const order = await docsPage.evaluate(() => {
      const bar = document.getElementById('dr-access-denied')!;
      const button = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Request access');
      return button ? !!(bar.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING) : 'no "Request access" button';
    });
    expect(order).toBe(true);
  });
});

test.describe('Extension outside Google', () => {
  // The content scripts run only on Google's pages (and the docreview bridge on docreview's).
  test('a docreview page gets no docreview badge or icons', async ({ appPage, owner }) => {
    await gotoComments(appPage, await ensureTracked(owner, getFixtureDoc('threads').docId));
    // The extension is active on this page: its bridge script answers.
    expect(await askExtension<{ version?: number }>(appPage, { type: 'ping' })).toMatchObject({ version: expect.any(Number) });
    await expect(appPage.locator('#dr-badge, .dr-link, .dr-gmail-bar')).toHaveCount(0);
  });
});
