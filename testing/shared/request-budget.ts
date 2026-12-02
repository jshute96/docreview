/**
 * Caps on what a test's pages may ask of the docreview test server.
 *
 * Most docreview API requests make docreview call Google, and so does each
 * load of a live page. A page stuck in a reload or refetch loop would send
 * Google hundreds of calls a minute. Live suites watch their pages with
 * `watchRequestBudget`, which stops the pages as soon as a test goes over a
 * budget.
 *
 * A page that reloads itself over and over has been seen under the dev server,
 * at up to 70 loads a second. The cause was a stale on-disk build cache (see
 * "Reload loops" in testing/README.md). The report of a stopped test includes
 * the page's console output and the dev server's messages from just before the
 * stop, which is how that cause was found.
 */

import type { BrowserContext, CDPSession, ConsoleMessage, Frame, Page, WebSocket } from '@playwright/test';
import { TEST_BASE_URL } from './test-env';

/** The most docreview API requests the watched pages may make in one test, unless a suite sets its own limit. */
export const API_REQUEST_BUDGET = 60;
/** The most page loads from the test server the watched pages may make in one test. */
export const PAGE_LOAD_BUDGET = 40;
/** A page that loads the same path this many times within `RELOAD_WINDOW_MS` is in a reload loop. */
const RELOAD_LOOP_LOADS = 8;
const RELOAD_WINDOW_MS = 2000;

const DOCREVIEW_ORIGIN = new URL(TEST_BASE_URL).origin;

export interface RequestBudget {
  /** How many docreview API requests the pages have made so far. */
  count(): number;
  /** A report of the recent page activity if a budget was exceeded, or of a tab that could not be watched. Otherwise undefined. */
  report(): string | undefined;
  /** Stop watching. Call when the pages outlive the test. */
  dispose(): Promise<void>;
}

/** The fields of a paused request that the budget reads (Chrome DevTools Protocol, `Fetch.requestPaused`). */
interface PausedRequest {
  requestId: string;
  request: { url: string; method: string };
  frameId: string;
  resourceType: string;
}

/**
 * Watch every page in `context` (those open now and those opened later). Once
 * they have made more than `limit` requests to docreview's API, or more than
 * `PAGE_LOAD_BUDGET` page loads from the test server, or loaded one page many
 * times within a few seconds, block every further request to the test server
 * and call `stop`, which should end whatever the pages are doing, for example
 * by closing the context. `label` names whose pages they are in the report.
 *
 * Each page's requests to the test server are paused in the browser and
 * released or refused here, so the request that goes over a budget is already
 * blocked. Only requests to the test server are paused: Google's own requests,
 * and the browser's cache, are left alone. Not counted, and not blocked:
 * - the first request of a tab that opens during the test, which is watched
 *   from shortly after it opens
 * - requests from an extension's service worker, and from a frame that runs in
 *   another process
 * - requests made through `context.request`, which are not page requests
 */
