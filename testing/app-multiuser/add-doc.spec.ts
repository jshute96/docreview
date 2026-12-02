/**
 * Adding documents: the Add page, the Add dialog on the doc list, and the
 * `/open` link that sends a doc to its comments page or to the Add page.
 *
 * As the reviewer, with the `sheet`, `slides`, `markdown` and `markdownAlias` fixture files. Nothing is
 * written to Google. The tests remove the reviewer's docreview record of a
 * file and add it again, and the files are tracked again afterwards.
 */

import { DocStatus } from '@prisma/client';
import type { Page } from '@playwright/test';
import { getFixtureDoc, type FixtureName } from '../shared/fixtures-file';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, ensureTracked, type TestUser } from './fixtures';
import { LABEL_A, reset, gotoDocList, docLink, makeLabel, trackedDoc as tracked } from './doc-list-state';

const KIND_PATH: Partial<Record<FixtureName, string>> = { sheet: 'spreadsheets', slides: 'presentation' };
const fileUrl = (name: FixtureName) => `https://docs.google.com/${KIND_PATH[name]}/d/${getFixtureDoc(name).docId}/edit`;

/** Remove the user's docreview record of a fixture file, if there is one. */
async function untrack(user: TestUser, name: FixtureName): Promise<void> {
  const doc = await tracked(user, name);
  if (!doc) return;
  const res = await user.api.delete(`${TEST_BASE_URL}/api/docs/${doc.docId}`);
  expect(res.ok(), `removing ${name} returned ${res.status()}`).toBe(true);
}

/** Load the Add page and wait until its form responds. */
async function gotoAdd(page: Page, query = ''): Promise<void> {
  await page.goto(`${TEST_BASE_URL}/add${query}`);
  await page.waitForLoadState('networkidle');
}

