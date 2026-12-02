/**
 * Read-only tests over the static fixture docs.
 *
 * Each user tracks the doc from a clean slate and refreshes it once. The tests
 * then compare docreview's rows with the thread states recorded when the
 * fixture was created. Nothing is written to Google.
 */

import { AccessState, CommentType, DocRole } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import type { FixtureRole } from '../shared/test-env';
import { test, expect, trackFresh, openComments, threadRow, dbThread, type TestUser } from './fixtures';

const ROLES: FixtureRole[] = ['owner', 'reviewer'];

test.describe('Fixture doc with threads in each state', () => {
  for (const role of ROLES) {
    test(`${role} sees each thread with its state`, async ({ owner, reviewer }) => {
      const user: TestUser = role === 'owner' ? owner : reviewer;
      const fixture = getFixtureDoc('threads');
      const docId = await trackFresh(user, fixture.docId);
      await openComments(user, docId);

      const doc = await getTestDb().doc.findUnique({ where: { docId } });
      expect(doc?.role).toBe(role === 'owner' ? DocRole.AUTHOR : DocRole.REVIEWER);
      expect(doc?.accessState).toBe(AccessState.OK);

      const threads = Object.entries(fixture.threads);
      expect(await getTestDb().comment.count({ where: { docId } })).toBe(threads.length);

      for (const [name, thread] of threads) {
        const closed = thread.status !== 'open';
        const mine = thread.author === role;

        const row = await dbThread(user, fixture.docId, thread.discoId);
        expect(row, `${name}: row`).not.toBeNull();
        expect.soft(row!.type, `${name}: type`).toBe(thread.kind === 'comment' ? CommentType.COMMENT : CommentType.SUGGESTION);
        expect.soft(row!.googleSuggestionId, `${name}: suggestion ID`).toBe(thread.suggestionId ?? null);
        expect.soft(row!.resolved, `${name}: resolved`).toBe(closed);
        expect.soft(row!.isThreadAuthor, `${name}: thread author`).toBe(mine);
        expect.soft(row!.isReplyAuthor, `${name}: reply author`).toBe(thread.repliedBy.includes(role));
        expect.soft(row!.replyCount, `${name}: reply count`).toBe(thread.replies);
        expect.soft(row!.assignedToMe, `${name}: assigned to me`).toBe(false);

        const uiRow = threadRow(user.page, thread.text);
        await expect.soft(uiRow, `${name}: one table row`).toHaveCount(1);
        await expect.soft(uiRow.getByTitle('You started this thread'), `${name}: Mine badge`).toHaveCount(mine ? 1 : 0);
        await expect.soft(
          uiRow.getByTitle(`This ${thread.kind} has been resolved`), `${name}: Resolved badge`,
        ).toHaveCount(closed ? 1 : 0);
      }
    });
  }
});

test.describe('Fixture doc shared view-only', () => {
  test('reviewer with view-only access gets the doc without threads or errors', async ({ reviewer }) => {
    const fixture = getFixtureDoc('viewer');
    const docId = await trackFresh(reviewer, fixture.docId);
    // openComments fails the test if the refresh request returns an error.
    await openComments(reviewer, docId);

    const doc = await getTestDb().doc.findUnique({ where: { docId } });
    expect(doc?.role).toBe(DocRole.REVIEWER);
    expect(doc?.accessState).toBe(AccessState.OK);
    // Viewers can't read comments or suggestions, so the sync finds none.
    expect(await getTestDb().comment.count({ where: { docId } })).toBe(0);
    for (const thread of Object.values(fixture.threads)) {
      await expect(threadRow(reviewer.page, thread.text)).toHaveCount(0);
    }
    // The page says why the list is empty, in place of "No comments yet".
    await expect(reviewer.page.getByText('Comments not visible on this document.')).toBeVisible();
    await expect(reviewer.page.getByText('No comments yet')).toHaveCount(0);
    // The doc text still reads, but with no comment anchor state to report.
    const content = await reviewer.api.get(`${TEST_BASE_URL}/api/docs/${docId}/content`);
    expect(content.ok()).toBe(true);
    const body = await content.json() as { documentText?: string; commentAnchors?: unknown };
    expect(body.documentText).toBeTruthy();
    expect(body.commentAnchors).toBeUndefined();
  });

  test('owner sees the threads the viewer cannot', async ({ owner }) => {
    const fixture = getFixtureDoc('viewer');
    const docId = await trackFresh(owner, fixture.docId);
    await openComments(owner, docId);
    for (const thread of Object.values(fixture.threads)) {
      await expect(threadRow(owner.page, thread.text)).toHaveCount(1);
    }
  });
});
