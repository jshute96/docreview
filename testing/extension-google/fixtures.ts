/**
 * Fixtures for tests of the Chrome extension against real Google Docs.
 *
 * Google rejects sign-in from a browser that automation started, and drops the
 * session of a signed-in profile that automation launches. So these tests never
 * launch a browser. They attach, over the Chrome DevTools Protocol (CDP), to
 * a browser that testing/open-browser-with-extension.sh started and that a test
 * user signed in to by hand: the owner's for every test, and the reviewer's too
 * for tests that ask for it.
 *
 * The browsers belong to the person running the tests, so the fixtures reuse
 * their tabs where they can, leave them open afterwards, and put the
 * extension's server URL back when the run ends.
 */

import * as crypto from 'crypto';
import * as path from 'path';
import * as fs from 'fs';
import {
  test as base, chromium, expect, type APIRequestContext, type Browser, type BrowserContext, type Page, type Worker,
  type Locator,
} from '@playwright/test';
import type { OAuth2Client } from 'google-auth-library';
import { getTestDb, disconnectTestDb } from '../shared/test-db';
import { getTestAuthClient } from '../shared/test-drive';
import { getFixtureUsers, PROJECT_ROOT, TEST_BASE_URL, type FixtureRole } from '../shared/test-env';
import { getSessionCookie } from '../shared/test-session';
import { watchRequestBudget } from '../shared/request-budget';
import { gotoComments } from '../shared/docreview-app';

/**
 * Each test user has a browser of their own, started by
 * open-browser-with-extension.sh, with its own CDP port and launch command.
 * Set EXT_CDP_PORT to use an owner's browser on another port, such as one
 * started from a second checkout with the same variable. EXT_CDP_PORT_2 does
 * the same for the reviewer's browser.
 */
const BROWSERS: Record<FixtureRole, { port: number; launch: string; who: string }> = {
  owner: {
    port: Number(process.env.EXT_CDP_PORT) || 9231,
    launch: 'testing/open-browser-with-extension.sh', who: 'the first test user',
  },
  reviewer: {
    port: Number(process.env.EXT_CDP_PORT_2) || 9232,
    launch: 'testing/open-browser-with-extension.sh --user 2', who: 'the second test user',
  },
};
// Resolved, because Chrome derives the extension's ID from the real path.
const EXTENSION_DIR = fs.realpathSync(path.join(PROJECT_ROOT, 'src', 'chrome-extension'));

/** The test user signed in to a browser, in Google and in docreview. */
export interface SessionUser {
  email: string;
  userId: string;
  api: APIRequestContext;
  google: OAuth2Client;
  role: FixtureRole;
}

/** One test user's browser that the tests attach to, set up once per worker. */
export interface ExtensionSession {
  context: BrowserContext;
  extensionId: string;
  /** Tab used for Google Docs. */
  docsPage: Page;
  /** Tab used for docreview. */
  appPage: Page;
  /** The user signed in to this browser. */
  user: SessionUser;
}

/**
 * Chrome derives an unpacked extension's ID from its directory path: the first
 * 32 hex digits of the path's SHA-256, written with the letters a to p. Working
 * it out this way doesn't depend on the extension's service worker being awake.
 */
function unpackedExtensionId(dir: string): string {
  const hex = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 32);
  return [...hex].map((digit) => String.fromCharCode(97 + parseInt(digit, 16))).join('');
}

async function connect(role: FixtureRole): Promise<Browser> {
  const { port, launch, who } = BROWSERS[role];
  try {
    return await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  } catch {
    throw new Error(
      `No browser is listening on port ${port}.\n` +
      `Start it with ${launch}, and sign in to Google in that window as ${who}.`,
    );
  }
}

/** Throw with instructions unless the browser has a Google session. */
async function requireGoogleLogin(context: BrowserContext, role: FixtureRole): Promise<void> {
  const cookies = await context.cookies('https://docs.google.com');
  if (!cookies.some((c) => c.name === 'SID')) {
    throw new Error(
      `The browser on port ${BROWSERS[role].port} is not signed in to Google.\n` +
      `Sign in by hand in that window as ${BROWSERS[role].who}, then run the tests again.`,
    );
  }
}

/** Load the extension's options page, which has the full `chrome` API. */
async function gotoOptionsPage(page: Page, extensionId: string, role: FixtureRole): Promise<void> {
  try {
    await page.goto(`chrome-extension://${extensionId}/options.html`);
  } catch {
    throw new Error(
      `The browser on port ${BROWSERS[role].port} has no extension with ID ${extensionId}.\n` +
      `That ID belongs to the extension in ${EXTENSION_DIR}. Start the browser with ${BROWSERS[role].launch} from this checkout.`,
    );
  }
}

