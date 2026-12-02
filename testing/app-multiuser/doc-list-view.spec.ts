/**
 * The doc list page with the six fixture files, as the reviewer: what a row
 * shows, sorting, filters, search, row actions and the toolbar.
 *
 * Nothing is written to Google. Each test gives the fixture files a known
 * docreview state (star, notes, labels, role, Inbox status) through the
 * docreview API, and the state is cleared again afterwards.
 */

import { DocStatus } from '@prisma/client';
import type { Locator, Page } from '@playwright/test';
import { getFixtureDoc, type FixtureName } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { test, expect } from './fixtures';
import {
  NAMES, NOTES, LABEL_A, LABEL_B, DOC_FILTER, arrange, reset, gotoDocList, docLink, docRow, type DocIds,
} from './doc-list-state';

/** Check that, of the six fixture files, the list shows exactly these. */
async function expectListed(page: Page, docIds: DocIds, listed: FixtureName[]): Promise<void> {
  for (const name of NAMES) {
    await expect(docLink(page, docIds[name]), name).toHaveCount(listed.includes(name) ? 1 : 0);
  }
}

/** The fixture files in the order the list shows them. */
async function listedOrder(page: Page, docIds: DocIds): Promise<FixtureName[]> {
  const hrefs = await page.locator('tbody a[href^="/comments/"]').evaluateAll((links) => links.map((a) => a.getAttribute('href')));
  const byHref = new Map(NAMES.map((name) => [`/comments/${docIds[name]}`, name]));
  return hrefs.flatMap((href) => (href && byHref.has(href) ? [byHref.get(href)!] : []));
}

/** The numbers in one of the three count columns (1 = unread, 2 = inbox, 3 = open), top to bottom. An empty cell is 0. */
async function countColumn(page: Page, column: 1 | 2 | 3): Promise<number[]> {
  const texts = await page.locator(`tbody tr td:nth-child(${column + 2})`).allTextContents();
  return texts.map((t) => Number(t.trim() || 0));
}

const without = (...names: FixtureName[]) => NAMES.filter((n) => !names.includes(n));

