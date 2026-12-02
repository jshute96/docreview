/**
 * A doc with two tabs: the `tabs` fixture doc, which has a comment and a
 * suggestion in each tab. The last test adds a comment of its own to the second
 * tab and deletes it afterwards. The other tests write nothing to Google.
 */

import { CommentType, SuggestionType } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import { getDoc, batchUpdate, insertCommentReq, createdCommentIds, getDriveComment, rangeOf, GOOGLE_POLL } from '../shared/google-docs-api';
import { deleteUnrecordedComments } from '../shared/fixture-comments';
import {
  test, expect, trackFresh, ensureTracked, gotoComments, openComments, refreshCommentsUntil, showAllThreads,
  threadRow, expandThread, dbThread, uniqueWord, syncDocRecord,
} from './fixtures';

const WRITTEN = /^Owner comment tab/;

test.describe('Fixture doc with two tabs', () => {
  // The fixture doc keeps only its four recorded threads. A run that was
  // killed during the write test left its comment behind: delete it first, or
  // the thread counts below are wrong.
  test.beforeEach(async ({ owner }) => { await deleteUnrecordedComments(owner.google, 'tabs', WRITTEN); });

  test('threads in both tabs are synced, and carry their tab name', async ({ reviewer }) => {
    const fixture = getFixtureDoc('tabs');
    const threads = Object.entries(fixture.threads);
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId);

    // Every thread has a row, whichever tab it is in.
    expect(await getTestDb().comment.count({ where: { docId } })).toBe(threads.length);
    for (const [name, thread] of threads) {
      const row = await dbThread(reviewer, fixture.docId, thread.discoId);
      expect(row, `${name}: row`).not.toBeNull();
      expect.soft(row!.type, `${name}: type`).toBe(thread.kind === 'comment' ? CommentType.COMMENT : CommentType.SUGGESTION);
      expect.soft(row!.suggestionType, `${name}: suggestion type`).toBe(thread.kind === 'comment' ? null : SuggestionType.INSERT);
      expect.soft(row!.resolved, `${name}: resolved`).toBe(false);
      // The row shows the comment text, or the text the suggestion adds.
      await expect.soft(threadRow(reviewer.page, thread.text), `${name}: one table row`).toHaveCount(1);
    }

    // The server labels each suggestion thread with the tab it is in.
    const res = await reviewer.api.get(`${TEST_BASE_URL}/api/docs/${docId}/content`);
    expect(res.ok()).toBe(true);
    const { suggestionThreads, commentAnchors } = await res.json() as {
      suggestionThreads?: Record<string, { tabName?: string }>;
      commentAnchors?: Record<string, { originalContentDeleted: boolean; tabName?: string; currentText?: string }>;
    };
    expect(suggestionThreads, 'the response has suggestion threads').toBeTruthy();
    for (const [name, thread] of threads.filter(([, t]) => t.kind === 'suggestion')) {
      expect(thread.tab, `${name}: the fixture records its tab`).toBeTruthy();
      expect.soft(suggestionThreads![thread.suggestionId!]?.tabName, `${name}: tab name`).toBe(thread.tab);
    }
    // And each comment with the tab its anchor is in, without the extension.
    expect(commentAnchors, 'the response has comment anchors').toBeTruthy();
    for (const [name, thread] of threads.filter(([, t]) => t.kind === 'comment')) {
      expect.soft(commentAnchors![thread.discoId], `${name}: anchor`).toMatchObject({ originalContentDeleted: false, tabName: thread.tab });
      // The anchor also has the text it covers now.
      expect.soft(commentAnchors![thread.discoId]?.currentText, `${name}: current text`).toBeTruthy();
    }
  });

  test('a comment in the second tab shows its quoted text and links to the comment', async ({ reviewer }) => {
    const fixture = getFixtureDoc('tabs');
    const thread = fixture.threads.commentSecondTab;
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId);
    const row = threadRow(reviewer.page, thread.text);
    await expandThread(row);

    // The doc text that docreview reads covers both tabs: "that part" is only in the second.
    const content = await reviewer.api.get(`${TEST_BASE_URL}/api/docs/${docId}/content`);
    expect(content.ok()).toBe(true);
    expect(((await content.json()) as { documentText?: string }).documentText).toContain('that part');

    // The quoted text comes from the second tab ("that part" is only there).
    await expect(row.locator('div.border-l-2.bg-zinc-100')).toHaveText('that part');
    // So nothing warns that the quoted text is gone from the doc.
    await expect(row.locator('p.text-amber-600')).toHaveCount(0);
    // Open goes to the doc with the comment selected.
    const openLink = row.getByTitle('Open the document at this comment').first();
    await expect(openLink).toHaveAttribute('href', new RegExp(`${fixture.docId}.*[?&]disco=${thread.discoId}`));
  });

  test.describe('writing', () => {
    test.afterEach(async ({ owner, reviewer }) => {
      await deleteUnrecordedComments(owner.google, 'tabs', WRITTEN);
      // The reviewer's docreview record still has the deleted thread. Sync it away.
      await syncDocRecord(reviewer, getFixtureDoc('tabs').docId);
    });

    test('a reply and a resolve from docreview reach a comment in the second tab', async ({ owner, reviewer }) => {
      const { docId: googleDocId } = getFixtureDoc('tabs');
      const word = uniqueWord('tab');
      const replyText = `Reviewer reply ${word}`;
      const secondTab = (await getDoc(owner.google, googleDocId)).tabs?.[1];
      const tabId = secondTab?.tabProperties?.tabId;
      expect(tabId, 'the fixture doc has a second tab').toBeTruthy();
      // Anchor the comment to the word "Second", wherever the tab's text has it.
      const runs = (secondTab?.documentTab?.body?.content ?? []).flatMap((el) => el.paragraph?.elements ?? []);
      const tabText = runs.map((r) => r.textRun?.content ?? '').join('');
      const anchor = rangeOf(tabText, 'Second', runs[0]?.startIndex ?? 1, tabId);
      const [commentId] = createdCommentIds(await batchUpdate(owner.google, googleDocId, [
        insertCommentReq(anchor, `Owner comment ${word}`),
      ]));
      expect(commentId, 'the new comment has an ID').toBeTruthy();

      const page = reviewer.page;
      await gotoComments(page, await ensureTracked(reviewer, googleDocId));
      await refreshCommentsUntil(page, async () => !!(await dbThread(reviewer, googleDocId, commentId)));
      await showAllThreads(page);
      const row = threadRow(page, word);
      await expandThread(row);
      await expect(row.locator('div.border-l-2.bg-zinc-100')).toHaveText('Second');

      await row.locator('textarea[placeholder="Reply..."]').fill(replyText);
      await row.getByTitle('Reply to this comment').click();
      await expect(row.locator('.ml-8', { hasText: replyText })).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => (await getDriveComment(owner.google, googleDocId, commentId)).replies?.map((r) => r.content), GOOGLE_POLL).toEqual([replyText]);

      await row.getByTitle('Mark this comment as resolved').click();
      await expect.poll(async () => (await dbThread(reviewer, googleDocId, commentId))?.resolved, { timeout: 30_000 }).toBe(true);
      await expect.poll(async () => (await getDriveComment(owner.google, googleDocId, commentId)).resolved, GOOGLE_POLL).toBe(true);
    });
  });
});