/**
 * Whether the extension's service worker handles the messages the current code
 * handles. In this profile a worker has been seen that answered `ping` but
 * ignored `getCommentsAndSuggestions`, as if it were an older copy of the code.
 * The current code answers that message, here with "Doc tab not open".
 */
async function extensionIsCurrent(page: Page, extensionId: string, role: FixtureRole): Promise<boolean> {
  await gotoOptionsPage(page, extensionId, role);
  // A worker with no listener for the message makes the call reject instead.
  const answer = await page.evaluate(() => chrome.runtime.sendMessage({ type: 'getCommentsAndSuggestions', docId: 'capability-check' }))
    .catch(() => undefined);
  return answer !== undefined;
}

/**
 * Reload the extension, so the browser runs the code that is in
 * src/chrome-extension now. On startup the reloaded extension registers its
 * bridge script for the server URL in its settings and re-injects its content
 * scripts into Google tabs that are already open.
 *
 * Only done when needed. Chrome disables an extension that reloads itself many
 * times in a short while, which happens fast when every test run reloads.
 */
async function reloadExtension(context: BrowserContext, page: Page, extensionId: string, role: FixtureRole): Promise<void> {
  const isOurs = (w: Worker) => w.url().includes(extensionId);
  await gotoOptionsPage(page, extensionId, role);
  // An idle service worker only starts when an event reaches it, so send one.
  const started = context.serviceWorkers().find(isOurs)
    ? null
    : context.waitForEvent('serviceworker', { predicate: isOurs, timeout: 10_000 });
  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'ping' }));
  const worker = context.serviceWorkers().find(isOurs) ?? await started!;

  // Leave the extension page first: Chrome closes an extension's own tabs when it reloads.
  await page.goto('about:blank');
  const restarted = context.waitForEvent('serviceworker', { predicate: isOurs, timeout: 15_000 });
  await worker.evaluate(() => { chrome.runtime.reload(); }).catch((err: Error) => {
    // The worker is destroyed part way through the call. Anything else is a real failure.
    if (!/closed|destroyed|detached|terminated/i.test(err.message)) throw err;
  });
  await restarted;
}

/**
 * Wait until the extension has registered its bridge script for `baseUrl`,
 * asking through its options page in `page`. The page is loaded again for each
 * check: one loaded right after a reload can keep reporting no scripts, and the
 * first load after a reload can take several seconds.
 */
async function waitForBridge(page: Page, extensionId: string, baseUrl: string, role: FixtureRole): Promise<void> {
  await expect.poll(async () => {
    // A check that throws would end the wait at once, so a failed load counts as "not yet".
    try {
      await gotoOptionsPage(page, extensionId, role);
      return await page.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).flatMap((s) => s.matches ?? []));
    } catch {
      return ['the options page did not load'];
    }
  }, {
    message: `the extension in the browser on port ${BROWSERS[role].port} registers its bridge script for ${baseUrl}`,
    intervals: [500, 1000, 2000],
    timeout: 45_000,
  }).toContain(`${baseUrl}/*`);
}

/**
 * Point the extension at a docreview server, through its options page loaded
 * in `page`. Returns the URL it pointed at before, or undefined for the default.
 */
async function setExtensionBaseUrl(
  page: Page, extensionId: string, baseUrl: string | undefined, role: FixtureRole,
): Promise<string | undefined> {
  await gotoOptionsPage(page, extensionId, role);
  return page.evaluate(async (url) => {
    const { baseUrl: previous } = await chrome.storage.sync.get('baseUrl');
    if (url === undefined) await chrome.storage.sync.remove('baseUrl');
    else await chrome.storage.sync.set({ baseUrl: url });
    return previous as string | undefined;
  }, baseUrl);
}

// `chrome` exists in the extension's options page and service worker, where the functions above run.
declare const chrome: {
  runtime: { reload(): void; sendMessage(message: unknown): Promise<unknown> };
  scripting: { getRegisteredContentScripts(): Promise<{ matches?: string[] }[]> };
  tabs: { query(filter: { url: string }): Promise<{ url?: string; active: boolean }[]> };
  storage: { sync: {
    get(key: string): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(key: string): Promise<void>;
  } };
};

