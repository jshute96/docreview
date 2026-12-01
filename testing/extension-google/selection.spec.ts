/**
 * Comment selection kept in step between the Google Docs tab and docreview,
 * and navigation to a resolved comment, on the `threads` fixture doc.
 *
 * Read-only: nothing is written to Google.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked, showAllThreads, threadRow, expandThread } from '../shared/docreview-app';
import {
  test, expect, openGoogleDoc, ensureGoogleDocOpen, ensureCommentsOpen, activeCommentId, docTabIsShown, recordConsole,
} from './fixtures';

test.describe.configure({ mode: 'serial' });

test.describe('Comment selection between the doc tab and docreview', () => {
  test.beforeEach(async ({ appPage, docsPage, owner }) => {
    const fixture = getFixtureDoc('threads');
    await ensureGoogleDocOpen(docsPage, fixture.docId);
    await ensureCommentsOpen(appPage, await ensureTracked(owner, fixture.docId));
    await showAllThreads(appPage);
  });

  test('clicking an expanded thread in docreview selects it in the doc tab without showing that tab', async ({ appPage, docsPage, session }) => {
    const fixture = getFixtureDoc('threads');
    const first = fixture.threads.commentOwnerReplied;
    const second = fixture.threads.commentOwnerSecond;

    await appPage.bringToFront();
    // Expanding a thread selects it too, so expand both and end on the second.
    // The click on the first thread's box then has to move the selection back.
    const firstRow = threadRow(appPage, first.text);
    await expandThread(firstRow);
    await expandThread(threadRow(appPage, second.text));
    await expect.poll(() => activeCommentId(docsPage), { timeout: 30_000 }).toBe(second.discoId);

    // The thread box, not a button in it, is what selects the comment in the doc.
    await firstRow.locator('.divide-y.cursor-pointer').first().click({ position: { x: 8, y: 8 } });
    await expect.poll(() => activeCommentId(docsPage), {
      message: 'the comment becomes the selected one in the doc tab', timeout: 30_000,
    }).toBe(first.discoId);
    // The browser still shows the docreview tab, not the doc.
    expect(await docTabIsShown(session, fixture.docId)).toBe(false);
  });

  test('selecting a comment in the doc tab highlights its row in docreview', async ({ appPage, docsPage }) => {
    const fixture = getFixtureDoc('threads');
    const other = fixture.threads.commentOwnerOpen;
    const thread = fixture.threads.commentReviewerOpen;
    const rowTop = threadRow(appPage, thread.text).locator('tr').first();
    const inSidebar = (text: string) => docsPage.locator('#docos-stream-view .docos-anchoreddocoview', { hasText: text }).first();

    // Load the doc again: an earlier test or run can have left the comments pane
    // open, which hides the sidebar, or left this comment selected already.
    await openGoogleDoc(docsPage, fixture.docId);
    // The sidebar only reacts to real mouse input, which needs its tab in front.
    await docsPage.bringToFront();

    // Start from another comment, so selecting this one is a change.
    await inSidebar(other.text).click();
    await expect.poll(() => activeCommentId(docsPage)).toBe(other.discoId);
    await expect(rowTop).not.toHaveClass(/bg-blue-[12]00/);

    await inSidebar(thread.text).click();
    await expect.poll(() => activeCommentId(docsPage)).toBe(thread.discoId);
    // The selected row is drawn blue.
    await expect(rowTop).toHaveClass(/bg-blue-[12]00/, { timeout: 30_000 });
  });

  test('Open on a resolved comment shows it in the doc tab through the comments pane', async ({ appPage, docsPage, session }) => {
    const thread = getFixtureDoc('threads').threads.commentResolved;
    await docsPage.evaluate(() => { (window as unknown as { __drStillHere?: boolean }).__drStillHere = true; });
    const tabsBefore = session.context.pages().length;

    await appPage.bringToFront();
    const docConsole = recordConsole(docsPage);
    await threadRow(appPage, thread.text).getByTitle('Open the document at this comment').click();

    // A resolved comment has no highlight in the text, so the extension opens the
    // comments pane to reach it. Its log marks that route as "non-anchored".
    await expect.poll(() => docConsole.lines.find((l) => l.startsWith('[docreview-nav] navigating to:') && l.includes(thread.discoId)), {
      message: 'the doc tab logs that it is navigating to the comment', timeout: 30_000,
    }).toContain('(non-anchored)');
    await expect.poll(() => activeCommentId(docsPage), { timeout: 30_000 }).toBe(thread.discoId);
    await expect(docsPage.locator('.docs-docos-activity-sidebar'), 'the comments pane is open').toBeVisible();
    docConsole.stop();

    expect(docConsole.lines.filter((l) => l.includes('comment not found'))).toEqual([]);
    expect(await docsPage.evaluate(() => (window as unknown as { __drStillHere?: boolean }).__drStillHere)).toBe(true);
    expect(session.context.pages().length).toBe(tabsBefore);
  });
});
