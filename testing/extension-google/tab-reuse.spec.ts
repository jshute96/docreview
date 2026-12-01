/**
 * Which browser tab the Open button of a thread uses, on the `threads` fixture
 * doc: a new tab when the doc isn't open anywhere, the same tab after that, and
 * a new one again once that tab is closed.
 *
 * Read-only: nothing is written to Google. The tabs the test opens are closed
 * again, and the browser's Docs tab is left on another doc.
 */

import type { Page } from '@playwright/test';
import { getFixtureDoc } from '../shared/fixtures-file';
import { ensureTracked, gotoComments, showAllThreads, threadRow } from '../shared/docreview-app';
import { test, expect, openGoogleDoc, activeCommentId } from './fixtures';

/** Browser tabs the test opened, closed afterwards so none is left in the attached browser. */
const openedTabs: Page[] = [];

test.describe('Tab reuse for the Open button', () => {
  test.afterEach(async () => {
    for (const tab of openedTabs.splice(0)) await tab.close().catch(() => { /* already closed */ });
  });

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
    openedTabs.push(docTab);
    await docTab.locator('.kix-appview-editor').waitFor({ timeout: 60_000 });
    expect(docTab.url()).toContain(`/document/d/${fixture.docId}/`);
    await expect.poll(() => activeCommentId(docTab), { message: 'the first comment is selected in the new tab', timeout: 45_000 })
      .toBe(first.discoId);
    expect(docTabs()).toHaveLength(1);

    // A second Open, for another comment, selects it in the same tab without a reload.
    await docTab.evaluate(() => { (window as unknown as { __drStillHere?: boolean }).__drStillHere = true; });
    await appPage.bringToFront();
    await open(second.text).click();
    await expect.poll(() => activeCommentId(docTab), { message: 'the second comment is selected in the same tab', timeout: 45_000 })
      .toBe(second.discoId);
    expect(docTabs()).toHaveLength(1);
    expect(await docTab.evaluate(() => (window as unknown as { __drStillHere?: boolean }).__drStillHere)).toBe(true);

    // With that tab closed, Open brings up a new one. It must not act on the tab that is gone.
    await docTab.close();
    // Give the extension a moment to learn that the tab is gone. A click that
    // comes at once has been seen to do nothing (once, in a run of the whole suite).
    await appPage.waitForTimeout(1500);
    await appPage.bringToFront();
    const [again] = await Promise.all([
      session.context.waitForEvent('page', { timeout: 30_000 }),
      open(first.text).click(),
    ]);
    openedTabs.push(again);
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
    openedTabs.push(docTab);
    await expect.poll(() => activeCommentId(docTab), { timeout: 45_000 }).toBe(thread.discoId);

    // That tab then goes to another doc.
    await openGoogleDoc(docTab, other.docId);
    expect(tabsWith(fixture.docId)).toHaveLength(0);

    // Open must not take over the tab that left: it brings up a new one, and the other doc stays where it is.
    await appPage.bringToFront();
    const [fresh] = await Promise.all([session.context.waitForEvent('page', { timeout: 30_000 }), open.click()]);
    openedTabs.push(fresh);
    await fresh.locator('.kix-appview-editor').waitFor({ timeout: 60_000 });
    await expect.poll(() => activeCommentId(fresh), { timeout: 45_000 }).toBe(thread.discoId);
    expect(tabsWith(fixture.docId)).toHaveLength(1);
    expect(docTab.url()).toContain(`/document/d/${other.docId}/`);
  });
});