/** Attach to one test user's browser, point its extension at the test server, and undo that afterwards. */
async function withSession(role: FixtureRole, use: (session: ExtensionSession) => Promise<void>): Promise<void> {
  // Everything that can fail without touching the browser comes first.
  const email = getFixtureUsers()[role];
  const dbUser = await getTestDb().user.findUnique({ where: { email } });
  if (!dbUser) throw new Error(`${email} is not in the test database`);
  const sessionCookie = await getSessionCookie(email);
  const google = await getTestAuthClient(email);

  const browser = await connect(role);
  try {
    const context = browser.contexts()[0];
    await requireGoogleLogin(context, role);
    await context.addCookies([sessionCookie]);

    // Reuse tabs that are already open: opening a tab over CDP raises the window.
    const open = context.pages().filter((p) => /^https?:|^about:blank/.test(p.url()));
    const docsPage = open.find((p) => p.url().includes('google.com')) ?? open[0] ?? await context.newPage();
    const appPage = open.find((p) => p !== docsPage) ?? await context.newPage();

    const extensionId = unpackedExtensionId(EXTENSION_DIR);
    let previousBaseUrl = await setExtensionBaseUrl(appPage, extensionId, TEST_BASE_URL, role);
    // Finding the test server's URL already there means an earlier run died
    // before restoring the setting, so there is no real value to put back.
    // Clear the setting instead, which returns the extension to its default.
    // Setting the same URL again also fires no change event, so the extension
    // is reloaded below to make sure its bridge script is registered.
    const leftOver = previousBaseUrl === TEST_BASE_URL;
    if (leftOver) previousBaseUrl = undefined;
    try {
      // The URL is set before any reload, so the extension's startup registers
      // its bridge script for the test server.
      if (process.env.RELOAD_EXTENSION === '1' || leftOver || !(await extensionIsCurrent(appPage, extensionId, role))) {
        await reloadExtension(context, appPage, extensionId, role);
      }
      await waitForBridge(appPage, extensionId, TEST_BASE_URL, role);

      await use({
        context, extensionId, docsPage, appPage,
        user: { email, userId: dbUser.id, api: context.request, google, role },
      });
    } finally {
      await setExtensionBaseUrl(appPage, extensionId, previousBaseUrl, role);
      await appPage.goto('about:blank');
    }
  } finally {
    // For a CDP connection this disconnects and leaves the browser running.
    await browser.close();
  }
}

/** The request budget for one session. Going over it parks the docreview tab on a blank page. */
async function withBudget(session: ExtensionSession, label: string, use: () => Promise<void>): Promise<void> {
  const budget = await watchRequestBudget(session.context, label, () => {
    void session.appPage.goto('about:blank').catch(() => { /* the tab may be mid-navigation */ });
  });
  await use();
  await budget.dispose();
  const report = budget.report();
  if (report) throw new Error(report);
}

export const test = base.extend<
  {
    docsPage: Page; appPage: Page; owner: SessionUser; requestBudget: void; openedTabs: void;
    /** The second test user's browser, for tests with two signed-in users. Each test that uses it runs under its own request budget. */
    reviewerBrowser: ExtensionSession;
  },
  { session: ExtensionSession; reviewerSession: ExtensionSession }
>({
  session: [async ({}, use) => {
    try {
      await withSession('owner', use);
    } finally {
      await disconnectTestDb();
    }
  }, { scope: 'worker' }],

  // Depends on `session`, so the worker sets `session` up first and tears this
  // fixture down before it. The test database then stays connected until both
  // are done.
  reviewerSession: [async ({ session: _ownerSession }, use) => {
    await withSession('reviewer', use);
  }, { scope: 'worker' }],

  reviewerBrowser: async ({ reviewerSession }, use) => {
    await withBudget(reviewerSession, "The reviewer's docreview tab", () => use(reviewerSession));
  },

  docsPage: async ({ session }, use) => { await use(session.docsPage); },
  appPage: async ({ session }, use) => { await use(session.appPage); },
  owner: async ({ session }, use) => { await use(session.user); },

  // Every test runs under the request budget. Going over it parks the docreview
  // tab on a blank page without closing it, and the budget itself blocks any
  // further request from the browser's tabs to the test server until the test ends.
  requestBudget: [async ({ session }, use) => {
    await withBudget(session, "The owner's docreview tab", use);
  }, { auto: true }],

  // Closes the browser tabs that the test passed to `closeAfterTest`.
  openedTabs: [async ({}, use) => {
    try {
      await use();
    } finally {
      for (const tab of openedTabs.splice(0)) await tab.close().catch(() => { /* already closed */ });
    }
  }, { auto: true }],
});

export { expect };

const openedTabs: Page[] = [];

/**
 * Note a browser tab that the test opened. It is closed after the test, so
 * that none is left in the attached browser. Returns the tab.
 */
