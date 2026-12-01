/**
 * The extension with a real Google Doc open, on the `threads` fixture doc.
 *
 * Read-only: nothing is written to Google. The tests share one browser and run
 * in order. Each one puts the tabs in the state it needs, reusing what an
 * earlier test left open, so any of them can also be run alone.
 */

import type { Page } from '@playwright/test';
import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked, gotoComments, showAllThreads, threadRow } from '../shared/docreview-app';
import { test, expect, openGoogleDoc, ensureGoogleDocOpen, recordConsole } from './fixtures';

test.describe.configure({ mode: 'serial' });

/** A complete thread-info result logged by docreview: a count, and no items dropped. */
const THREAD_INFO = /^\[extension\] getThreadInfo: (\d+) items(?!.*dropped)/;

/** Open the doc's comments page in the docreview tab, unless it is already showing it. */
async function ensureCommentsOpen(appPage: Page, docId: string): Promise<void> {
  if (!appPage.url().endsWith(`/comments/${docId}`)) await gotoComments(appPage, docId);
}

test.describe('Extension with a Google Doc open', () => {
  test('the doc titlebar gets the docreview badge', async ({ docsPage }) => {
    await openGoogleDoc(docsPage, getFixtureDoc('threads').docId);

    const link = docsPage.locator('#dr-badge .dr-link');
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute('title', 'Open in Docreview');
    // The icon is an extension resource, so a loaded image shows the page can reach it.
    await expect.poll(() => link.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  });

  test('docreview detects the extension and reads thread state from the doc tab', async ({ appPage, docsPage, owner }) => {
    const fixture = getFixtureDoc('threads');
    await ensureGoogleDocOpen(docsPage, fixture.docId);
    const docId = await ensureTracked(owner, fixture.docId);

    const appConsole = recordConsole(appPage);
    await gotoComments(appPage, docId);
    await expect.poll(() => appConsole.lines.some((l) => l.startsWith('[extension] Detected')), {
      message: 'docreview logs that it detected the extension',
    }).toBe(true);
    // The extension scrapes the open doc tab for each thread's state. A first
    // result can be partial (items dropped), which docreview retries by itself.
    await expect.poll(() => appConsole.lines.some((l) => THREAD_INFO.test(l)), {
      message: 'docreview logs a complete thread-info result from the extension',
      timeout: 30_000,
    }).toBe(true);
    appConsole.stop();

    const items = Number(appConsole.lines.find((l) => THREAD_INFO.test(l))!.match(THREAD_INFO)![1]);
    const openThreads = Object.values(fixture.threads).filter((t) => t.status === 'open').length;
    expect(items).toBeGreaterThanOrEqual(openThreads);
  });

  test('Open on a thread selects it in the doc tab that is already open', async ({ appPage, docsPage, owner, session }) => {
    const fixture = getFixtureDoc('threads');
    const thread = fixture.threads.commentOwnerOpen;
    await ensureGoogleDocOpen(docsPage, fixture.docId);
    await ensureCommentsOpen(appPage, await ensureTracked(owner, fixture.docId));
    await showAllThreads(appPage);

    // A value on the doc page that a reload or a navigation would wipe out.
    await docsPage.evaluate(() => { (window as unknown as { __drStillHere?: boolean }).__drStillHere = true; });
    const tabsBefore = session.context.pages().length;

    const docConsole = recordConsole(docsPage);
    await threadRow(appPage, thread.text).getByTitle('Open the document at this comment').click();

    // The extension finds the comment in the open tab and clicks it there. When
    // it can't find the comment it logs "comment not found" and reloads the tab
    // with ?disco= instead, which would wipe the marker.
    await expect.poll(() => docConsole.lines.some((l) => l.startsWith('[docreview-nav] navigating to:') && l.includes(thread.discoId)), {
      message: 'the doc tab logs that it is navigating to the comment',
      timeout: 30_000,
    }).toBe(true);
    // Ask the extension's page helper which comment is selected now. A log line
    // wouldn't do: the doc tab only logs a selection when it changes, and the
    // comment may still be selected from an earlier run.
    await expect.poll(() => docsPage.evaluate(() => (
      (window as unknown as { __docreviewDisco: { getActiveCommentId(): string | null } }).__docreviewDisco.getActiveCommentId()
    )), { message: 'the comment is the selected one in the doc tab', timeout: 30_000 }).toBe(thread.discoId);
    docConsole.stop();

    expect(docConsole.lines.filter((l) => l.includes('comment not found'))).toEqual([]);
    expect(await docsPage.evaluate(() => (window as unknown as { __drStillHere?: boolean }).__drStillHere)).toBe(true);
    expect(docsPage.url()).not.toContain('disco=');
    expect(session.context.pages().length).toBe(tabsBefore);
  });
});
