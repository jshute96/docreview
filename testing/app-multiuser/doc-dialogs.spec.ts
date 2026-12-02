/**
 * The dialogs opened from the doc list: Edit Document, the bulk edit dialog
 * behind "Edit All", and Help. As the reviewer, on the six fixture files.
 *
 * Nothing is written to Google. The docreview state the tests set is cleared
 * afterwards (see doc-list-state.ts).
 */

import * as fs from 'fs';
import * as path from 'path';
import { DocRole, DocStatus } from '@prisma/client';
import type { Locator, Page } from '@playwright/test';
import { getFixtureDoc, type FixtureName } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { PROJECT_ROOT } from '../shared/test-env';
import { test, expect, gotoComments } from './fixtures';
import {
  NOTES, LABEL_A, LABEL_B, DOC_FILTER, arrange, reset, gotoDocList, docRow,
} from './doc-list-state';

const EDIT = 'Edit document labels and notes';

/** A doc's docreview record, with the names of its labels. */
async function docState(docId: string) {
  const doc = await getTestDb().doc.findUnique({ where: { docId }, include: { labels: { include: { label: true } } } });
  if (!doc) throw new Error(`doc ${docId} is not in the test database`);
  return {
    role: doc.role, status: doc.status, isStarred: doc.isStarred, notes: doc.notes,
    labels: doc.labels.map((l) => l.label.name).sort(),
  };
}

/** Fill in every control of the open Edit Document dialog. */
async function changeEverything(dialog: Locator, notes: string): Promise<void> {
  await dialog.getByRole('button', { name: 'Author', exact: true }).click();
  await dialog.getByRole('button', { name: 'Inbox', exact: true }).click();
  await dialog.getByTitle('Toggle starred state').click();
  await dialog.getByRole('button', { name: LABEL_A, exact: true }).click();
  await dialog.getByPlaceholder('Add notes…').fill(notes);
}

