/**
 * The extension with a real Google Doc open, on the `threads` fixture doc.
 *
 * Read-only: nothing is written to Google. The tests share one browser and run
 * in order. Each one puts the tabs in the state it needs, reusing what an
 * earlier test left open, so any of them can also be run alone.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked, gotoComments, refreshComments, showAllThreads, threadRow, expandThread } from '../shared/docreview-app';
import {
  test, expect, openGoogleDoc, ensureGoogleDocOpen, ensureCommentsOpen, activeCommentId, recordConsole, expectNotReloaded, markDocument,
} from './fixtures';

test.describe.configure({ mode: 'serial' });

test.describe('Extension with a Google Doc open', () => {
  test('the doc titlebar gets the docreview badge', async ({ docsPage }) => {
    await openGoogleDoc(docsPage, getFixtureDoc('threads').docId);

    const link = docsPage.locator('#dr-badge .dr-link');
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute('title', 'Open in Docreview');
    // The icon is an extension resource, so a loaded image shows the page can reach it.
    await expect.poll(() => link.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  });

  test('docreview detects the extension but never asks it for a Doc\'s thread state', async ({ appPage, docsPage, owner }) => {
    const fixture = getFixtureDoc('threads');
    await ensureGoogleDocOpen(docsPage, fixture.docId);
    const docId = await ensureTracked(owner, fixture.docId);

    const appConsole = recordConsole(appPage);
    try {
      await gotoComments(appPage, docId);
      await expect.poll(() => appConsole.lines.some((l) => l.startsWith('[extension] Detected')), {
        message: 'docreview logs that it detected the extension',
      }).toBe(true);
      // A Doc's deleted state and tab names come from the Docs API, so the page
      // looks the same without the extension. Neither a page Refresh nor a
      // thread's own Refresh asks it. Each one waits for any extension call it
      // makes before it finishes.
      await refreshComments(appPage);
      await showAllThreads(appPage);
      const row = threadRow(appPage, fixture.threads.commentOwnerOpen.text);
      await expandThread(row);
      await Promise.all([
        appPage.waitForResponse((r) => r.request().method() === 'POST' && /\/threads/.test(new URL(r.url()).pathname)),
        row.getByTitle('Refresh this thread').click(),
      ]);
      await expect(row.getByTitle('Refresh this thread')).toBeEnabled();
      expect(appConsole.lines.filter((l) => /^\[extension\] (getThreadInfo|getComment):/.test(l))).toEqual([]);
      // Reload, which collapses the thread, for the tests that follow on this page.
      await gotoComments(appPage, docId);
    } finally {
      appConsole.stop();
    }
  });

  test('Open on a thread selects it in the doc tab that is already open', async ({ appPage, docsPage, owner, session }) => {
    const fixture = getFixtureDoc('threads');
    const thread = fixture.threads.commentOwnerOpen;
    await ensureGoogleDocOpen(docsPage, fixture.docId);
    await ensureCommentsOpen(appPage, await ensureTracked(owner, fixture.docId));
    await showAllThreads(appPage);

    // A value on the doc page that a reload or a navigation would wipe out.
    await markDocument(docsPage);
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
    await expect.poll(() => activeCommentId(docsPage), {
      message: 'the comment is the selected one in the doc tab', timeout: 30_000,
    }).toBe(thread.discoId);
    docConsole.stop();

    expect(docConsole.lines.filter((l) => l.includes('comment not found'))).toEqual([]);
    await expectNotReloaded(docsPage);
    expect(docsPage.url()).not.toContain('disco=');
    expect(session.context.pages().length).toBe(tabsBefore);
  });
});
