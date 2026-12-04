/**
 * The extension's toolbar button on Google pages: on a Doc, Sheet or Slides
 * file it opens that file in docreview, and on a Drive file list it shows that
 * the page isn't a document. Playwright can't click the toolbar, so the tests
 * call the button's handler in the extension's service worker (`clickToolbar`).
 * Uses the `tabs`, `sheet` and `slides` fixture files; nothing is written to Google.
 * The button on a Gmail notification email is in gmail.spec.ts.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked } from '../shared/docreview-app';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, openGoogleDoc, openGoogleFile, clickToolbar, nextNewTab } from './fixtures';

test.describe('Toolbar button', () => {
  test('on a Google Doc, opens its comments page', async ({ docsPage, owner }) => {
    const fixture = getFixtureDoc('tabs');
    const docId = await ensureTracked(owner, fixture.docId);
    await openGoogleDoc(docsPage, fixture.docId);
    const opened = await nextNewTab(docsPage, () => clickToolbar(docsPage));
    await opened.waitForURL(`${TEST_BASE_URL}/comments/${docId}`, { timeout: 30_000 });
  });

  for (const { name, kind } of [
    { name: 'sheet', kind: 'spreadsheets' },
    { name: 'slides', kind: 'presentation' },
  ] as const) {
    test(`on a Google ${name === 'sheet' ? 'Sheet' : 'Slides file'}, opens its comments page`, async ({ docsPage, owner }) => {
      const fixture = getFixtureDoc(name);
      const docId = await ensureTracked(owner, fixture.docId);
      await openGoogleFile(docsPage, kind, fixture.docId);
      const opened = await nextNewTab(docsPage, () => clickToolbar(docsPage));
      await opened.waitForURL(`${TEST_BASE_URL}/comments/${docId}`, { timeout: 30_000 });
    });
  }

  test('on a Drive file list, shows that the page is not a document', async ({ docsPage }) => {
    await docsPage.goto('https://drive.google.com/drive/recent', { waitUntil: 'domcontentloaded' });
    const [dialog] = await Promise.all([
      docsPage.waitForEvent('dialog', { timeout: 15_000 }),
      clickToolbar(docsPage),
    ]);
    expect(dialog.message()).toBe('Page is not a document supported in Docreview');
    await dialog.accept();
  });
});
