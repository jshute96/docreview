/**
 * Comments on a Google Sheet and a Slides file, on the `sheet` and `slides`
 * fixture files.
 *
 * Their comments come through the Drive API only: there are no suggestions and
 * no anchors. The write test adds its own comment, and every comment that the
 * fixture record doesn't list is deleted after it, so the files keep their
 * three static threads.
 */

import { CommentStatus, CommentType } from '@prisma/client';
import type { Page } from '@playwright/test';
import { getFixtureDoc, type FixtureName } from '../shared/fixtures-file';
import { addDriveComment, getDriveComment } from '../shared/google-docs-api';
import { deleteUnrecordedComments, TEST_COMMENT } from './fixture-comments';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import {
  test, expect, trackFresh, ensureTracked, gotoComments, openComments, refreshCommentsUntil, showAllThreads, showOpenThreads,
  threadRow, expandThread, dbThread, uniqueWord, syncDocRecord,
} from './fixtures';

type Kind = 'doc' | 'sheet' | 'slides';
const KINDS: { name: Kind; fixture: FixtureName; mimeType: string; icon: string; filter: string }[] = [
  { name: 'doc', fixture: 'threads', mimeType: 'application/vnd.google-apps.document', icon: 'Google Doc', filter: 'Docs' },
  { name: 'sheet', fixture: 'sheet', mimeType: 'application/vnd.google-apps.spreadsheet', icon: 'Google Sheet', filter: 'Sheets' },
  { name: 'slides', fixture: 'slides', mimeType: 'application/vnd.google-apps.presentation', icon: 'Google Slide', filter: 'Slides' },
];

/** Google can return the old state for a second or two after a write. */
const GOOGLE_POLL = { intervals: [1000, 2000, 3000], timeout: 15_000 };

for (const kind of KINDS.filter((k) => k.name !== 'doc')) {
  test.describe(`Comments on the ${kind.name} fixture`, () => {
    // A run that was killed during a write test, here or in the extension
    // suite, left its comment behind: delete it first, or the thread counts
    // below are wrong.
    test.beforeEach(async ({ owner }) => { await deleteUnrecordedComments(owner.google, kind.fixture, TEST_COMMENT); });

    test('the reviewer sees each comment in its state', async ({ reviewer }) => {
      const fixture = getFixtureDoc(kind.fixture);
      const { commentOwnerOpen, commentReviewerReplied, commentResolved } = fixture.threads;
      const page = reviewer.page;
      const docId = await trackFresh(reviewer, fixture.docId);
      expect((await getTestDb().doc.findUnique({ where: { docId } }))?.mimeType).toBe(kind.mimeType);

      await openComments(reviewer, docId);
      for (const thread of Object.values(fixture.threads)) {
        await expect(threadRow(page, thread.text), thread.text).toHaveCount(1);
      }
      const rows = await getTestDb().comment.findMany({ where: { docId } });
      expect(rows).toHaveLength(3);
      expect(rows.filter((r) => r.type !== CommentType.COMMENT)).toEqual([]);

      // The owner's comment doesn't involve the reviewer. The other two do.
      expect(await dbThread(reviewer, fixture.docId, commentOwnerOpen.discoId)).toMatchObject({
        resolved: false, isThreadAuthor: false, isReplyAuthor: false, replyCount: 0, status: CommentStatus.ARCHIVED,
      });
      expect(await dbThread(reviewer, fixture.docId, commentReviewerReplied.discoId)).toMatchObject({
        resolved: false, isThreadAuthor: true, replyCount: 1, status: CommentStatus.INBOX,
      });
      expect(await dbThread(reviewer, fixture.docId, commentResolved.discoId)).toMatchObject({
        resolved: true, isThreadAuthor: false, isReplyAuthor: true, replyCount: 1,
      });

      // The resolved thread is left out of the unresolved view.
      await showOpenThreads(page);
      await expect(threadRow(page, commentResolved.text)).toHaveCount(0);
      await expect(threadRow(page, commentOwnerOpen.text)).toHaveCount(1);

      // An expanded thread shows its reply.
      const replied = threadRow(page, commentReviewerReplied.text);
      await expandThread(replied);
      await expect(replied.locator('.ml-8', { hasText: 'Owner answer.' })).toBeVisible();
    });

    test.describe('writing', () => {
      test.afterEach(async ({ owner, reviewer }) => {
        await deleteUnrecordedComments(owner.google, kind.fixture, TEST_COMMENT);
        // The docreview records still have the deleted thread. Sync it away.
        await syncDocRecord(owner, getFixtureDoc(kind.fixture).docId);
        await syncDocRecord(reviewer, getFixtureDoc(kind.fixture).docId);
      });
      test('a reply and a resolve from docreview reach Google', async ({ owner, reviewer }) => {
        const { docId: fileId } = getFixtureDoc(kind.fixture);
        const word = uniqueWord('cell');
        const replyText = `Reviewer reply ${word}`;
        const ownerDocId = await ensureTracked(owner, fileId);
        const reviewerDocId = await ensureTracked(reviewer, fileId);
        const commentId = await addDriveComment(owner.google, fileId, `Owner comment ${word}`);

        // The reviewer replies from docreview.
        await gotoComments(reviewer.page, reviewerDocId);
        await refreshCommentsUntil(reviewer.page, async () => !!(await dbThread(reviewer, fileId, commentId)));
        await showAllThreads(reviewer.page);
        const reviewerRow = threadRow(reviewer.page, word);
        await expect(reviewerRow).toHaveCount(1);
        await expandThread(reviewerRow);
        await reviewerRow.locator('textarea[placeholder="Reply..."]').fill(replyText);
        await reviewerRow.getByTitle('Reply to this comment').click();
        await expect(reviewerRow.locator('.ml-8', { hasText: replyText })).toBeVisible({ timeout: 30_000 });
        await expect.poll(
          async () => (await getDriveComment(owner.google, fileId, commentId)).replies?.map((r) => r.content), GOOGLE_POLL,
        ).toEqual([replyText]);

        // The owner sees the reply unread, and resolves the comment from docreview.
        await gotoComments(owner.page, ownerDocId);
        await refreshCommentsUntil(owner.page, async () => (await dbThread(owner, fileId, commentId))?.replyCount === 1);
        await showAllThreads(owner.page);
        const ownerRow = threadRow(owner.page, word);
        expect(await dbThread(owner, fileId, commentId)).toMatchObject({
          resolved: false, isThreadAuthor: true, replyCount: 1, readMessageCount: 1, status: CommentStatus.INBOX,
        });
        await expandThread(ownerRow);
        await ownerRow.getByTitle('Mark this comment as resolved').click();
        await expect.poll(async () => (await dbThread(owner, fileId, commentId))?.resolved, { timeout: 30_000 }).toBe(true);
        await expect.poll(async () => (await getDriveComment(owner.google, fileId, commentId)).resolved, GOOGLE_POLL).toBe(true);

        // The reviewer sees it resolved after a refresh.
        await refreshCommentsUntil(reviewer.page, async () => (await dbThread(reviewer, fileId, commentId))?.resolved === true);
        expect(await dbThread(reviewer, fileId, commentId)).toMatchObject({ resolved: true, isReplyAuthor: true });
        await expect(threadRow(reviewer.page, word).getByTitle('This comment has been resolved').first()).toBeVisible();
      });
    });
  });
}

