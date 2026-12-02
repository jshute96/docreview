/**
 * Tests for the Chrome extension toolbar icon (browser action).
 *
 * Playwright can't click extension toolbar icons or evaluate in the service
 * worker's full scope. Instead, tests open the extension's options page for
 * chrome API access, and call chrome.runtime.sendMessage to invoke
 * handleToolbarClick in the background script via a _test:toolbarClick message.
 */

import { test, expect } from './fixtures';
import { TEST_BASE_URL } from '../shared/test-env';

test.describe('Extension toolbar icon', () => {
  test.beforeEach(async ({ extPage }) => {
    // Point the extension at the test server
    await extPage.evaluate(async (baseUrl) => {
      await chrome.storage.sync.set({ baseUrl });
    }, TEST_BASE_URL);
  });

  test('extension loads and service worker starts', async ({ background }) => {
    const url = background.url();
    expect(url).toContain('chrome-extension://');
  });

  test('blank page opens docreview', async ({ context, extPage }) => {
    const page = context.pages()[0] || await context.newPage();
    await page.goto('about:blank');

    // Get the tab ID for this page
    const tabId = await extPage.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t: chrome.tabs.Tab) => t.url === 'about:blank' || !t.url);
      return tab?.id;
    });
    expect(tabId).toBeTruthy();

    // Simulate toolbar click via background script message
    const result = await extPage.evaluate(async (id) => {
      return await chrome.runtime.sendMessage({ type: '_test:toolbarClick', tabId: id });
    }, tabId);
    expect(result.success).toBe(true);

    // Handler navigates blank pages to docreview; offline auto-login redirects to /docs
    await page.waitForURL('**/docs', { timeout: 15_000 });
  });

  test('non-doc page shows error alert', async ({ context, extPage }) => {
    const page = context.pages()[0] || await context.newPage();

    // Navigate to docreview (localhost — not a Google Doc URL)
    await page.goto(TEST_BASE_URL + '/login');
    await page.waitForURL('**/docs', { timeout: 15_000 });

    const pageUrl = page.url();
    const tabId = await extPage.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t: chrome.tabs.Tab) => t.url === url);
      return tab?.id;
    }, pageUrl);
    expect(tabId).toBeTruthy();

    // Listen for the alert before triggering it
    const dialogPromise = page.waitForEvent('dialog');

    await extPage.evaluate(async (id) => {
      return await chrome.runtime.sendMessage({ type: '_test:toolbarClick', tabId: id });
    }, tabId);

    const dialog = await dialogPromise;
    expect(dialog.message()).toContain('not a document supported in Docreview');
    await dialog.accept();
  });

  test('Drive file preview page opens /open for the file, without tracking the tab', async ({ context, extPage }) => {
    // Drive opens a Markdown file in this preview. A stand-in page answers for
    // Drive, since this suite has no Google account.
    const fileId = 'markdownPreviewFile123';
    const previewUrl = `https://drive.google.com/file/d/${fileId}/view`;
    await context.route(previewUrl, (route) => route.fulfill({ contentType: 'text/html', body: '<title>notes.md</title>' }));
    const page = await context.newPage();
    await page.goto(previewUrl);

    const tabId = await extPage.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((t: chrome.tabs.Tab) => t.url === url)?.id;
    }, previewUrl);
    expect(tabId).toBeTruthy();

    // Playwright can't watch the first load of a tab the extension creates, so
    // read the new tab's address from the extension's own tab event.
    const created = extPage.evaluate(() => new Promise<string>((resolve) => {
      chrome.tabs.onCreated.addListener((t) => resolve(t.pendingUrl ?? t.url ?? ''));
    }));
    await extPage.evaluate(async (id) => {
      return await chrome.runtime.sendMessage({ type: '_test:toolbarClick', tabId: id });
    }, tabId);
    expect(await created, 'a new tab opens /open for the file').toBe(`${TEST_BASE_URL}/open?doc=${encodeURIComponent(previewUrl)}`);

    // Comment navigation needs the Docs editor, so the preview isn't kept as the file's doc tab.
    const docTabs = await extPage.evaluate(async () => ((await chrome.storage.session.get('docTabs')).docTabs ?? {}) as Record<string, number>);
    expect(docTabs[fileId]).toBeUndefined();
    await page.close();
  });
});
