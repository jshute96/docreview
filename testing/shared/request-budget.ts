/**
 * A cap on how many docreview API requests a test's pages may make.
 *
 * Most docreview API requests make docreview call Google, so a page stuck in a
 * reload or refetch loop would send Google hundreds of calls a minute. Live
 * suites watch their pages with `watchRequestBudget` and stop the pages as soon
 * as a test goes over the budget.
 */

import type { BrowserContext, ConsoleMessage, Frame, Page, Request, Route } from '@playwright/test';
import { TEST_BASE_URL } from './test-env';

/** The most docreview API requests the watched pages may make in one test, unless a suite sets its own limit. */
export const API_REQUEST_BUDGET = 60;

const DOCREVIEW_ORIGIN = new URL(TEST_BASE_URL).origin;
const DOCREVIEW_API = `${DOCREVIEW_ORIGIN}/api/**`;

export interface RequestBudget {
  /** How many docreview API requests the pages have made so far. */
  count(): number;
  /** A report of the recent page activity if the budget was exceeded, otherwise undefined. */
  report(): string | undefined;
  /** Stop watching. Call when the pages outlive the test. */
  dispose(): void;
}

/**
 * Watch every page in `context` (those open now and those opened later). Once
 * they have made more than `limit` requests to docreview's API, block further
 * ones and call `stop`, which should end whatever the pages are doing, for
 * example by closing the context. `label` names whose pages they are in the
 * report.
 */
export function watchRequestBudget(
  context: BrowserContext, label: string, stop: () => void, limit = API_REQUEST_BUDGET,
): RequestBudget {
  let apiRequests = 0;
  let tripped = false;
  const recent: string[] = [];
  const note = (line: string) => { recent.push(line); if (recent.length > 40) recent.shift(); };
  const undo: (() => void)[] = [];

  const block = (route: Route) => route.abort();

  function watch(page: Page) {
    const onNavigated = (frame: Frame) => {
      if (frame === page.mainFrame()) note(`navigated ${frame.url()}`);
    };
    const onPageError = (err: Error) => note(`page error: ${err.message.slice(0, 200)}`);
    const onConsole = (msg: ConsoleMessage) => {
      if (msg.type() === 'error' || msg.type() === 'warning') note(`console ${msg.type()}: ${msg.text().slice(0, 200)}`);
    };
    const onRequest = (req: Request) => {
      const { origin, pathname } = new URL(req.url());
      // Only the test server counts: not Google's own requests, and not another
      // docreview server open in the same browser.
      if (origin !== DOCREVIEW_ORIGIN) return;
      if (req.isNavigationRequest()) note(`document request ${pathname}`);
      if (!pathname.startsWith('/api/')) return;
      note(`${req.method()} ${pathname}`);
      if (++apiRequests > limit && !tripped) {
        tripped = true;
        // Blocking covers pages that stay open after `stop`, as in a browser
        // the tests attach to and can't close.
        void context.route(DOCREVIEW_API, block).catch(() => { /* the context is closing */ });
        undo.push(() => void context.unroute(DOCREVIEW_API, block).catch(() => { /* already closed */ }));
        stop();
      }
    };
    page.on('framenavigated', onNavigated);
    page.on('pageerror', onPageError);
    page.on('console', onConsole);
    page.on('request', onRequest);
    undo.push(() => {
      page.off('framenavigated', onNavigated);
      page.off('pageerror', onPageError);
      page.off('console', onConsole);
      page.off('request', onRequest);
    });
  }

  context.on('page', watch);
  undo.push(() => context.off('page', watch));
  context.pages().forEach(watch);

  return {
    count: () => apiRequests,
    report: () => tripped
      ? `${label} made more than ${limit} docreview API requests in one test, ` +
        `so they were stopped to protect Google API quota. Recent activity:\n  ${recent.join('\n  ')}`
      : undefined,
    dispose: () => undo.splice(0).forEach((fn) => fn()),
  };
}
