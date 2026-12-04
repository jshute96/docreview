/**
 * Which browser tab the Open button of a thread uses, on the `threads` fixture
 * doc: a new tab when the doc isn't open anywhere, the same tab after that, and
 * a new one again once that tab is closed.
 *
 * Read-only: nothing is written to Google. The tabs the test opens are closed
 * again, and the browser's Docs tab is left on another doc.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked, gotoComments, showAllThreads, threadRow } from '../shared/docreview-app';
import { test, expect, openGoogleDoc, activeCommentId, closeAfterTest, expectNotReloaded, markDocument, emulateFocus } from './fixtures';


test.describe('Tab reuse for the Open button', () => {

  test('Open uses a new tab once, selects later comments in that tab, and opens a new one after it is closed', async ({ appPage, docsPage, owner, session }) => {
    const fixture = getFixtureDoc('threads');
    const { commentOwnerOpen: first, commentOwnerSecond: second } = fixture.threads;
    // Put another doc in the Docs tab, so no tab has the threads doc open.
    await openGoogleDoc(docsPage, getFixtureDoc('tabs').docId);
    await gotoComments(appPage, await ensureTracked(owner, fixture.docId));
    await showAllThreads(appPage);
    const open = (text: string) => threadRow(appPage, text).getByTitle('Open the document at this comment');
    const docTabs = () => session.context.pages().filter((p) => p.url().includes(`/document/d/${fixture.docId}/`));
    expect(docTabs()).toHaveLength(0);

    // No tab has the doc: Open brings one up, at the comment.
    await appPage.bringToFront();
    const [docTab] = await Promise.all([
      session.context.waitForEvent('page', { timeout: 30_000 }),
      open(first.text).click(),
    ]);
    closeAfterTest(docTab);
    await docTab.locator('.kix-appview-editor').waitFor({ timeout: 60_000 });
    expect(docTab.url()).toContain(`/document/d/${fixture.docId}/`);
    await expect.poll(() => activeCommentId(docTab), { message: 'the first comment is selected in the new tab', timeout: 45_000 })
      .toBe(first.discoId);
    expect(docTabs()).toHaveLength(1);

    // A second Open, for another comment, selects it in the same tab without a reload.
    await markDocument(docTab);
    await appPage.bringToFront();
    await open(second.text).click();
    await expect.poll(() => activeCommentId(docTab), { message: 'the second comment is selected in the same tab', timeout: 45_000 })
      .toBe(second.discoId);
    expect(docTabs()).toHaveLength(1);
    await expectNotReloaded(docTab);

    // With that tab closed, Open brings up a new one. It must not act on the tab that is gone.
    await docTab.close();
    await appPage.bringToFront();
    const [again] = await Promise.all([
      session.context.waitForEvent('page', { timeout: 30_000 }),
      open(first.text).click(),
    ]);
    closeAfterTest(again);
    await again.locator('.kix-appview-editor').waitFor({ timeout: 60_000 });
    await expect.poll(() => activeCommentId(again), { message: 'the comment is selected in the replacement tab', timeout: 45_000 })
      .toBe(first.discoId);
    expect(docTabs()).toHaveLength(1);
  });

  test('a doc tab that moved on to another doc is not used again: Open brings up a new tab', async ({ appPage, docsPage, owner, session }) => {
    const fixture = getFixtureDoc('threads');
    const other = getFixtureDoc('tabs');
    const thread = fixture.threads.commentOwnerOpen;
    await openGoogleDoc(docsPage, other.docId);
    await gotoComments(appPage, await ensureTracked(owner, fixture.docId));
    await showAllThreads(appPage);
    const open = threadRow(appPage, thread.text).getByTitle('Open the document at this comment');
    const tabsWith = (docId: string) => session.context.pages().filter((p) => p.url().includes(`/document/d/${docId}/`));

    // Open brings up a tab for the threads doc.
    await appPage.bringToFront();
    const [docTab] = await Promise.all([session.context.waitForEvent('page', { timeout: 30_000 }), open.click()]);
    closeAfterTest(docTab);
    await expect.poll(() => activeCommentId(docTab), { timeout: 45_000 }).toBe(thread.discoId);

    // That tab then goes to another doc.
    await openGoogleDoc(docTab, other.docId);
    expect(tabsWith(fixture.docId)).toHaveLength(0);

    // Open must not take over the tab that left: it brings up a new one, and the other doc stays where it is.
    await appPage.bringToFront();
    const [fresh] = await Promise.all([session.context.waitForEvent('page', { timeout: 30_000 }), open.click()]);
    closeAfterTest(fresh);
    await fresh.locator('.kix-appview-editor').waitFor({ timeout: 60_000 });
    await expect.poll(() => activeCommentId(fresh), { timeout: 45_000 }).toBe(thread.discoId);
    expect(tabsWith(fixture.docId)).toHaveLength(1);
    expect(docTab.url()).toContain(`/document/d/${other.docId}/`);
  });

  // Version history replaces the doc's own view, and taking that tab over would
  // throw away the reader's place in it. So Open leaves such a tab alone.
  test('a doc tab showing version history is left alone: Open uses another tab until the history is closed', async ({ appPage, docsPage, owner, session }) => {
    const fixture = getFixtureDoc('threads');
    const { commentOwnerOpen: first, commentOwnerSecond: second } = fixture.threads;
    await openGoogleDoc(docsPage, fixture.docId);
    await gotoComments(appPage, await ensureTracked(owner, fixture.docId));
    await showAllThreads(appPage);
    const open = (text: string) => threadRow(appPage, text).getByTitle('Open the document at this comment');
    const history = docsPage.locator('.docs-revisions-chromecover-content');

    // Open version history in the Docs tab, from the keyboard. A freshly
    // loaded editor can ignore the first press, so press until it opens.
    await emulateFocus(docsPage);
    await expect.poll(async () => {
      if (await history.isVisible()) return true;
      await docsPage.locator('.kix-appview-editor').click({ position: { x: 300, y: 200 } });
      await docsPage.keyboard.press('Control+Alt+Shift+H');
      return false;
    }, { message: 'version history opens', intervals: [2000], timeout: 30_000 }).toBe(true);
    try {
      // Open brings up a new tab at the comment, and the history tab keeps its view.
      const openInNewTab = async (text: string, discoId: string) => {
        const [tab] = await Promise.all([
          session.context.waitForEvent('page', { timeout: 30_000 }),
          open(text).click(),
        ]);
        closeAfterTest(tab);
        await expect.poll(() => activeCommentId(tab), { message: 'the comment is selected in the new tab', timeout: 60_000 })
          .toBe(discoId);
        await expect(history).toBeVisible();
        return tab;
      };
      const tab = await openInNewTab(first.text, first.discoId);

      // With that tab closed, the next Open again leaves the history tab alone.
      await tab.close();
      const secondTab = await openInNewTab(second.text, second.discoId);
      await secondTab.close();

      // Leave version history with its back arrow, which doesn't load the page again.
      await markDocument(docsPage);
      await docsPage.locator('.docs-revisions-chromecover-content [aria-label="Back"]').click();
      await expect(history).toBeHidden({ timeout: 30_000 });
    } finally {
      // After a failure, leave the Docs tab on the doc's own page for the next test.
      if (await history.isVisible()) await openGoogleDoc(docsPage, fixture.docId);
    }

    // Without the history view, and with the other doc tabs closed, Open
    // selects the comment in the doc tab that is open.
    await open(first.text).click();
    await expect.poll(() => activeCommentId(docsPage), { message: 'the comment is selected in the doc tab', timeout: 45_000 })
      .toBe(first.discoId);
    await expectNotReloaded(docsPage);
  });
});