export function closeAfterTest(tab: Page): Page {
  openedTabs.push(tab);
  return tab;
}

/** A complete thread-info result logged by docreview: a count, and no items dropped. */
export const THREAD_INFO = /^\[extension\] getThreadInfo: (\d+) items(?!.*dropped)/;

type Marked = { __drStillHere?: boolean };

/** Mark the page's document, so that `expectNotReloaded` can show later that it is still the same one. */
export async function markDocument(page: Page): Promise<void> {
  await page.evaluate(() => { (window as unknown as Marked).__drStillHere = true; });
}

/** Check that the page hasn't loaded a new document since `markDocument`. */
export async function expectNotReloaded(page: Page): Promise<void> {
  expect(await page.evaluate(() => (window as unknown as Marked).__drStillHere), 'the page was not reloaded').toBe(true);
}

/** The thread whose text has `text`, in the comments sidebar of a Google Doc. */
export function sidebarThread(docsPage: Page, text: string): Locator {
  return docsPage.locator('#docos-stream-view .docos-anchoreddocoview', { hasText: text }).first();
}

/** Open a Google Sheet or Slides file in the Docs tab and wait for the extension's titlebar badge. */
export async function openGoogleFile(docsPage: Page, kind: 'spreadsheets' | 'presentation', fileId: string): Promise<void> {
  await docsPage.goto(`https://docs.google.com/${kind}/d/${fileId}/edit`, { waitUntil: 'domcontentloaded' });
  await docsPage.locator('#dr-badge .dr-link').waitFor({ timeout: 60_000 });
}

/** Open a Google Doc in the Docs tab and wait for the editor and the extension's titlebar badge. */
export async function openGoogleDoc(docsPage: Page, googleDocId: string): Promise<void> {
  // Google Docs never goes network-idle, so wait for specific elements instead.
  await docsPage.goto(`https://docs.google.com/document/d/${googleDocId}/edit`, { waitUntil: 'domcontentloaded' });
  await docsPage.locator('.kix-appview-editor').waitFor({ timeout: 60_000 });
  await docsPage.locator('#dr-badge .dr-link').waitFor({ timeout: 30_000 });
}

/** Make sure the Docs tab shows this doc, opening it only if it isn't there already. */
export async function ensureGoogleDocOpen(docsPage: Page, googleDocId: string): Promise<void> {
  const isOpen = docsPage.url().includes(`/document/d/${googleDocId}/`)
    && await docsPage.locator('#dr-badge .dr-link').count() > 0;
  if (!isOpen) await openGoogleDoc(docsPage, googleDocId);
}

/** Collect a page's console messages for the length of a test step. */
export function recordConsole(page: Page): { lines: string[]; stop(): void } {
  const lines: string[] = [];
  const onConsole = (msg: { text(): string }) => { lines.push(msg.text()); };
  page.on('console', onConsole);
  return { lines, stop: () => page.off('console', onConsole) };
}

/** The disco ID of the comment selected in the Docs tab right now, from the extension's page helper. */
export function activeCommentId(docsPage: Page): Promise<string | null> {
  // Null too while the helper isn't installed yet, so a poll keeps going.
  return docsPage.evaluate(() => (
    (window as unknown as { __docreviewDisco?: { getActiveCommentId(): string | null } }).__docreviewDisco?.getActiveCommentId() ?? null
  ));
}

/** Show the doc's comments page in the docreview tab, loading it only if it isn't there already. */
export async function ensureCommentsOpen(appPage: Page, docId: string): Promise<void> {
  if (!appPage.url().endsWith(`/comments/${docId}`)) await gotoComments(appPage, docId);
}

/**
 * Whether the tab with this Google Doc is the one its window is showing, asked
 * of the extension's service worker. A page's own `document.visibilityState`
 * can't answer this: it reads "visible" in every tab of a browser that tests
 * are attached to. Call this right after the extension has handled a message,
 * while its worker is awake.
 */
export async function docTabIsShown(session: ExtensionSession, googleDocId: string): Promise<boolean> {
  const worker = session.context.serviceWorkers().find((w) => w.url().includes(session.extensionId));
  if (!worker) throw new Error("The extension's service worker is not running");
  const tabs = await worker.evaluate(() => chrome.tabs.query({ url: 'https://docs.google.com/*' }));
  const tab = tabs.find((t) => t.url?.includes(googleDocId));
  if (!tab) throw new Error('No tab has the doc open');
  return tab.active;
}