/** Load the doc list and wait until its buttons respond: a click before hydration does nothing. */
async function gotoDocList(page: Page): Promise<void> {
  await page.goto(`${TEST_BASE_URL}/docs`);
  await page.waitForLoadState('networkidle');
}

test.describe('Doc list with a Doc, a Sheet and a Slides file', () => {
  test('rows show the file type, and each type filter includes and excludes its type', async ({ reviewer }) => {
    const page = reviewer.page;
    const docIds = {} as Record<Kind, string>;
    for (const kind of KINDS) docIds[kind.name] = await trackFresh(reviewer, getFixtureDoc(kind.fixture).docId);
    const link = (kind: Kind) => page.locator(`a[href="/comments/${docIds[kind]}"]`);
    /** Check that the list shows the rows of exactly these types. */
    const expectListed = async (listed: Kind[]) => {
      for (const kind of KINDS) await expect(link(kind.name), kind.name).toHaveCount(listed.includes(kind.name) ? 1 : 0);
    };
    const others = (kind: Kind) => KINDS.map((k) => k.name).filter((k) => k !== kind);

    await gotoDocList(page);
    for (const kind of KINDS) {
      const row = page.locator('tr', { has: link(kind.name) });
      await expect(row.getByRole('img', { name: kind.icon, exact: true })).toHaveCount(1);
    }

    // One click includes only that type. Two quick clicks exclude it: a second
    // click that comes more than a second later turns the filter off instead.
    // Each case starts from a fresh page, where every type filter is off.
    for (const kind of KINDS) {
      const button = page.getByTitle(kind.filter, { exact: true });
      await gotoDocList(page);
      await button.click();
      await expectListed([kind.name]);
      await gotoDocList(page);
      await button.click();
      await button.click();
      await expectListed(others(kind.name));
    }
  });
});