test.describe('Adding documents', () => {
  test.afterEach(async ({ reviewer }) => {
    await reset(reviewer);
    for (const name of ['sheet', 'slides', 'markdown', 'markdownAlias'] as const) await ensureTracked(reviewer, getFixtureDoc(name).docId);
  });

  test('Add page: a pasted URL is checked, then added with its star, label, notes and Inbox choice', async ({ reviewer }) => {
    const page = reviewer.page;
    const fixture = getFixtureDoc('sheet');
    await reset(reviewer);
    await untrack(reviewer, 'sheet');
    await makeLabel(reviewer, LABEL_A);
    const list = await reviewer.context.newPage();
    await gotoDocList(list);
    await list.getByTitle('Inbox (unarchived) docs').click(); // show archived docs too

    await gotoAdd(page);
    await expect(page).toHaveTitle('Docreview: Add Document');
    const url = page.getByPlaceholder('URL or doc ID');
    const add = page.getByRole('button', { name: 'Add', exact: true });
    const addAndOpen = page.getByRole('button', { name: 'Add & Open' });
    await expect(add).toBeDisabled();
    await expect(addAndOpen).toBeDisabled();

    // Text that is not a doc link is refused.
    await url.fill('https://example.com/not-a-doc');
    await expect(page.locator('p.text-red-500')).toBeVisible();
    await expect(add).toBeDisabled();

    // A Sheets URL resolves to the file's title, and the buttons turn on.
    await url.fill(fileUrl('sheet'));
    await expect(page.getByTitle('Open document')).toHaveText(fixture.title, { timeout: 30_000 });
    await expect(page.getByTitle('Open document').getByRole('img', { name: 'Google Sheet', exact: true })).toHaveCount(1);
    await expect(page.locator('p.text-red-500')).toHaveCount(0);
    await expect(add).toBeEnabled();
    await expect(addAndOpen).toBeEnabled();

    await page.getByTitle('Not starred', { exact: true }).click();
    await page.getByRole('button', { name: LABEL_A, exact: true }).click();
    await page.getByPlaceholder('Add notes...').fill('Added from the Add page');
    await page.getByLabel('Add to Inbox').uncheck();
    await add.click();

    await expect(page.getByText(`Added "${fixture.title}"`)).toBeVisible({ timeout: 30_000 });
    const doc = await tracked(reviewer, 'sheet');
    expect(doc).toMatchObject({ isStarred: true, notes: 'Added from the Add page', status: DocStatus.ARCHIVED });
    expect(doc!.labels.map((l) => l.label.name)).toEqual([LABEL_A]);
    // The page names the doc it added, with a link to its comments, and the form is empty again.
    const added = page.locator('div', { hasText: /^Document added:/ }).last().getByRole('link');
    await expect(added).toHaveText(fixture.title);
    await expect(added).toHaveAttribute('href', `/comments/${doc!.docId}`);
    await expect(url).toHaveValue('');
    await expect(page.getByPlaceholder('Add notes...')).toHaveValue('');
    // The doc list in the other tab shows the new doc without a reload.
    await expect(docLink(list, doc!.docId)).toHaveCount(1);

    // The same file again, by its bare ID: the form offers an update instead.
    await url.fill(fixture.docId);
    await expect(page.getByText('This document already exists')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Open', exact: true })).toBeVisible();
    // The title now links to the doc's comments page.
    await expect(page.getByTitle(fixture.title, { exact: true })).toHaveAttribute('href', `/comments/${doc!.docId}`);
    await expect(page.getByRole('button', { name: 'Update & Open' })).toBeEnabled();
    await page.getByPlaceholder('Add notes...').fill('Updated from the Add page');
    await page.getByRole('button', { name: 'Update', exact: true }).click();
    await expect(page.getByText(`Updated "${fixture.title}"`)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('div', { hasText: /^Document updated:/ }).last().getByRole('link')).toHaveText(fixture.title);
    expect((await tracked(reviewer, 'sheet'))?.notes).toBe('Updated from the Add page');

    // Clear removes the summary of the last doc.
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(page.getByText('Document updated:')).toHaveCount(0);
    // It also empties a form that has been filled in.
    await url.fill(fixture.docId);
    await expect(page.getByText('This document already exists')).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(url).toHaveValue('');
    await expect(page.getByText('This document already exists')).toHaveCount(0);
    await list.close();
  });

  test('Add page: a doc given in the address is checked on load, and Add & Open goes to its comments', async ({ reviewer }) => {
    const page = reviewer.page;
    const fixture = getFixtureDoc('slides');
    await untrack(reviewer, 'slides');

    await gotoAdd(page, `?doc=${encodeURIComponent(fileUrl('slides'))}&notes=${encodeURIComponent('Notes from the link')}`);
    await expect(page.getByPlaceholder('URL or doc ID')).toHaveValue(fileUrl('slides'));
    await expect(page.getByTitle('Open document')).toHaveText(fixture.title, { timeout: 30_000 });
    await expect(page.getByPlaceholder('Add notes...')).toHaveValue('Notes from the link');
    const addAndOpen = page.getByRole('button', { name: 'Add & Open' });
    await expect(addAndOpen).toBeEnabled();

    await addAndOpen.click();
    await page.waitForURL(/\/comments\//, { timeout: 30_000 });
    const doc = await tracked(reviewer, 'slides');
    expect(page.url()).toBe(`${TEST_BASE_URL}/comments/${doc!.docId}`);
    // "Add to Inbox" is on unless it is turned off.
    expect(doc).toMatchObject({ status: DocStatus.INBOX, notes: 'Notes from the link', isStarred: false });
  });

  // Drive keeps the MIME type the uploader declared. Some clients send
  // text/x-markdown, which docreview records as text/markdown.
  for (const [name, label] of [['markdown', 'a Markdown file'], ['markdownAlias', 'a Markdown file stored as text/x-markdown']] as const) {
    test(`Add page: the Drive link of ${label} is checked and added, with a link to the Docs editor`, async ({ reviewer }) => {
      const page = reviewer.page;
      const fixture = getFixtureDoc(name);
      await untrack(reviewer, name);

      // Drive opens a Markdown file in its file preview, so that is the link people copy.
      await gotoAdd(page);
      await page.getByPlaceholder('URL or doc ID').fill(`https://drive.google.com/file/d/${fixture.docId}/view`);
      const title = page.getByTitle('Open document');
      await expect(title).toContainText(fixture.title.replace(/\.md$/, ''), { timeout: 30_000 });
      await expect(title.getByRole('img', { name: 'Markdown', exact: true })).toHaveCount(1);
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(page.locator('div', { hasText: /^Document added:/ }).last()).toBeVisible({ timeout: 30_000 });

      // The record opens the file in the Docs editor, where its comments are.
      expect(await tracked(reviewer, name)).toMatchObject({
        mimeType: 'text/markdown',
        driveUrl: expect.stringMatching(new RegExp(`^https://docs\\.google\\.com/document/d/${fixture.docId}/`)),
      });
    });
  }

  test('Add dialog on the doc list adds a doc, and the list shows it in each open tab', async ({ reviewer }) => {
    const page = reviewer.page;
    const fixture = getFixtureDoc('sheet');
    await untrack(reviewer, 'sheet');
    const other = await reviewer.context.newPage();
    await gotoDocList(page);
    await gotoDocList(other);

    await page.getByTitle('Add a Google Drive document by URL or doc ID').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Add Document' })).toBeVisible();
    const add = dialog.getByRole('button', { name: 'Add', exact: true });
    await expect(add).toBeDisabled();
    await dialog.getByPlaceholder('URL or doc ID').fill(fileUrl('sheet'));
    await expect(dialog.getByTitle('Open document')).toHaveText(fixture.title, { timeout: 30_000 });
    await add.click();

    await expect(dialog).toBeHidden({ timeout: 30_000 });
    await expect(page.getByText(`Added "${fixture.title}"`)).toBeVisible();
    const doc = await tracked(reviewer, 'sheet');
    expect(doc).toMatchObject({ status: DocStatus.INBOX });
    await expect(docLink(page, doc!.docId)).toHaveText(fixture.title);
    await expect(docLink(other, doc!.docId)).toHaveCount(1);

    // Opened for a doc that is tracked, the dialog becomes "Update Document".
    await page.getByTitle('Add a Google Drive document by URL or doc ID').click();
    await dialog.getByPlaceholder('URL or doc ID').fill(fixture.docId);
    await expect(dialog.getByRole('heading', { name: 'Update Document' })).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByRole('button', { name: 'Update', exact: true })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await other.close();
  });

  test('/open sends a tracked doc to its comments page and any other doc to the Add page', async ({ reviewer }) => {
    const page = reviewer.page;
    const docId = await ensureTracked(reviewer, getFixtureDoc('sheet').docId);
    await untrack(reviewer, 'slides');

    await page.goto(`${TEST_BASE_URL}/open?doc=${encodeURIComponent(fileUrl('sheet'))}`);
    await expect(page).toHaveURL(`${TEST_BASE_URL}/comments/${docId}`);

    // A bare file ID works as well as a URL.
    await page.goto(`${TEST_BASE_URL}/open?doc=${getFixtureDoc('sheet').docId}`);
    await expect(page).toHaveURL(`${TEST_BASE_URL}/comments/${docId}`);

    await page.goto(`${TEST_BASE_URL}/open?doc=${encodeURIComponent(fileUrl('slides'))}`);
    await expect(page).toHaveURL(`${TEST_BASE_URL}/add?doc=${encodeURIComponent(fileUrl('slides'))}`);
    await expect(page.getByTitle('Open document')).toHaveText(getFixtureDoc('slides').title, { timeout: 30_000 });

    await page.goto(`${TEST_BASE_URL}/open`);
    await expect(page).toHaveURL(`${TEST_BASE_URL}/add`);
  });
});
