/**
 * The extension on a doc with two tabs: the static `tabs` fixture doc.
 * Read-only: nothing is written to Google.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked, showAllThreads, threadRow } from '../shared/docreview-app';
import {
  test, expect, openGoogleDoc, ensureCommentsOpen, activeCommentId, recordConsole,
} from './fixtures';

test.describe.configure({ mode: 'serial' });

test.describe('Extension on a doc with two tabs', () => {
  test('Open on a comment in the second tab switches to that tab and selects it, without a reload', async ({ appPage, docsPage, owner, session }) => {
    const fixture = getFixtureDoc('tabs');
    const thread = fixture.threads.commentSecondTab;
    /** The doc tab named in the Docs page's address, once Docs has put it there. */
    const shownDocTab = () => new URL(docsPage.url()).searchParams.get('tab');
    // Load the doc, so it starts on its first tab ("t.0") with nothing selected.
    await openGoogleDoc(docsPage, fixture.docId);
    await expect.poll(shownDocTab).toBe('t.0');
    expect(await activeCommentId(docsPage)).not.toBe(thread.discoId);
    await ensureCommentsOpen(appPage, await ensureTracked(owner, fixture.docId));
    await showAllThreads(appPage);

    // A value on the doc page that a reload or a navigation would wipe out.
    await docsPage.evaluate(() => { (window as unknown as { __drStillHere?: boolean }).__drStillHere = true; });
    const tabsBefore = session.context.pages().length;
    const docConsole = recordConsole(docsPage);
    await appPage.bringToFront();
    await threadRow(appPage, thread.text).getByTitle('Open the document at this comment').click();

    await expect.poll(() => activeCommentId(docsPage), {
      message: 'the comment in the second tab becomes the selected one', timeout: 30_000,
    }).toBe(thread.discoId);
    docConsole.stop();

    expect(docConsole.lines.filter((l) => l.includes('comment not found'))).toEqual([]);
    // The doc switched tabs in place: same page, another tab in its address.
    await expect.poll(shownDocTab, { message: 'the Docs page shows another tab than the first' }).toMatch(/^t\.(?!0$)/);
    expect(await docsPage.evaluate(() => (window as unknown as { __drStillHere?: boolean }).__drStillHere)).toBe(true);
    expect(session.context.pages().length).toBe(tabsBefore);
  });
});
