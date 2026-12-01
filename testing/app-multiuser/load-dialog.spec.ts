/**
 * The Load dialog on the doc list: scan Google Drive for documents, pick some
 * of the ones found, and add them with a label, notes and a star.
 *
 * As the reviewer. The test removes the reviewer's docreview records of the
 * `sheet` and `slides` fixture files, so the scan has untracked files to find,
 * and both are tracked again afterwards. Nothing is written to Google, and
 * Gmail is not scanned.
 */

import { DocStatus } from '@prisma/client';
import { getFixtureDoc, type FixtureName } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, ensureTracked, type TestUser } from './fixtures';
import { LABEL_A, reset, gotoDocList, docLink } from './doc-list-state';

function tracked(user: TestUser, name: FixtureName) {
  return getTestDb().doc.findUnique({
    where: { userId_googleDocId: { userId: user.userId, googleDocId: getFixtureDoc(name).docId } },
    include: { labels: { include: { label: true } } },
  });
}

test.describe('Load dialog', () => {
  test.afterEach(async ({ reviewer }) => {
    await reset(reviewer);
    for (const name of ['sheet', 'slides', 'threads', 'viewer'] as const) await ensureTracked(reviewer, getFixtureDoc(name).docId);
  });

  test('a Drive scan lists untracked files, and Add imports the selected one with its label, notes and star', async ({ reviewer }) => {
    const page = reviewer.page;
    const sheet = getFixtureDoc('sheet');
    const slides = getFixtureDoc('slides');
    const threads = getFixtureDoc('threads');
    await reset(reviewer);
    await ensureTracked(reviewer, threads.docId);
    for (const name of ['sheet', 'slides'] as const) {
      const doc = await tracked(reviewer, name);
      if (doc) expect((await reviewer.api.delete(`${TEST_BASE_URL}/api/docs/${doc.docId}`)).ok()).toBe(true);
    }
    const label = await reviewer.api.post(`${TEST_BASE_URL}/api/labels`, { data: { name: LABEL_A } });
    expect(label.ok()).toBe(true);

    await gotoDocList(page);
    await page.getByTitle('Scan Drive or Gmail for documents to add').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Load from Drive or Gmail' })).toBeVisible();

    // The dialog offers a source, a time window and, for Drive, an ownership choice and shared drives.
    const drive = dialog.getByTitle('Find Google Drive documents updated in the last N days');
    const gmail = dialog.getByTitle('Find documents from Gmail notifications in the last N days');
    await expect(drive).toHaveClass(/bg-zinc-900/);
    await gmail.click();
    await expect(gmail).toHaveClass(/bg-zinc-900/);
    await expect(dialog.getByLabel('Include shared drives')).toHaveCount(0);
    await drive.click();
    await expect(drive).toHaveClass(/bg-zinc-900/);
    await expect(dialog.locator('#load-shared-drives')).toHaveCount(1);
    const unit = dialog.locator('select');
    await expect(unit.locator('option')).toHaveText(['days back', 'months back', 'years back', 'all time']);
    await expect(dialog.locator('#load-days-back')).toBeVisible();
    // "All time" needs no number, and keeps this test independent of the files' dates.
    await unit.selectOption('all');
    await expect(dialog.locator('#load-days-back')).toHaveCount(0);

    await dialog.getByTitle('Search Google Drive for documents').click();
    await expect(page.getByText(/^Found \d+ documents? in .* \(\d+ new\)$/)).toBeVisible({ timeout: 60_000 });
    // Rows are found by the file's ID, which is in the row's link. Titles can repeat.
    const item = (file: { docId: string }) => dialog.locator('div.h-6', { has: page.locator(`a[href*="${file.docId}"]`) });

    // The "New" view lists only files that aren't tracked yet.
    await expect(item(sheet)).toHaveCount(1);
    await expect(item(sheet)).toContainText(sheet.title);
    await expect(item(slides)).toHaveCount(1);
    await expect(item(threads)).toHaveCount(0);
    // The "All" view adds the tracked ones, and marks the new ones.
    await dialog.getByRole('button', { name: 'All', exact: true }).click();
    await expect(item(threads)).toHaveCount(1);
    await expect(item(sheet).getByText('NEW', { exact: true })).toHaveCount(1);
    await expect(item(threads).getByText('NEW', { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Add or Update' })).toBeVisible();
    await dialog.getByRole('button', { name: 'New', exact: true }).click();
    await expect(item(threads)).toHaveCount(0);

    // The X takes a file out of the list, and a click selects one file.
    await item(slides).getByTitle('Remove from list').click();
    await expect(item(slides)).toHaveCount(0);
    await item(sheet).getByTitle('Click to select, middle- or double-click to open').click();
    await expect(dialog.getByText('1 document selected')).toBeVisible();

    await dialog.getByRole('button', { name: LABEL_A, exact: true }).click();
    await dialog.getByTitle('Not starred', { exact: true }).click();
    await dialog.getByPlaceholder('Add notes...').fill('Loaded from Drive');
    await dialog.getByLabel('Add to Inbox').check();
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();

    await expect(page.getByText(/^Load complete/)).toBeVisible({ timeout: 60_000 });
    await expect(dialog).toBeHidden();
    const added = await tracked(reviewer, 'sheet');
    expect(added).toMatchObject({ status: DocStatus.INBOX, isStarred: true, notes: 'Loaded from Drive' });
    expect(added!.labels.map((l) => l.label.name)).toEqual([LABEL_A]);
    // Only the selected file was added, and the list shows it without a reload.
    expect(await tracked(reviewer, 'slides')).toBeNull();
    await expect(docLink(page, added!.docId)).toHaveText(sheet.title);
  });

  test('the ownership choice limits the scan, and a file added with "Add to Inbox" off starts archived', async ({ reviewer }) => {
    const page = reviewer.page;
    // The view-only file: its comments don't involve this user, so nothing returns it to the Inbox by itself.
    const file = getFixtureDoc('viewer');
    const existing = await tracked(reviewer, 'viewer');
    if (existing) expect((await reviewer.api.delete(`${TEST_BASE_URL}/api/docs/${existing.docId}`)).ok()).toBe(true);

    await gotoDocList(page);
    await page.getByTitle('Scan Drive or Gmail for documents to add').click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('select').selectOption('all');
    const item = dialog.locator('div.h-6', { has: page.locator(`a[href*="${file.docId}"]`) });
    const ownership = dialog.locator('button[role="combobox"]');
    const scanned = page.getByText(/^Found \d+ documents? in .* \(\d+ new\)$/);

    // The fixture file belongs to the other account, so "Only docs I own" leaves it out.
    await ownership.click();
    await page.getByRole('option', { name: 'Only docs I own' }).click();
    await expect(dialog.getByText('Only documents where you are the owner.')).toBeVisible();
    const scanRequest = () => page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/docs/scan');
    const [owned] = await Promise.all([scanRequest(), dialog.getByTitle('Search Google Drive for documents').click()]);
    expect(owned.postDataJSON()).toMatchObject({ source: 'drive', ownership: 'owned' });
    await expect(scanned.or(dialog.getByText('No new documents found.')).first()).toBeVisible({ timeout: 60_000 });
    await expect(item).toHaveCount(0);

    // "Only docs shared with me" lists it.
    await ownership.click();
    await page.getByRole('option', { name: 'Only docs shared with me' }).click();
    await expect(dialog.getByText('Only documents that were explicitly shared with you.')).toBeVisible();
    const [shared] = await Promise.all([scanRequest(), dialog.getByRole('button', { name: /^(Rescan|Scan)$/ }).click()]);
    expect(shared.postDataJSON()).toMatchObject({ source: 'drive', ownership: 'shared-with-me' });
    await expect(item).toHaveCount(1, { timeout: 60_000 });

    // Added with "Add to Inbox" off, the file starts archived.
    await item.getByTitle('Click to select, middle- or double-click to open').click();
    await expect(dialog.getByText('1 document selected')).toBeVisible();
    await dialog.getByLabel('Add to Inbox').uncheck();
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText(/^Load complete/)).toBeVisible({ timeout: 60_000 });
    expect(await tracked(reviewer, 'viewer')).toMatchObject({ status: DocStatus.ARCHIVED, isStarred: false, notes: null });
  });
});
