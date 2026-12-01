/**
 * The extension on a doc with two tabs: the static `tabs` fixture doc.
 * Read-only: nothing is written to Google.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked, gotoComments, showAllThreads, threadRow } from '../shared/docreview-app';
import {
  test, expect, openGoogleDoc, ensureCommentsOpen, activeCommentId, recordConsole, waitForDocScrape,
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

  test('thread info names the doc tab of each thread', async ({ docsPage }) => {
    const fixture = getFixtureDoc('tabs');
    await openGoogleDoc(docsPage, fixture.docId);
    await waitForDocScrape(docsPage);
    type Info = { id: string; tabName?: string };
    const read = () => docsPage.evaluate(async () => {
      const helper = (window as unknown as { __docreviewDisco: {
        loadAllComments(): Promise<void>;
        getCommentsAndSuggestions(): { comments: Info[]; suggestions: Info[]; missingIdCount: number };
      } }).__docreviewDisco;
      await helper.loadAllComments();
      return helper.getCommentsAndSuggestions();
    });
    // The threads of the doc tab that isn't shown can take a moment to be listed.
    const wanted = Object.values(fixture.threads).map((t) => t.discoId).sort();
    await expect.poll(async () => {
      const { comments, suggestions } = await read();
      const listed = new Set([...comments, ...suggestions].map((item) => item.id));
      return wanted.filter((id) => listed.has(id));
    }, { message: 'each fixture thread is listed', timeout: 30_000 }).toEqual(wanted);
    const scrape = await read();
    expect(scrape.missingIdCount).toBe(0);
    const byId = new Map([...scrape.comments, ...scrape.suggestions].map((item) => [item.id, item.tabName]));
    for (const [name, thread] of Object.entries(fixture.threads)) {
      expect(byId.has(thread.discoId), `${name} is listed`).toBe(true);
      expect(byId.get(thread.discoId), `${name}: tab name`).toBe(thread.tab);
    }
  });

  test('selecting a comment in the second tab of the doc highlights its row in docreview', async ({ appPage, docsPage, owner }) => {
    const fixture = getFixtureDoc('tabs');
    const thread = fixture.threads.commentSecondTab;
    await openGoogleDoc(docsPage, fixture.docId);
    await gotoComments(appPage, await ensureTracked(owner, fixture.docId));
    await showAllThreads(appPage);
    const row = threadRow(appPage, thread.text).locator('tr').first();
    await expect(row).not.toHaveClass(/bg-blue-/);

    // Open on the thread switches the doc to its second tab and selects the comment there.
    await appPage.bringToFront();
    await threadRow(appPage, thread.text).getByTitle('Open the document at this comment').click();
    await expect.poll(() => activeCommentId(docsPage), { timeout: 30_000 }).toBe(thread.discoId);
    // The selection in the doc comes back to docreview, which marks the row.
    await expect(row).toHaveClass(/bg-blue-/, { timeout: 15_000 });
  });

  // Known failure, found while writing these tests. After a comment in the
  // second tab was selected, selecting a first-tab comment through Open does
  // select it in the doc, but docreview doesn't mark its row. This failed in
  // each of three runs where the tests above had run first in the same
  // browser, and passed in the one run where this test ran alone, so the cause
  // is state that outlives a reload of the doc. Remove `fixme` when a selection
  // in the doc always reaches docreview.
  test.fixme('going back to a first-tab comment moves the highlight to its row', async ({ appPage, docsPage, owner }) => {
    const fixture = getFixtureDoc('tabs');
    const { commentSecondTab: second, commentFirstTab: first } = fixture.threads;
    await openGoogleDoc(docsPage, fixture.docId);
    await gotoComments(appPage, await ensureTracked(owner, fixture.docId));
    await showAllThreads(appPage);
    const rowOf = (text: string) => threadRow(appPage, text).locator('tr').first();
    const open = (text: string) => threadRow(appPage, text).getByTitle('Open the document at this comment');

    await appPage.bringToFront();
    await open(second.text).click();
    await expect.poll(() => activeCommentId(docsPage), { timeout: 30_000 }).toBe(second.discoId);
    await expect(rowOf(second.text)).toHaveClass(/bg-blue-/, { timeout: 15_000 });

    await open(first.text).click();
    await expect.poll(() => activeCommentId(docsPage), { timeout: 30_000 }).toBe(first.discoId);
    await expect(rowOf(first.text)).toHaveClass(/bg-blue-/, { timeout: 15_000 });
    await expect(rowOf(second.text)).not.toHaveClass(/bg-blue-/);
  });
});

test.describe('Extension on a doc with a table and a child tab', () => {
  test('thread info lists the threads in the table and in the child tab, with their tab', async ({ docsPage }) => {
    const fixture = getFixtureDoc('rich');
    await openGoogleDoc(docsPage, fixture.docId);
    await waitForDocScrape(docsPage);
    type Info = { id: string; tabName?: string };
    const read = () => docsPage.evaluate(async () => {
      const helper = (window as unknown as { __docreviewDisco: {
        loadAllComments(): Promise<void>;
        getCommentsAndSuggestions(): { comments: Info[]; suggestions: Info[]; missingIdCount: number };
      } }).__docreviewDisco;
      await helper.loadAllComments();
      return helper.getCommentsAndSuggestions();
    });
    const wanted = Object.values(fixture.threads).map((t) => t.discoId).sort();
    await expect.poll(async () => {
      const { comments, suggestions } = await read();
      const listed = new Set([...comments, ...suggestions].map((item) => item.id));
      return wanted.filter((id) => listed.has(id));
    }, { message: 'each fixture thread is listed', timeout: 30_000 }).toEqual(wanted);
    const scrape = await read();
    expect(scrape.missingIdCount).toBe(0);
    const byId = new Map([...scrape.comments, ...scrape.suggestions].map((item) => [item.id, item.tabName]));
    for (const [name, thread] of Object.entries(fixture.threads)) {
      expect.soft(byId.get(thread.discoId), `${name}: tab name`).toBe(thread.tab);
    }
  });

  test('Open on a comment in the child tab switches to that tab and selects it', async ({ appPage, docsPage, owner }) => {
    const fixture = getFixtureDoc('rich');
    const thread = fixture.threads.commentChildTab;
    const shownDocTab = () => new URL(docsPage.url()).searchParams.get('tab');
    await openGoogleDoc(docsPage, fixture.docId);
    await expect.poll(shownDocTab).toBe('t.0');
    await gotoComments(appPage, await ensureTracked(owner, fixture.docId));
    await showAllThreads(appPage);
    await docsPage.evaluate(() => { (window as unknown as { __drStillHere?: boolean }).__drStillHere = true; });

    await appPage.bringToFront();
    await threadRow(appPage, thread.text).getByTitle('Open the document at this comment').click();
    await expect.poll(() => activeCommentId(docsPage), {
      message: 'the comment in the child tab becomes the selected one', timeout: 30_000,
    }).toBe(thread.discoId);
    await expect.poll(shownDocTab, { message: 'the Docs page shows another tab than the first' }).toMatch(/^t\.(?!0$)/);
    expect(await docsPage.evaluate(() => (window as unknown as { __drStillHere?: boolean }).__drStillHere)).toBe(true);
  });
});