/**
 * Send a message to the extension from a docreview page, through the same
 * bridge content script the app uses (`sendExtensionMessage` in
 * `bridge-to-extension.ts`), and give the extension's response.
 */
export async function askExtension<T>(appPage: Page, message: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
  return appPage.evaluate(({ message, timeoutMs }) => new Promise<T>((resolve, reject) => {
    const id = 1_000_000 + Math.floor(Math.random() * 1_000_000);
    const timer = setTimeout(() => { window.removeEventListener('message', handler); reject(new Error('Extension message timeout')); }, timeoutMs);
    function handler(event: MessageEvent) {
      if (event.data?.source !== 'docreview-extension' || event.data.id !== id) return;
      window.removeEventListener('message', handler);
      clearTimeout(timer);
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data.response as T);
    }
    window.addEventListener('message', handler);
    window.postMessage({ source: 'docreview-page', id, ...message }, '*');
  }), { message, timeoutMs });
}

/**
 * Wait until the extension's page helper in the Docs tab can list the doc's
 * comments and suggestions with their IDs. For a doc that has at least one.
 */
export async function waitForDocScrape(docsPage: Page): Promise<void> {
  type Scrape = { missingIdCount: number; comments: unknown[]; suggestions: unknown[] };
  type Helper = { loadAllComments(): Promise<void>; fetchCommentsAndSuggestions(deadline: number): Promise<Scrape> };
  await expect.poll(() => docsPage.evaluate(async () => {
    const helper = (window as unknown as { __docreviewDisco?: Helper }).__docreviewDisco;
    if (!helper) return 'the helper is not installed';
    await helper.loadAllComments();
    const scrape = await helper.fetchCommentsAndSuggestions(Date.now() + 3000);
    const listed = scrape.comments.length + scrape.suggestions.length;
    if (scrape.missingIdCount > 0) return `${scrape.missingIdCount} items without an ID`;
    return listed > 0 ? 'ready' : 'no comments or suggestions listed';
  }), {
    message: 'the Docs tab can list its comments with their IDs',
    intervals: [2000],
    timeout: 45_000,
  }).toBe('ready');
}

/**
 * Let a background tab take keyboard and mouse input as if it were in front,
 * without raising the browser window: Chrome's focus emulation makes the page
 * report that it has focus. Use it in place of `bringToFront()`, which raises
 * the window of a browser that someone is also using.
 */
export async function emulateFocus(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
}

/**
 * Do what a click on the extension's toolbar button does, for the tab showing
 * `page`. Playwright can't click the toolbar, so this calls the button's
 * handler (`handleToolbarClick`) in the extension's service worker.
 */
export async function clickToolbar(page: Page): Promise<void> {
  const worker = await extensionWorker(page.context());
  await worker.evaluate(async (url) => {
    type Tab = { url?: string };
    const query = chrome.tabs.query as unknown as (q: object) => Promise<Tab[]>;
    const tabs = (await query({})).filter((t) => t.url === url);
    // The browser is shared with its user, whose tabs can show the same page.
    if (tabs.length !== 1) throw new Error(`${tabs.length} tabs show ${url}; expected exactly one`);
    await (self as unknown as { handleToolbarClick(tab: Tab): Promise<void> }).handleToolbarClick(tabs[0]);
  }, page.url());
}

/**
 * The extension's service worker in this browser. Chrome stops an idle worker
 * after about 30 seconds, so if it isn't running, a ping from a docreview tab
 * (through its bridge script) starts it again.
 */
async function extensionWorker(context: BrowserContext): Promise<Worker> {
  const id = unpackedExtensionId(EXTENSION_DIR);
  const isOurs = (w: Worker) => w.url().startsWith(`chrome-extension://${id}/`);
  const running = context.serviceWorkers().find(isOurs);
  if (running) return running;
  const appPage = context.pages().find((p) => p.url().startsWith(TEST_BASE_URL));
  if (!appPage) throw new Error("The extension's service worker is not running, and no docreview tab can wake it");
  const started = context.waitForEvent('serviceworker', { predicate: isOurs, timeout: 15_000 });
  await askExtension(appPage, { type: 'ping' });
  return context.serviceWorkers().find(isOurs) ?? await started;
}

/**
 * Run `action` and give the next tab that opens in the browser of `page`,
 * closed after the test. A tab the extension creates can show no URL yet when
 * it first appears, so callers wait for the URL they expect.
 */
export async function nextNewTab(page: Page, action: () => Promise<void>): Promise<Page> {
  const [opened] = await Promise.all([
    page.context().waitForEvent('page', { timeout: 30_000 }),
    action(),
  ]);
  return closeAfterTest(opened);
}