test.describe('Doc list page', () => {
  test.afterEach(async ({ reviewer }) => { await reset(reviewer); });

  test('a row shows the type, title, role, star, labels, notes and its buttons', async ({ reviewer }) => {
    const page = reviewer.page;
    const { docIds } = await arrange(reviewer);
    await gotoDocList(page);
    await expect(page).toHaveTitle('Docreview: Inbox');

    const threads = docRow(page, docIds.threads);
    await expect(docLink(page, docIds.threads)).toHaveText(getFixtureDoc('threads').title);
    await expect(threads.getByRole('img', { name: 'Google Doc', exact: true })).toHaveCount(1);
    await expect(threads.getByTitle('Starred', { exact: true })).toHaveCount(1);
    await expect(threads.getByText(LABEL_A, { exact: true })).toHaveCount(1);
    await expect(threads.getByText(LABEL_B, { exact: true })).toHaveCount(0);
    // Notes are shown on one line, with the full text in the tooltip.
    const notes = threads.locator('p.truncate');
    await expect(notes).toHaveText('Notes: Budget review notes Second line of notes');
    await expect(notes).toHaveAttribute('title', NOTES);
    await expect(threads.getByTitle('You are an author of this document')).toHaveCount(0);
    await expect(threads.getByTitle('Open this document')).toHaveAttribute('href', new RegExp(getFixtureDoc('threads').docId));
    await expect(threads.getByTitle('Edit document labels and notes')).toHaveCount(1);
    await expect(threads.getByTitle('Archive this document')).toHaveCount(1);

    const tabs = docRow(page, docIds.tabs);
    await expect(tabs.getByTitle('Not starred', { exact: true })).toHaveCount(1);
    await expect(tabs.getByText(LABEL_A, { exact: true })).toHaveCount(1);
    await expect(tabs.getByText(LABEL_B, { exact: true })).toHaveCount(1);
    await expect(tabs.locator('p.truncate')).toHaveCount(0);

    await expect(docRow(page, docIds.sheet).getByTitle('You are an author of this document')).toHaveText('Author');
    // The archived file is not in the default Inbox view.
    await expectListed(page, docIds, without('slides'));
  });

  test('column headers sort the list, and a second click reverses the order', async ({ reviewer }) => {
    const page = reviewer.page;
    const { docIds } = await arrange(reviewer);
    await gotoDocList(page);
    const shown = without('slides');
    const header = (name: string) => page.locator('thead button', { hasText: name });

    // Default: latest comment activity first.
    await expect(header('Last Change')).toContainText('↓');
    const rows = await getTestDb().doc.findMany({ where: { docId: { in: shown.map((n) => docIds[n]) } } });
    const activity = (name: FixtureName) => rows.find((r) => r.docId === docIds[name])?.lastCommentActivity?.getTime() ?? 0;
    const order = await listedOrder(page, docIds);
    expect(new Set(order.map(activity)).size, 'the fixture files differ in their last activity').toBeGreaterThan(1);
    expect(order.map(activity)).toEqual(order.map(activity).sort((a, b) => b - a));
    await header('Last Change').click();
    await expect(header('Last Change')).toContainText('↑');
    const reversed = await listedOrder(page, docIds);
    expect(reversed.map(activity)).toEqual(reversed.map(activity).sort((a, b) => a - b));

    // Title: A to Z first, then Z to A.
    const title = (name: FixtureName) => getFixtureDoc(name).title;
    const byTitle = [...shown].sort((a, b) => title(a).localeCompare(title(b)));
    await header('Title').click();
    await expect(header('Title')).toContainText('↑');
    await expect.poll(() => listedOrder(page, docIds)).toEqual(byTitle);
    await header('Title').click();
    await expect(header('Title')).toContainText('↓');
    await expect.poll(() => listedOrder(page, docIds)).toEqual([...byTitle].reverse());

    // The three count columns: highest first, then lowest first.
    for (const [name, column] of [['Unread', 1], ['Inbox', 2], ['Open', 3]] as const) {
      await header(name).click();
      await expect(header(name)).toContainText('↓');
      const down = await countColumn(page, column);
      expect(down, `${name}, first click`).toEqual([...down].sort((a, b) => b - a));
      await header(name).click();
      await expect(header(name)).toContainText('↑');
      const up = await countColumn(page, column);
      expect(up, `${name}, second click`).toEqual([...up].sort((a, b) => a - b));
    }
    // The inbox and open counts differ between the fixture files, so those
    // sorts had something to order. (Unread counts may all be zero here.
    // doc-list.spec.ts checks that column's value.)
    expect(new Set(await countColumn(page, 2)).size).toBeGreaterThan(1);
    expect(new Set(await countColumn(page, 3)).size).toBeGreaterThan(1);
  });

  test('filters include and exclude docs, combine, and set the page title', async ({ reviewer }) => {
    const page = reviewer.page;
    const { docIds } = await arrange(reviewer);
    const starred = page.getByRole('button', { name: 'Filter by starred' });
    const label = (name: string) => page.getByTitle('Filter by label').filter({ hasText: name });
    /** A fresh page, where every filter is at its default, then quick clicks on one filter. */
    const withClicks = async (button: Locator, clicks: number) => {
      await gotoDocList(page);
      for (let i = 0; i < clicks; i++) await button.click();
    };

    // Inbox starts on "include". The first click on a filter that is already
    // active turns it off. From there, two quick clicks reach "exclude".
    await gotoDocList(page);
    await expectListed(page, docIds, without('slides'));
    await withClicks(page.getByTitle(DOC_FILTER.inbox), 1);
    await expectListed(page, docIds, NAMES);
    await expect(page).toHaveTitle('Docreview: All docs');
    await withClicks(page.getByTitle(DOC_FILTER.inbox), 3);
    await expectListed(page, docIds, ['slides']);
    await expect(page).toHaveTitle('Docreview: !Inbox');

    // Author, Starred and Comments start off: one click includes, two exclude.
    await withClicks(page.getByTitle(DOC_FILTER.author), 1);
    await expectListed(page, docIds, ['sheet']);
    await expect(page).toHaveTitle('Docreview: Author');
    await withClicks(page.getByTitle(DOC_FILTER.author), 2);
    await expectListed(page, docIds, without('sheet', 'slides'));
    await expect(page).toHaveTitle('Docreview: !Author');

    await withClicks(starred, 1);
    await expectListed(page, docIds, ['threads']);
    await expect(page).toHaveTitle('Docreview: Starred');
    await withClicks(starred, 2);
    await expectListed(page, docIds, without('threads', 'slides'));

    // `scratch` and `viewer` have no open comments that the reviewer can see.
    // (A write test that died before closing its thread in Google leaves one on `scratch`.)
    const openOnScratch = await getTestDb().comment.count({ where: { docId: docIds.scratch, resolved: false } });
    expect(openOnScratch, 'open threads recorded for the scratch doc').toBe(0);
    await withClicks(page.getByTitle(DOC_FILTER.comments), 1);
    await expectListed(page, docIds, ['threads', 'tabs', 'sheet']);
    await expect(page).toHaveTitle('Docreview: Comments');
    await withClicks(page.getByTitle(DOC_FILTER.comments), 2);
    await expectListed(page, docIds, ['viewer', 'scratch']);

    // Labels: a doc must have all included labels, and none of the excluded ones.
    await withClicks(label(LABEL_A), 1);
    await expectListed(page, docIds, ['threads', 'tabs']);
    await expect(page).toHaveTitle(`Docreview: ${LABEL_A}`);
    await label(LABEL_B).click();
    await expectListed(page, docIds, ['tabs']);
    await expect(page).toHaveTitle(`Docreview: ${LABEL_A}, ${LABEL_B}`);
    // Label B to "exclude": off first (a slow click), then two quick clicks.
    await page.waitForTimeout(1200);
    await label(LABEL_B).click();
    await expectListed(page, docIds, ['threads', 'tabs']);
    await label(LABEL_B).click();
    await label(LABEL_B).click();
    await expectListed(page, docIds, ['threads']);
    await expect(page).toHaveTitle(`Docreview: ${LABEL_A}, !${LABEL_B}`);

    // Filters of different kinds combine too.
    await starred.click();
    await starred.click();
    await expectListed(page, docIds, []);
    await expect(page.getByText('No docs match the current filters.')).toBeVisible();

    // A click more than a second after the last one turns an active filter off
    // instead of moving it to the next state.
    await withClicks(starred, 1);
    await expectListed(page, docIds, ['threads']);
    await page.waitForTimeout(1200);
    await starred.click();
    await expectListed(page, docIds, without('slides'));
    await expect(page).toHaveTitle('Docreview: Inbox');
  });

  test('search matches titles and notes, as a substring or a regex, and highlights the match', async ({ reviewer }) => {
    const page = reviewer.page;
    const { docIds } = await arrange(reviewer);
    await gotoDocList(page);
    const search = page.getByTitle('Filter by regex or substring');

    // A substring of a title, in any letter case.
    await search.fill('FIXTURE: TABS');
    await expectListed(page, docIds, ['tabs']);
    await expect(docLink(page, docIds.tabs).locator('mark')).toHaveText('fixture: tabs');
    await expect(page).toHaveTitle('Docreview: "FIXTURE: TABS"');

    // Text that is only in a doc's notes.
    await search.fill('budget review');
    await expectListed(page, docIds, ['threads']);
    await expect(docRow(page, docIds.threads).locator('p.truncate mark')).toHaveText('Budget review');

    // A regex.
    await search.fill('fixture: (sheet|scratch)$');
    await expectListed(page, docIds, ['sheet', 'scratch']);
    await expect(docLink(page, docIds.sheet).locator('mark')).toHaveText('fixture: sheet');

    // Nothing matches.
    await search.fill('no-such-document-zzz');
    await expectListed(page, docIds, []);
    await expect(page.getByText('No docs match the current filters.')).toBeVisible();

    await page.getByTitle('Clear search').click();
    await expect(search).toHaveValue('');
    await expectListed(page, docIds, without('slides'));
  });

  test('star, archive and edit in a row are saved and reach another open tab', async ({ reviewer }) => {
    const page = reviewer.page;
    const { docIds } = await arrange(reviewer);
    const other = await reviewer.context.newPage();
    await gotoDocList(page);
    await gotoDocList(other);
    const doc = () => getTestDb().doc.findUnique({ where: { docId: docIds.scratch } });
    const row = docRow(page, docIds.scratch);
    const otherRow = docRow(other, docIds.scratch);

    await row.getByTitle('Not starred', { exact: true }).click();
    await expect(row.getByTitle('Starred', { exact: true })).toHaveCount(1);
    await expect.poll(async () => (await doc())?.isStarred).toBe(true);
    await expect(otherRow.getByTitle('Starred', { exact: true })).toHaveCount(1);

    await row.getByTitle('Starred', { exact: true }).click();
    await expect.poll(async () => (await doc())?.isStarred).toBe(false);
    await expect(otherRow.getByTitle('Not starred', { exact: true })).toHaveCount(1);

    // Edit opens the dialog for that doc.
    await row.getByTitle('Edit document labels and notes').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Edit Document' })).toBeVisible();
    await expect(dialog).toContainText(getFixtureDoc('scratch').title);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();

    // Archive takes the row out of the Inbox view in both tabs.
    await row.getByTitle('Archive this document').click();
    await expect.poll(async () => (await doc())?.status).toBe(DocStatus.ARCHIVED);
    await expect(row).toHaveCount(0);
    await expect(otherRow).toHaveCount(0);

    // With the Inbox filter turned off the other tab lists it, and can move it back.
    await other.getByTitle(DOC_FILTER.inbox).click();
    await otherRow.getByTitle('Move to inbox').click();
    await expect.poll(async () => (await doc())?.status).toBe(DocStatus.INBOX);
    await expect(row).toHaveCount(1);
    await other.close();
  });

  test('toolbar buttons open their dialogs, and the menu lists its actions', async ({ reviewer }) => {
    const page = reviewer.page;
    await arrange(reviewer);
    await gotoDocList(page);
    const dialog = page.getByRole('dialog');
    const close = async () => {
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    };

    await page.getByTitle('Add a Google Drive document by URL or doc ID').click();
    await expect(dialog.getByRole('heading', { name: 'Add Document' })).toBeVisible();
    await close();

    await page.getByTitle('Scan Drive or Gmail for documents to add').click();
    await expect(dialog.getByRole('heading', { name: 'Load from Drive or Gmail' })).toBeVisible();
    await close();

    await page.getByTitle('Create or edit labels').click();
    await expect(dialog.getByRole('heading', { name: 'Manage Labels' })).toBeVisible();
    await close();

    await page.getByTitle('More options').click();
    const items = [
      'Help', 'Refresh from Drive', 'Refresh from Gmail', 'Refresh selected', 'Full refresh',
      'Add doc page', 'Chrome extension', 'Clear cache', 'Delete all data', 'Sign out',
    ];
    await expect(page.getByRole('menuitem')).toHaveText(items);
    for (const item of items) {
      await expect(page.getByRole('menuitem', { name: item, exact: true }), item).toBeEnabled();
    }
    await page.getByRole('menuitem', { name: 'Help', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: /Docreview help:/ })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();
  });
});
