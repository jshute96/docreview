/**
 * The helper the extension installs in a Google Docs tab
 * (`window.__docreviewDisco` and the functions it puts on `window`), which
 * reads comments and suggestions out of the page. On the `threads` fixture doc.
 *
 * Read-only: nothing is written to Google. The tests call the helper in the
 * Docs tab directly and compare its answers with the fixture record.
 */

import type { Page } from '@playwright/test';
import { getFixtureDoc } from '../shared/fixtures-file';
import { test, expect, openGoogleDoc, waitForDocScrape, recordConsole } from './fixtures';

test.describe.configure({ mode: 'serial' });

interface ThreadInfo { id: string; originalContentDeleted?: boolean; tabName?: string }
interface Scrape { comments: ThreadInfo[]; suggestions: ThreadInfo[]; missingIdCount: number }
/** The helper functions these tests call. They exist only inside the Docs tab. */
interface DocsWindow {
  __docreviewDisco: {
    loadAllComments(): Promise<void>;
    getCommentsAndSuggestions(): Scrape;
    findCommentByDiscoId(id: string | null): unknown;
  };
  getComment(id?: string): Record<string, unknown> | null;
  getSuggestion(id?: string): Record<string, unknown> | null;
}

/** Run `fn` in the Docs tab with the helper's window. */
function inDocs<T, A>(docsPage: Page, fn: (w: DocsWindow, arg: A) => T | Promise<T>, arg: A): Promise<T> {
  return docsPage.evaluate(
    ([source, a]) => (new Function(`return (${source})`)() as (w: unknown, x: unknown) => T)(window, a),
    [fn.toString(), arg] as const,
  );
}

test.describe('Extension page helper', () => {
  test.beforeEach(async ({ docsPage }) => {
    // Loading the doc again gives each test the comments pane closed and no selection.
    await openGoogleDoc(docsPage, getFixtureDoc('threads').docId);
    await waitForDocScrape(docsPage);
  });

  test('lists each thread of the doc with the three fields docreview needs', async ({ docsPage }) => {
    const threads = Object.values(getFixtureDoc('threads').threads);
    const scrape = await inDocs(docsPage, async (w) => {
      await w.__docreviewDisco.loadAllComments();
      return w.__docreviewDisco.getCommentsAndSuggestions();
    }, null);

    expect(scrape.missingIdCount).toBe(0);
    const ids = (items: ThreadInfo[]) => items.map((i) => i.id).sort();
    // After loading all comments the list has the closed threads too.
    expect(ids(scrape.comments)).toEqual(threads.filter((t) => t.kind === 'comment').map((t) => t.discoId).sort());
    const openSuggestions = threads.filter((t) => t.kind === 'suggestion' && t.status === 'open').map((t) => t.discoId);
    expect(ids(scrape.suggestions)).toEqual(expect.arrayContaining(openSuggestions));
    for (const item of [...scrape.comments, ...scrape.suggestions]) {
      expect(Object.keys(item).sort(), item.id).toEqual(['id', 'originalContentDeleted', 'tabName']);
    }
    // Each open fixture thread still has its text in the doc. (A closed
    // suggestion can be listed as deleted: a rejected insertion's text is gone.)
    const open = new Set(threads.filter((t) => t.status === 'open').map((t) => t.discoId));
    for (const item of [...scrape.comments, ...scrape.suggestions].filter((i) => open.has(i.id))) {
      expect(item.originalContentDeleted, item.id).toBeFalsy();
    }
  });

  test('finds one comment or one suggestion by its ID, and nothing without an ID', async ({ docsPage }) => {
    const { threads } = getFixtureDoc('threads');
    const found = await inDocs(docsPage, (w, ids) => ({
      comment: w.getComment(ids.comment),
      suggestion: w.getSuggestion(ids.suggestion),
      // A comment ID is not a suggestion, and the other way round.
      commentAsSuggestion: w.getSuggestion(ids.comment),
      unknown: w.getComment('AAAA-no-such-comment'),
      noId: w.getComment(),
      noSuggestionId: w.getSuggestion(),
      nullLookup: w.__docreviewDisco.findCommentByDiscoId(null) ?? null,
    }), { comment: threads.commentOwnerReplied.discoId, suggestion: threads.suggestionOwnerInsert.discoId });

    expect(found.comment).toMatchObject({ id: threads.commentOwnerReplied.discoId });
    expect(JSON.stringify(found.comment)).toContain(threads.commentOwnerReplied.text);
    expect(found.suggestion).toMatchObject({ id: threads.suggestionOwnerInsert.discoId });
    expect(found.commentAsSuggestion).toBeNull();
    expect(found.unknown).toBeNull();
    // Without an ID the lookups return nothing. They must not hand back the first item of the full list.
    expect(found.noId).toBeNull();
    expect(found.noSuggestionId).toBeNull();
    expect(found.nullLookup).toBeNull();
  });

  test('loading all comments lists resolved ones, and a later call is quick and leaves the pane as it was', async ({ docsPage }) => {
    const resolved = getFixtureDoc('threads').threads.commentResolved;
    const result = await inDocs(docsPage, async (w, id) => {
      const paneOpen = () => !!document.querySelector('.docs-docos-activity-sidebar #docos-stream-view');
      const paneBefore = paneOpen();
      await w.__docreviewDisco.loadAllComments();
      const found = !!w.getComment(id);
      const paneAfter = paneOpen();
      const start = performance.now();
      await w.__docreviewDisco.loadAllComments();
      return { paneBefore, paneAfter, found, secondCallMs: performance.now() - start };
    }, resolved.discoId);

    // Resolved comments are only in the page once the comments pane has listed them.
    expect(result.found).toBe(true);
    // The comments were already loaded when the doc was opened, so these calls
    // only answer from what was found. They don't open or close the pane.
    expect(result.paneAfter).toBe(result.paneBefore);
    expect(result.secondCallMs).toBeLessThan(1000);
  });
});

