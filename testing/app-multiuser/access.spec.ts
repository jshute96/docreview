/**
 * Changes to a user's access to a doc. On the scratch doc, the owner removes
 * and restores the reviewer's share through the Drive API. The owner also moves
 * the `slides` fixture file to the trash and takes it back out.
 */

import { AccessState } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { shareDoc, setShareRole, unshareDoc, trashDoc, untrashDoc } from '../shared/google-docs-api';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import {
  test, expect, ensureTracked, gotoComments, openComments, refreshCommentsUntil, showAllThreads, threadRow, expandThread,
  dbThread, uniqueWord, type TestUser,
} from './fixtures';
import { addComment, tidyScratchDoc } from './scratch';

async function accessState(docId: string): Promise<AccessState | undefined> {
  return (await getTestDb().doc.findUnique({ where: { docId }, select: { accessState: true } }))?.accessState;
}

test.describe('Access changes', () => {
  // Every other test needs the reviewer to have their usual access, so set it
  // on both sides of the test: before, in case an earlier run of this spec or
  // of thread-actions.spec.ts was killed with the share removed or raised.
  const restoreShare = async ({ owner, reviewer }: { owner: TestUser; reviewer: TestUser }) => {
    const fixture = getFixtureDoc('scratch');
    await setShareRole(owner.google, fixture.docId, reviewer.email, fixture.reviewerRole);
  };
  test.beforeEach(restoreShare);
  test.afterEach(restoreShare);

  test('a doc the reviewer loses access to is marked inaccessible, and recovers when access returns', async ({ owner, reviewer }) => {
    const fixture = getFixtureDoc('scratch');
    const docId = await ensureTracked(reviewer, fixture.docId);
    await openComments(reviewer, docId);
    expect(await accessState(docId)).toBe(AccessState.OK);

    expect(await unshareDoc(owner.google, fixture.docId, reviewer.email)).toBe(true);
    // The refresh request itself succeeds: losing access is an expected outcome.
    await refreshCommentsUntil(reviewer.page, async () => (await accessState(docId)) !== AccessState.OK);
    // Drive answers 404 for a private doc the user can't see, and 403 in some
    // cases, so either "not found" or "denied" is right. It must not stay OK.
    const state = await accessState(docId);
    expect([AccessState.NOT_FOUND, AccessState.DENIED]).toContain(state);

    // The comments page and the doc list both show that the doc can't be reached.
    const page = reviewer.page;
    const [banner, marker] = state === AccessState.DENIED
      ? ['Permission denied', '(Permission denied)']
      : ['This document is not accessible in Google Drive.', '(Not accessible)'];
    await expect(page.locator('.bg-red-50', { hasText: banner })).toBeVisible();
    await expect(page.getByTitle('Open document', { exact: true })).toHaveClass(/line-through/);
    const list = await reviewer.context.newPage();
    await list.goto(`${TEST_BASE_URL}/docs`);
    await list.waitForLoadState('networkidle');
    // Turn the Inbox filter off, so the doc is listed whatever its Inbox state.
    await list.getByTitle('Inbox (unarchived) docs').click();
    const link = list.locator(`a[href="/comments/${docId}"]`);
    await expect(link).toHaveClass(/line-through/);
    await expect(list.locator('tr', { has: link }).getByText(marker)).toBeVisible();
    await list.close();

    await shareDoc(owner.google, fixture.docId, reviewer.email, fixture.reviewerRole);
    await refreshCommentsUntil(reviewer.page, async () => (await accessState(docId)) === AccessState.OK);
    expect(await accessState(docId)).toBe(AccessState.OK);
    await expect(page.locator('.bg-red-50')).toHaveCount(0);
    await expect(page.getByTitle('Open document', { exact: true })).not.toHaveClass(/line-through/);
  });
});

test.describe('Access reduced to view-only', () => {
  const restoreShare = async ({ owner, reviewer }: { owner: TestUser; reviewer: TestUser }) => {
    const fixture = getFixtureDoc('scratch');
    await setShareRole(owner.google, fixture.docId, reviewer.email, fixture.reviewerRole);
  };
  test.beforeEach(restoreShare);
  test.afterEach(async ({ owner, reviewer }) => {
    try {
      await restoreShare({ owner, reviewer });
    } finally {
      await tidyScratchDoc(owner);
    }
  });

  test('a reply on a doc where the user can no longer comment shows why, and keeps the reply text', async ({ owner, reviewer }) => {
    const fixture = getFixtureDoc('scratch');
    const word = uniqueWord('ro');
    const page = reviewer.page;
    const commentId = await addComment(owner, `Owner comment ${word}`);
    await gotoComments(page, await ensureTracked(reviewer, fixture.docId));
    await refreshCommentsUntil(page, async () => !!(await dbThread(reviewer, fixture.docId, commentId)));
    await showAllThreads(page);
    const row = threadRow(page, `Owner comment ${word}`);
    await expandThread(row);

    // The owner reduces the reviewer to a viewer while the thread is open on the reviewer's page.
    await setShareRole(owner.google, fixture.docId, reviewer.email, 'reader');
    const box = row.locator('textarea[placeholder="Reply..."]');
    await box.fill(`Reviewer reply ${word}`);
    await row.getByTitle('Reply to this comment').click();

    // Google refuses the reply. The message names the reason, not a general failure.
    await expect(page.getByText("You don't have permission to comment on this document.")).toBeVisible({ timeout: 30_000 });
    await expect(box).toHaveValue(`Reviewer reply ${word}`);
    expect(await dbThread(reviewer, fixture.docId, commentId)).toMatchObject({ replyCount: 0 });
  });
});

test.describe('A doc in the trash', () => {
  const untrash = async ({ owner }: { owner: TestUser }) => {
    await untrashDoc(owner.google, getFixtureDoc('slides').docId);
  };
  // Before as well as after: a run killed part way would leave the file in the
  // trash, where the other specs can't use it and Drive deletes it after 30 days.
  test.beforeEach(untrash);
  test.afterEach(untrash);

  test('a file its owner moves to the trash is marked as in the trash, and recovers when restored', async ({ owner }) => {
    const fixture = getFixtureDoc('slides');
    const page = owner.page;
    const docId = await ensureTracked(owner, fixture.docId);
    await openComments(owner, docId);
    expect(await accessState(docId)).toBe(AccessState.OK);

    await trashDoc(owner.google, fixture.docId);
    await refreshCommentsUntil(page, async () => (await accessState(docId)) === AccessState.TRASHED);
    expect(await accessState(docId)).toBe(AccessState.TRASHED);
    await expect(page.locator('.bg-red-50', { hasText: 'This document is in the trash.' })).toBeVisible();
    await expect(page.getByTitle('Open document', { exact: true })).toHaveClass(/line-through/);

    // The doc list keeps the file, struck through and marked.
    const list = await owner.context.newPage();
    await list.goto(`${TEST_BASE_URL}/docs`);
    await list.waitForLoadState('networkidle');
    // Turn the Inbox filter off, so the file is listed whatever its Inbox state.
    await list.getByTitle('Inbox (unarchived) docs').click();
    const link = list.locator(`a[href="/comments/${docId}"]`);
    await expect(link).toHaveClass(/line-through/);
    await expect(list.locator('tr', { has: link }).getByText('(In trash)')).toBeVisible();
    await list.close();

    await untrashDoc(owner.google, fixture.docId);
    await refreshCommentsUntil(page, async () => (await accessState(docId)) === AccessState.OK);
    expect(await accessState(docId)).toBe(AccessState.OK);
    await expect(page.locator('.bg-red-50')).toHaveCount(0);
  });
});
