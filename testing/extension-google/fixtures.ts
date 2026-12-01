/**
 * Fixtures for tests of the Chrome extension against real Google Docs.
 *
 * Google rejects sign-in from a browser that automation started, and drops the
 * session of a signed-in profile that automation launches. So these tests never
 * launch a browser. They attach, over the Chrome DevTools Protocol (CDP), to
 * the browser that testing/open-browser-with-extension.sh started and that the
 * test user signed in to by hand.
 *
 * The browser belongs to the person running the tests, so the fixtures reuse
 * its tabs where they can, leave them open afterwards, and put the extension's
 * server URL back when the run ends.
 */

import * as crypto from 'crypto';
import * as path from 'path';
import * as fs from 'fs';
import {
  test as base, chromium, expect, type APIRequestContext, type Browser, type BrowserContext, type Page, type Worker,
} from '@playwright/test';
import type { OAuth2Client } from 'google-auth-library';
import { getTestDb, disconnectTestDb } from '../shared/test-db';
import { getTestAuthClient } from '../shared/test-drive';
import { getFixtureUsers, PROJECT_ROOT, TEST_BASE_URL } from '../shared/test-env';
import { getSessionCookie } from '../shared/test-session';
import { watchRequestBudget } from '../shared/request-budget';
import { gotoComments } from '../shared/docreview-app';

/** CDP port of the browser started by open-browser-with-extension.sh (for the first test user). */
const CDP_PORT = 9231;
const LAUNCH_SCRIPT = 'testing/open-browser-with-extension.sh';
// Resolved, because Chrome derives the extension's ID from the real path.
const EXTENSION_DIR = fs.realpathSync(path.join(PROJECT_ROOT, 'src', 'chrome-extension'));

/** The browser the tests attach to, set up once per worker. */
export interface ExtensionSession {
  context: BrowserContext;
  extensionId: string;
  /** Tab used for Google Docs. */
  docsPage: Page;
  /** Tab used for docreview. */
  appPage: Page;
  /** The signed-in user: the owner of the fixture docs. */
  owner: {
    email: string;
    userId: string;
    api: APIRequestContext;
    google: OAuth2Client;
    role: 'owner';
  };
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

async function connect(): Promise<Browser> {
  try {
    return await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  } catch {
    throw new Error(
      `No browser is listening on port ${CDP_PORT}.\n` +
      `Start it with ${LAUNCH_SCRIPT}, and sign in to Google in that window as the first test user.`,
    );
  }
}

/** Throw with instructions unless the browser has a Google session. */
async function requireGoogleLogin(context: BrowserContext): Promise<void> {
  const cookies = await context.cookies('https://docs.google.com');
  if (!cookies.some((c) => c.name === 'SID')) {
    throw new Error(
      `The browser on port ${CDP_PORT} is not signed in to Google.\n` +
      'Sign in by hand in that window as the first test user, then run the tests again.',
    );
  }
}

/** Load the extension's options page, which has the full `chrome` API. */
async function gotoOptionsPage(page: Page, extensionId: string): Promise<void> {
  try {
    await page.goto(`chrome-extension://${extensionId}/options.html`);
  } catch {
    throw new Error(
      `The browser on port ${CDP_PORT} has no extension with ID ${extensionId}.\n` +
      `That ID belongs to the extension in ${EXTENSION_DIR}. Start the browser with ${LAUNCH_SCRIPT} from this checkout.`,
    );
  }
}

/**
 * Whether the extension's service worker handles the messages the current code
 * handles. In this profile a worker has been seen that answered `ping` but
 * ignored `getCommentsAndSuggestions`, as if it were an older copy of the code.
 * The current code answers that message, here with "Doc tab not open".
 */
async function extensionIsCurrent(page: Page, extensionId: string): Promise<boolean> {
  await gotoOptionsPage(page, extensionId);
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
async function reloadExtension(context: BrowserContext, page: Page, extensionId: string): Promise<void> {
  const isOurs = (w: Worker) => w.url().includes(extensionId);
  await gotoOptionsPage(page, extensionId);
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
async function waitForBridge(page: Page, extensionId: string, baseUrl: string): Promise<void> {
  await expect.poll(async () => {
    // A check that throws would end the wait at once, so a failed load counts as "not yet".
    try {
      await gotoOptionsPage(page, extensionId);
      return await page.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).flatMap((s) => s.matches ?? []));
    } catch {
      return ['the options page did not load'];
    }
  }, {
    message: `the extension registers its bridge script for ${baseUrl}`,
    intervals: [500, 1000, 2000],
    timeout: 45_000,
  }).toContain(`${baseUrl}/*`);
}

/**
 * Point the extension at a docreview server, through its options page loaded
 * in `page`. Returns the URL it pointed at before, or undefined for the default.
 */
async function setExtensionBaseUrl(page: Page, extensionId: string, baseUrl: string | undefined): Promise<string | undefined> {
  await gotoOptionsPage(page, extensionId);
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

export const test = base.extend<
  { docsPage: Page; appPage: Page; owner: ExtensionSession['owner']; requestBudget: void },
  { session: ExtensionSession }
>({
  session: [async ({}, use) => {
    // Everything that can fail without touching the browser comes first.
    const email = getFixtureUsers().owner;
    const dbUser = await getTestDb().user.findUnique({ where: { email } });
    if (!dbUser) throw new Error(`${email} is not in the test database`);
    const sessionCookie = await getSessionCookie(email);
    const google = await getTestAuthClient(email);

    const browser = await connect();
    try {
      const context = browser.contexts()[0];
      await requireGoogleLogin(context);
      await context.addCookies([sessionCookie]);

      // Reuse tabs that are already open: opening a tab over CDP raises the window.
      const open = context.pages().filter((p) => /^https?:|^about:blank/.test(p.url()));
      const docsPage = open.find((p) => p.url().includes('google.com')) ?? open[0] ?? await context.newPage();
      const appPage = open.find((p) => p !== docsPage) ?? await context.newPage();

      const extensionId = unpackedExtensionId(EXTENSION_DIR);
      let previousBaseUrl = await setExtensionBaseUrl(appPage, extensionId, TEST_BASE_URL);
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
        if (process.env.RELOAD_EXTENSION === '1' || leftOver || !(await extensionIsCurrent(appPage, extensionId))) {
          await reloadExtension(context, appPage, extensionId);
        }
        await waitForBridge(appPage, extensionId, TEST_BASE_URL);

        await use({
          context, extensionId, docsPage, appPage,
          owner: { email, userId: dbUser.id, api: context.request, google, role: 'owner' },
        });
      } finally {
        await setExtensionBaseUrl(appPage, extensionId, previousBaseUrl);
        await appPage.goto('about:blank');
      }
    } finally {
      // For a CDP connection this disconnects and leaves the browser running.
      await browser.close();
      await disconnectTestDb();
    }
  }, { scope: 'worker' }],

  docsPage: async ({ session }, use) => { await use(session.docsPage); },
  appPage: async ({ session }, use) => { await use(session.appPage); },
  owner: async ({ session }, use) => { await use(session.owner); },

  // Every test runs under the request budget. Going over it parks the docreview
  // tab on a blank page without closing it, and the budget itself blocks any
  // further docreview API requests until the test ends.
  requestBudget: [async ({ session }, use) => {
    const budget = watchRequestBudget(session.context, 'The docreview tab', () => {
      void session.appPage.goto('about:blank').catch(() => { /* the tab may be mid-navigation */ });
    });
    await use();
    budget.dispose();
    const report = budget.report();
    if (report) throw new Error(report);
  }, { auto: true }],
});

export { expect };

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