test.describe('Extension page helper loading all comments for the first time', () => {
  // These tests need a page helper that has not loaded the comments yet: a
  // later call answers from what the first one found and does nothing to the
  // pane. So the doc is loaded without the wait that the tests above use.
  interface PaneHelper {
    loadAllComments(): Promise<void>;
    isCommentsPaneOpen(): boolean;
    openCommentsPane(): unknown;
    closeCommentsPane(): unknown;
  }
  const helperIn = (w: unknown) => (w as { __docreviewDisco: PaneHelper }).__docreviewDisco;
  const LOADED = /\[docreview\] loadAllComments: (opening comments pane|pane already open|already loaded)/;

  /** Load the doc and wait for the helper and the sidebar, without loading all comments. */
  async function freshDoc(docsPage: Page): Promise<void> {
    await openGoogleDoc(docsPage, getFixtureDoc('threads').docId);
    await expect.poll(() => docsPage.evaluate(() => '__docreviewDisco' in window && !!document.querySelector('#docos-stream-view')), {
      timeout: 30_000,
    }).toBe(true);
  }

  test('with the pane closed, it opens the pane to load and closes it again', async ({ docsPage }) => {
    await freshDoc(docsPage);
    const docConsole = recordConsole(docsPage);
    try {
      const result = await docsPage.evaluate(async (source) => {
        const helper = (new Function(`return (${source})`)() as (w: unknown) => PaneHelper)(window);
        if (helper.isCommentsPaneOpen()) {
          await helper.closeCommentsPane();
          await new Promise((r) => setTimeout(r, 1000));
        }
        const openBefore = helper.isCommentsPaneOpen();
        await helper.loadAllComments();
        return { openBefore, openAfter: helper.isCommentsPaneOpen() };
      }, helperIn.toString());
      expect(result).toEqual({ openBefore: false, openAfter: false });
      // The log shows which path the call took: it opened the pane itself.
      expect(docConsole.lines.filter((l) => LOADED.test(l)).map((l) => l.match(LOADED)![1])).toEqual(['opening comments pane']);
    } finally {
      docConsole.stop();
    }
  });

  test('with the pane already open, it leaves the pane open', async ({ docsPage }) => {
    await freshDoc(docsPage);
    const docConsole = recordConsole(docsPage);
    try {
      const result = await docsPage.evaluate(async (source) => {
        const helper = (new Function(`return (${source})`)() as (w: unknown) => PaneHelper)(window);
        try {
          if (!helper.isCommentsPaneOpen()) {
            await helper.openCommentsPane();
            await new Promise((r) => setTimeout(r, 1500));
          }
          const openBefore = helper.isCommentsPaneOpen();
          await helper.loadAllComments();
          return { openBefore, openAfter: helper.isCommentsPaneOpen() };
        } finally {
          // Docs remembers the pane's state for the next load of the doc. Leave it closed.
          await helper.closeCommentsPane();
        }
      }, helperIn.toString());
      expect(result).toEqual({ openBefore: true, openAfter: true });
      expect(docConsole.lines.filter((l) => LOADED.test(l)).map((l) => l.match(LOADED)![1])).toEqual(['pane already open']);
    } finally {
      docConsole.stop();
    }
  });
});

test.describe('Extension page helper on a view-only doc', () => {
  test('loading all comments ends within its deadline and lists nothing', async ({ reviewerBrowser }) => {
    const { docsPage } = reviewerBrowser;
    await openGoogleDoc(docsPage, getFixtureDoc('viewer').docId);
    // The helper is installed when the extension first needs it, which the badge
    // doesn't wait for. Wait for it here.
    await expect.poll(() => docsPage.evaluate(() => '__docreviewDisco' in window), { timeout: 30_000 }).toBe(true);

    const result = await inDocs(docsPage, async (w) => {
      const start = performance.now();
      await w.__docreviewDisco.loadAllComments();
      return { ms: performance.now() - start, scrape: w.__docreviewDisco.getCommentsAndSuggestions() };
    }, null);
    // A viewer can't see comments, so the pane never fills. The helper gives up after 5 seconds at most.
    expect(result.ms).toBeLessThan(8000);
    expect(result.scrape).toEqual({ comments: [], suggestions: [], missingIdCount: 0 });
  });
});
