/**
 * Changes made in one browser tab showing up in another tab of the same
 * browser without a reload, as the reviewer. Each test has two tabs open.
 *
 * The last test adds a comment to the `scratch` doc through the Docs API. The
 * others write nothing to Google.
 */

import { DocStatus } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import { scratchDocId, addComment, tidyScratchDoc } from '../shared/scratch';
import {
  test, expect, ensureTracked, gotoComments, refreshCommentsUntil, showAllThreads, threadRow, dbThread, uniqueWord,
} from './fixtures';
import { LABEL_A, reset, arrange, gotoDocList, docRow } from './doc-list-state';

test.describe('Changes reaching another tab', () => {
  test.afterEach(async ({ reviewer }) => { await reset(reviewer); });

  test('an edit and an archive made in the doc list show on the doc\'s open comments page', async ({ reviewer }) => {
    const { docIds } = await arrange(reviewer);
    const docId = docIds.viewer;
    const comments = reviewer.page;
    const list = await reviewer.context.newPage();
    await gotoComments(comments, docId);
    await gotoDocList(list);
    const labels = comments.getByText('Labels:', { exact: true }).locator('..');
    await expect(labels.getByTitle('Not starred', { exact: true })).toHaveCount(1);
    await expect(comments.getByTitle('Archive this document')).toHaveCount(1);

    // Star the doc and give it a label and notes, in the doc list's Edit dialog.
    await docRow(list, docId).getByTitle('Edit document labels and notes').click();
    const dialog = list.getByRole('dialog');
    await dialog.getByTitle('Toggle starred state').click();
    await dialog.getByRole('button', { name: LABEL_A, exact: true }).click();
    await dialog.getByPlaceholder('Add notes…').fill('Notes from the other tab');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();

    // The comments page shows all three without a reload.
    await expect(labels.getByTitle('Starred', { exact: true })).toHaveCount(1);
    await expect(labels.getByText(LABEL_A, { exact: true })).toHaveCount(1);
    await expect(comments.getByText('Notes from the other tab')).toBeVisible();

    // Archived in the list, the comments page offers to move it back.
    await docRow(list, docId).getByTitle('Archive this document').click();
    await expect.poll(async () => (await getTestDb().doc.findUnique({ where: { docId } }))?.status).toBe(DocStatus.ARCHIVED);
    await expect(comments.getByTitle('Move this document to inbox')).toHaveCount(1);
    await list.close();
  });

  test('a label made in the doc list appears in the label picker of an open Add page', async ({ reviewer }) => {
    await arrange(reviewer); // makes the two test labels
    const add = reviewer.page;
    const list = await reviewer.context.newPage();
    await add.goto(`${TEST_BASE_URL}/add`);
    await add.waitForLoadState('networkidle');
    await gotoDocList(list);
    const name = `Fixture-new-${Date.now().toString(36)}`;
    await expect(add.getByRole('button', { name: LABEL_A, exact: true })).toHaveCount(1);
    await expect(add.getByRole('button', { name, exact: true })).toHaveCount(0);

    try {
      await list.getByTitle('Create or edit labels').click();
      const dialog = list.getByRole('dialog');
      await dialog.getByPlaceholder('Label name…').fill(name);
      await dialog.getByRole('button', { name: 'Add' }).click();
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toBeHidden();

      await expect(add.getByRole('button', { name, exact: true })).toHaveCount(1);
    } finally {
      const made = (await getTestDb().label.findMany({ where: { userId: reviewer.userId } })).find((l) => l.name === name);
      if (made) await reviewer.api.delete(`${TEST_BASE_URL}/api/labels/${made.labelId}`);
      await list.close();
    }
  });
});

test.describe('Links that reuse a tab', () => {
  test('a doc\'s title in the doc list opens one comments tab, and a second click goes to that tab', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const docId = await ensureTracked(reviewer, fixture.docId);
    const list = reviewer.page;
    await gotoDocList(list);
    const row = docRow(list, docId);
    const title = row.getByTitle('Open document comments page');
    // Each doc has its own named tab for comments and another for the Google doc.
    await expect(title).toHaveAttribute('target', `dr-${fixture.docId}`);
    await expect(row.getByTitle('Open this document')).toHaveAttribute('target', `doc-${fixture.docId}`);

    const [comments] = await Promise.all([reviewer.context.waitForEvent('page'), title.click()]);
    await comments.waitForURL(`${TEST_BASE_URL}/comments/${docId}`);
    expect(reviewer.context.pages()).toHaveLength(2);
    // A marker that a reload of the tab would remove.
    await comments.evaluate(() => { (window as unknown as { __firstLoad?: boolean }).__firstLoad = true; });

    await list.bringToFront();
    await title.click();
    // No third tab: the link loaded the same named tab again.
    // (While the tab is loading, the check can't run in it. Try again then.)
    await expect.poll(() => comments.evaluate(() => (window as unknown as { __firstLoad?: boolean }).__firstLoad ?? false).catch(() => true))
      .toBe(false);
    expect(reviewer.context.pages()).toHaveLength(2);
    expect(comments.url()).toBe(`${TEST_BASE_URL}/comments/${docId}`);
    await comments.close();
  });
});

test.describe('A sync reaching another tab', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('a refresh in one tab adds the new thread to the same doc\'s comments page in another tab', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('both');
    const docId = await ensureTracked(reviewer, googleDocId);
    const first = reviewer.page;
    const second = await reviewer.context.newPage();
    for (const page of [first, second]) {
      await gotoComments(page, docId);
      await showAllThreads(page);
    }
    const commentId = await addComment(owner, `Owner comment ${word}`);
    await expect(threadRow(second, word)).toHaveCount(0);

    // Refresh in the first tab only.
    await refreshCommentsUntil(first, async () => !!(await dbThread(reviewer, googleDocId, commentId)));
    await expect(threadRow(first, word)).toHaveCount(1);
    // The second tab lists the thread too, with no click in it.
    await expect(threadRow(second, word)).toHaveCount(1);
    await second.close();
  });
});
