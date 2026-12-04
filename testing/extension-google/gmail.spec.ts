/**
 * The extension in Gmail: on a Google Docs notification email, the "Open in
 * Docreview" bar it adds above each message and the toolbar button both open
 * the email's doc in docreview. Elsewhere in Gmail, the toolbar button shows
 * that the page isn't a document.
 *
 * Uses the notification emails Google sends the owner about the `scratch`
 * fixture doc when another user comments on it, which the two-user tests
 * produce (see README.md), and one about the `rich` fixture doc. Nothing is
 * written to Google.
 */

import type { Page } from '@playwright/test';
import { scratchDocId } from '../shared/scratch';
import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked } from '../shared/docreview-app';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, clickToolbar, nextNewTab, markDocument, expectNotReloaded } from './fixtures';

/** Open the newest notification email about the scratch doc, by way of a Gmail search. */
async function openScratchNotification(page: Page): Promise<void> {
  await openNotification(page, 'scratch');
}

/** Open the newest notification email about a fixture doc, by way of a Gmail search. */
async function openNotification(page: Page, fixture: 'scratch' | 'rich'): Promise<void> {
  const query = encodeURIComponent(`from:comments-noreply@docs.google.com subject:"${getFixtureDoc(fixture).title}"`);
  await page.goto(`https://mail.google.com/mail/u/0/#search/${query}`, { waitUntil: 'domcontentloaded' });
  // Gmail keeps the inbox's rows in the page too, so take the search results' own list.
  const row = page.locator('[role="main"] tr.zA:visible').first();
  await expect(row, `a notification email about the ${fixture} doc is in the owner's Gmail (see README.md)`)
    .toBeVisible({ timeout: 60_000 });
  await row.click();
  await page.locator('[data-message-id]').first().waitFor({ timeout: 30_000 });
}

test.describe('Extension in Gmail', () => {
  test('a notification email gets an "Open in Docreview" bar that opens its doc', async ({ docsPage, owner }) => {
    const docId = await ensureTracked(owner, scratchDocId());
    await openScratchNotification(docsPage);

    // Each message of the thread gets one bar.
    const messages = docsPage.locator('[data-message-id]');
    const bars = docsPage.locator('.dr-gmail-bar');
    await expect.poll(async () => (await bars.count()) > 0 && (await bars.count()) === (await messages.count()),
      { message: 'each message has one bar', timeout: 30_000 }).toBe(true);

    // The link reads the doc from the email when clicked, and opens its comments page.
    const opened = await nextNewTab(docsPage, () => bars.last().getByText('Docreview').click());
    await opened.waitForURL(`${TEST_BASE_URL}/comments/${docId}`, { timeout: 30_000 });
  });

  test('the toolbar button on a notification email opens its doc', async ({ docsPage, owner }) => {
    const docId = await ensureTracked(owner, scratchDocId());
    await openScratchNotification(docsPage);
    const opened = await nextNewTab(docsPage, () => clickToolbar(docsPage));
    await opened.waitForURL(`${TEST_BASE_URL}/comments/${docId}`, { timeout: 30_000 });
  });

  test('a notification email loaded directly, not reached from the inbox, still gets the bar', async ({ docsPage }) => {
    await openScratchNotification(docsPage);
    await docsPage.reload({ waitUntil: 'domcontentloaded' });
    await docsPage.locator('[data-message-id]').first().waitFor({ timeout: 60_000 });
    await expect(docsPage.locator('.dr-gmail-bar').first()).toBeVisible({ timeout: 30_000 });
  });

  test('the toolbar button on the inbox, with no email open, shows that the page is not a document', async ({ docsPage }) => {
    // A fresh load: going to #inbox from an open email changes only the URL's
    // hash, and Gmail can keep that email in the page, doc link and all.
    await docsPage.goto('https://mail.google.com/mail/u/0/#inbox', { waitUntil: 'domcontentloaded' });
    await docsPage.reload({ waitUntil: 'domcontentloaded' });
    await docsPage.locator('[role="main"] tr.zA').first().waitFor({ timeout: 60_000 });
    await expect(docsPage.locator('[data-message-id]')).toHaveCount(0);
    const [dialog] = await Promise.all([
      docsPage.waitForEvent('dialog', { timeout: 15_000 }),
      clickToolbar(docsPage),
    ]);
    expect(dialog.message()).toBe('Page is not a document supported in Docreview');
    await dialog.accept();
  });

  // Gmail swaps one email's content for another's without loading the page,
  // so the bar's link has to read the doc from the email shown when clicked.
  test('after moving to an email about another doc, the bar opens that doc', async ({ docsPage, owner }) => {
    const richId = await ensureTracked(owner, getFixtureDoc('rich').docId);
    await openScratchNotification(docsPage);
    await expect(docsPage.locator('.dr-gmail-bar').first()).toBeVisible({ timeout: 30_000 });
    await markDocument(docsPage);

    await openNotification(docsPage, 'rich');
    const bar = docsPage.locator('.dr-gmail-bar:visible').last();
    await expect(bar).toBeVisible({ timeout: 30_000 });
    const opened = await nextNewTab(docsPage, () => bar.getByText('Docreview').click());
    await opened.waitForURL(`${TEST_BASE_URL}/comments/${richId}`, { timeout: 30_000 });
    await expectNotReloaded(docsPage);
  });
});