export async function watchRequestBudget(
  context: BrowserContext, label: string, stop: () => void, limit = API_REQUEST_BUDGET,
): Promise<RequestBudget> {
  let apiRequests = 0;
  let pageLoads = 0;
  let tripped: string | undefined;
  /** Set when a tab that opened during the test could not be watched. */
  let unwatched: string | undefined;
  let disposed = false;
  /** When each path was last loaded, most recent last. */
  const loadTimes = new Map<string, number[]>();
  const recent: string[] = [];
  const note = (line: string) => { recent.push(line); if (recent.length > 60) recent.shift(); };
  const undo: (() => void | Promise<void>)[] = [];

  const trip = (what: string) => {
    if (tripped) return;
    tripped = what;
    stop();
  };

  /** Count one request to the test server. Returns whether it may go ahead. */
  function allow(req: PausedRequest, mainFrameId: string): boolean {
    const { pathname } = new URL(req.request.url);
    // A page load is a navigation of the tab itself, not of a frame inside it.
    if (req.resourceType === 'Document' && req.frameId === mainFrameId) {
      note(`document request ${pathname}`);
      if (++pageLoads > PAGE_LOAD_BUDGET) trip(`loaded more than ${PAGE_LOAD_BUDGET} pages`);
      const now = Date.now();
      const times = [...(loadTimes.get(pathname) ?? []), now].filter((t) => now - t <= RELOAD_WINDOW_MS);
      loadTimes.set(pathname, times);
      if (times.length >= RELOAD_LOOP_LOADS) {
        trip(`loaded ${pathname} ${times.length} times within ${RELOAD_WINDOW_MS / 1000} seconds (a reload loop)`);
      }
    } else if (pathname.startsWith('/api/')) {
      note(`${req.request.method} ${pathname}`);
      if (++apiRequests > limit) trip(`made more than ${limit} docreview API requests`);
    }
    return !tripped;
  }

  /** Pause the page's requests to the test server and pass each one through `allow`. */
  async function intercept(page: Page): Promise<void> {
    const session: CDPSession = await context.newCDPSession(page);
    const { frameTree } = await session.send('Page.getFrameTree');
    const mainFrameId = frameTree.frame.id;
    session.on('Fetch.requestPaused', (event) => {
      let allowed = true;
      try {
        allowed = allow(event as PausedRequest, mainFrameId);
      } catch (err) {
        // Never leave a request paused: let it through and report the error.
        note(`budget error: ${String(err).slice(0, 160)}`);
      }
      const answer = allowed
        ? session.send('Fetch.continueRequest', { requestId: event.requestId })
        // Blocking also covers pages that stay open after `stop`, as in a
        // browser the tests attach to and can't close.
        : session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' });
      void answer.catch(() => { /* the page or the request is gone */ });
    });
    await session.send('Fetch.enable', { patterns: [{ urlPattern: `${DOCREVIEW_ORIGIN}/*` }] });
    // Detaching releases any request that is still paused.
    const detach = () => session.detach().catch(() => { /* the page is closed */ });
    if (disposed) await detach(); // the test ended while this tab was being attached
    else undo.push(detach);
  }

  function listen(page: Page) {
    const onNavigated = (frame: Frame) => {
      if (frame === page.mainFrame()) note(`navigated ${frame.url()}`);
    };
    const onPageError = (err: Error) => note(`page error: ${err.message.slice(0, 200)}`);
    // Only docreview pages: a Google Docs tab in the same browser logs a lot.
    const onConsole = (msg: ConsoleMessage) => {
      if (page.url().startsWith(DOCREVIEW_ORIGIN)) note(`console ${msg.type()}: ${msg.text().slice(0, 160)}`);
    };
    // The dev server tells the page to update or reload over this socket.
    // Sockets that were open before the test started are not seen.
    const onWebSocket = (ws: WebSocket) => {
      if (!ws.url().includes('/_next/')) return;
      const onFrame = ({ payload }: { payload: string | Buffer }) => {
        const type = typeof payload === 'string' ? /"type":"([^"]+)"/.exec(payload)?.[1] : undefined;
        if (!type || type === 'isrManifest') return;
        // For the messages that change or reload the page, keep the start of the content too.
        const detail = /^(turbopack-message|reloadPage)$/.test(type) ? ` ${String(payload).slice(0, 400)}` : '';
        note(`dev server message: ${type}${detail}`);
      };
      ws.on('framereceived', onFrame);
      undo.push(() => { ws.off('framereceived', onFrame); });
    };
    page.on('framenavigated', onNavigated);
    page.on('pageerror', onPageError);
    page.on('console', onConsole);
    page.on('websocket', onWebSocket);
    undo.push(() => {
      page.off('framenavigated', onNavigated);
      page.off('pageerror', onPageError);
      page.off('console', onConsole);
      page.off('websocket', onWebSocket);
    });
  }

  const onNewPage = (page: Page) => {
    listen(page);
    void intercept(page).catch((err: Error) => {
      // A tab that closed at once needs no watching. Any other failure leaves
      // an open tab unwatched, which the report turns into a test failure.
      if (!page.isClosed()) unwatched = `A tab opened during the test could not be watched: ${err.message.slice(0, 200)}`;
    });
  };
  context.on('page', onNewPage);
  undo.push(() => { context.off('page', onNewPage); });
  const dispose = async () => {
    disposed = true;
    for (const fn of undo.splice(0)) await fn();
  };
  try {
    for (const page of context.pages()) {
      listen(page);
      await intercept(page);
    }
  } catch (err) {
    // A page that can't be watched fails the test. Stop watching the others
    // first, so no half-set-up watcher outlives this call.
    await dispose();
    throw err;
  }

  return {
    count: () => apiRequests,
    report: () => tripped
      ? `${label} ${tripped} in one test, so they were stopped to protect Google API quota. ` +
        `Recent activity:\n  ${recent.join('\n  ')}`
      : unwatched,
    dispose,
  };
}