test.describe('Doc list dialogs', () => {
  test.afterEach(async ({ reviewer }) => { await reset(reviewer); });

  test('Edit Document: Cancel discards the changes, Save stores them and updates another tab', async ({ reviewer }) => {
    const page = reviewer.page;
    const { docIds } = await arrange(reviewer);
    const docId = docIds.scratch;
    const other = await reviewer.context.newPage();
    await gotoDocList(page);
    await gotoDocList(other);
    const dialog = page.getByRole('dialog');
    const before = await docState(docId);
    expect(before).toEqual({ role: DocRole.REVIEWER, status: DocStatus.INBOX, isStarred: false, notes: null, labels: [] });

    await docRow(page, docId).getByTitle(EDIT).click();
    await expect(dialog.getByRole('heading', { name: 'Edit Document' })).toBeVisible();
    await expect(dialog.getByTitle('Open document')).toHaveText(getFixtureDoc('scratch').title);
    // The label picker lists the labels in their order.
    const labelButtons = dialog.getByRole('button', { name: /^Fixture-[AB]$/ });
    await expect(labelButtons).toHaveText([LABEL_A, LABEL_B]);

    // The notes box grows with its text.
    const notesBox = dialog.getByPlaceholder('Add notes…');
    const oneLine = await notesBox.evaluate((el) => el.clientHeight);
    await changeEverything(dialog, 'First line\nSecond line\nThird line');
    expect(await notesBox.evaluate((el) => el.clientHeight)).toBeGreaterThan(oneLine);

    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    expect(await docState(docId)).toEqual(before);

    // Opened again, the dialog shows the stored state, not the discarded edits.
    await docRow(page, docId).getByTitle(EDIT).click();
    await expect(notesBox).toHaveValue('');
    await expect(dialog.getByTitle('Toggle starred state').locator('svg')).toHaveAttribute('fill', 'none');
    await changeEverything(dialog, 'Edited notes');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    expect(await docState(docId)).toEqual({
      role: DocRole.AUTHOR, status: DocStatus.ARCHIVED, isStarred: true, notes: 'Edited notes', labels: [LABEL_A],
    });

    // Archived now, so it leaves the Inbox view in both tabs. With the Inbox
    // filter off, the other tab shows the saved state.
    await expect(docRow(page, docId)).toHaveCount(0);
    await expect(docRow(other, docId)).toHaveCount(0);
    await other.getByTitle(DOC_FILTER.inbox).click();
    const otherRow = docRow(other, docId);
    await expect(otherRow.getByTitle('You are an author of this document')).toHaveCount(1);
    await expect(otherRow.getByTitle('Starred', { exact: true })).toHaveCount(1);
    await expect(otherRow.getByText(LABEL_A, { exact: true })).toHaveCount(1);
    await expect(otherRow.locator('p.truncate')).toHaveText('Notes: Edited notes');
    await other.close();
  });

  test('Edit Document opens from the comments page too, and saves from there', async ({ reviewer }) => {
    const page = reviewer.page;
    const { docIds } = await arrange(reviewer);
    await gotoComments(page, docIds.viewer);
    const dialog = page.getByRole('dialog');

    await page.getByTitle(EDIT).click();
    await expect(dialog.getByRole('heading', { name: 'Edit Document' })).toBeVisible();
    await dialog.getByPlaceholder('Add notes…').fill('From the comments page');
    await dialog.getByTitle('Toggle starred state').click();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
    expect(await docState(docIds.viewer)).toMatchObject({ isStarred: true, notes: 'From the comments page' });
    await expect(page.getByText('From the comments page')).toBeVisible();
  });

  test('Edit All: select docs in the list, then set, clear and append for all of them', async ({ reviewer }) => {
    const page = reviewer.page;
    const { docIds } = await arrange(reviewer);
    await gotoDocList(page);
    // Narrow the list to the fixture files. The archived one is not shown.
    await page.getByTitle('Filter by regex or substring').fill('Docreview fixture:');
    await page.getByTitle('Edit all currently displayed documents').click();
    const dialog = page.getByRole('dialog');
    const heading = dialog.getByRole('heading');
    await expect(heading).toBeVisible();
    const item = (name: FixtureName) => dialog.locator(`a[href="/comments/${docIds[name]}"]`);
    const rows = dialog.locator('a[href^="/comments/"]');
    // The dialog starts with every doc the list shows. The account may track
    // other docs with a matching title, so take those out first.
    const ours = new Set(Object.values(docIds).map((id) => `/comments/${id}`));
    const hrefs = await rows.evaluateAll((links) => links.map((a) => a.getAttribute('href') ?? ''));
    await expect(heading).toHaveText(`Edit ${hrefs.length} Documents`);
    for (const href of hrefs.filter((h) => !ours.has(h))) {
      await dialog.locator(`a[href="${href}"]`).locator('xpath=preceding-sibling::button').click();
    }
    await expect(heading).toHaveText('Edit 5 Documents');

    // The X on a row takes that doc out.
    await dialog.getByRole('button', { name: `Remove ${getFixtureDoc('viewer').title}` }).click();
    await expect(item('viewer')).toHaveCount(0);
    await expect(heading).toHaveText('Edit 4 Documents');

    // A click selects one doc, and the edit then applies to the selection only.
    await item('scratch').click();
    await expect(heading).toHaveText('Edit 1 Document');
    // Delete removes the selected docs from the list.
    await page.keyboard.press('Delete');
    await expect(item('scratch')).toHaveCount(0);
    await expect(heading).toHaveText('Edit 3 Documents');

    // Shift+click selects a range: here from the first row to the last.
    await rows.first().click();
    await rows.last().click({ modifiers: ['Shift'] });
    await expect(heading).toHaveText('Edit 3 Documents');
    // Ctrl+click toggles one doc. Leave `threads` and `tabs` selected.
    await item('sheet').click({ modifiers: ['Control'] });
    await expect(heading).toHaveText('Edit 2 Documents');

    // Neither doc is an author, so one click on Author means "set".
    await dialog.getByRole('button', { name: 'Author', exact: true }).click();
    // `threads` has label A, `tabs` has A and B. One click on a label that all
    // selected docs have means "clear"; on a label that only some have, "set".
    await dialog.getByRole('button', { name: LABEL_A, exact: true }).click();
    await dialog.getByRole('button', { name: LABEL_B, exact: true }).click();
    await dialog.getByPlaceholder('Append notes...').fill('Appended line');
    await dialog.getByRole('button', { name: 'Save Changes' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Updated 2 documents')).toBeVisible();

    expect(await docState(docIds.threads)).toEqual({
      role: DocRole.AUTHOR, status: DocStatus.INBOX, isStarred: true, labels: [LABEL_B],
      notes: `${NOTES}\nAppended line`, // added on a new line after the existing notes
    });
    expect(await docState(docIds.tabs)).toEqual({
      role: DocRole.AUTHOR, status: DocStatus.INBOX, isStarred: false, labels: [LABEL_B], notes: 'Appended line',
    });
    // Docs that were removed from the list or not selected are unchanged.
    for (const name of ['viewer', 'scratch'] as const) {
      expect(await docState(docIds[name]), name).toEqual({
        role: DocRole.REVIEWER, status: DocStatus.INBOX, isStarred: false, labels: [], notes: null,
      });
    }
    expect(await docState(docIds.sheet)).toMatchObject({ role: DocRole.AUTHOR, labels: [], notes: null });
    // The list shows the new state without a reload.
    await expect(docRow(page, docIds.tabs).getByTitle('You are an author of this document')).toHaveCount(1);
  });

  test('Edit All: a control cycles through the states that would change something, and shows a mixed selection', async ({ reviewer }) => {
    const page = reviewer.page;
    const { docIds } = await arrange(reviewer);
    await gotoDocList(page);
    await page.getByTitle('Filter by regex or substring').fill('Docreview fixture:');
    await page.getByTitle('Edit all currently displayed documents').click();
    const dialog = page.getByRole('dialog');
    const heading = dialog.getByRole('heading');
    await expect(heading).toBeVisible();
    const item = (name: FixtureName) => dialog.locator(`a[href="/comments/${docIds[name]}"]`);

    // Select `scratch` and take it out with Backspace.
    await item('scratch').click();
    await expect(heading).toHaveText('Edit 1 Document');
    await page.keyboard.press('Backspace');
    await expect(item('scratch')).toHaveCount(0);
    // Select `threads` (starred) and `tabs` (not starred).
    await item('threads').click();
    await item('tabs').click({ modifiers: ['Control'] });
    await expect(heading).toHaveText('Edit 2 Documents');

    // The marker on a control: "?" for a mixed selection, "+" for set, "-" for clear, none when all docs agree.
    const star = dialog.getByTitle('Set starred state');
    const status = dialog.getByTitle('Set Inbox vs Archived state');
    const mixed = (control: typeof star) => control.locator('svg.fill-white');
    const plus = (control: typeof star) => control.locator('span.bg-blue-600 svg');
    const minus = (control: typeof star) => control.locator('span.bg-blue-600 div');
    await expect(mixed(star)).toHaveCount(1);
    await expect(mixed(status)).toHaveCount(0);
    await expect(status.locator('span.bg-blue-600')).toHaveCount(0);

    // Star, on a mixed selection: set, then clear, then back to unchanged.
    await star.click();
    await expect(plus(star)).toHaveCount(1);
    await star.click();
    await expect(minus(star)).toHaveCount(1);
    await star.click();
    await expect(star.locator('span.bg-blue-600')).toHaveCount(0);
    await expect(mixed(star)).toHaveCount(1);
    await star.click();
    await star.click(); // leave it on "clear"
    await expect(minus(star)).toHaveCount(1);

    // Both docs are in the Inbox, so "set" would change nothing: one click goes straight to "clear".
    await status.click();
    await expect(minus(status)).toHaveCount(1);
    await status.click();
    await expect(status.locator('span.bg-blue-600')).toHaveCount(0);
    await status.click();
    await expect(minus(status)).toHaveCount(1);

    await dialog.getByRole('button', { name: 'Save Changes' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Updated 2 documents')).toBeVisible();
    expect(await docState(docIds.threads)).toMatchObject({ isStarred: false, status: DocStatus.ARCHIVED, labels: [LABEL_A], notes: NOTES });
    expect(await docState(docIds.tabs)).toMatchObject({ isStarred: false, status: DocStatus.ARCHIVED, labels: [LABEL_A, LABEL_B] });
    expect(await docState(docIds.scratch)).toMatchObject({ isStarred: false, status: DocStatus.INBOX });
  });

  test('Help: pages can be turned with the buttons, the page list and the arrow keys', async ({ reviewer }) => {
    const page = reviewer.page;
    await arrange(reviewer);
    await gotoDocList(page);
    const dialog = page.getByRole('dialog');
    const heading = dialog.getByRole('heading');
    const openHelp = async (from: Page) => {
      await from.getByTitle('More options').click();
      await from.getByRole('menuitem', { name: 'Help', exact: true }).click();
    };

    await openHelp(page);
    // The page list in public/help/pages.json gives the order and the titles.
    const help = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'help', 'pages.json'), 'utf-8')) as { title: string }[];
    const last = help.length - 1;
    expect(help.length).toBeGreaterThan(3);
    const title = (index: number) => `Docreview help: ${help[index].title}`;
    const position = (index: number) => dialog.getByText(`${index + 1} / ${help.length}`);
    await expect(heading).toHaveText(title(0));
    await expect(position(0)).toBeVisible();
    await expect(dialog.getByTitle('Previous page')).toBeDisabled();
    // The page's markdown is rendered inside the frame.
    const content = dialog.frameLocator('iframe').locator('#content');
    await expect(content.locator('h1, h2').first()).toBeVisible();
    await expect(content).not.toContainText('# ');

    await dialog.getByTitle('Next page').click();
    await expect(heading).toHaveText(title(1));
    await expect(position(1)).toBeVisible();
    await dialog.getByTitle('Previous page').click();
    await expect(heading).toHaveText(title(0));

    // Jump to the page before the last two through the page list.
    await dialog.getByRole('combobox').click();
    await page.getByRole('option', { name: help[last - 2].title, exact: true }).click();
    await expect(heading).toHaveText(title(last - 2));
    await expect(position(last - 2)).toBeVisible();

    await heading.click(); // keys go to the dialog, not the page list
    await page.keyboard.press('ArrowRight');
    await expect(heading).toHaveText(title(last - 1));
    await page.keyboard.press('ArrowRight');
    await expect(heading).toHaveText(title(last));
    await expect(dialog.getByTitle('Next page')).toBeDisabled();
    await page.keyboard.press('ArrowLeft');
    await expect(heading).toHaveText(title(last - 1));

    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();
    // Opened again, Help starts at the first page.
    await openHelp(page);
    await expect(heading).toHaveText(title(0));
  });
});
