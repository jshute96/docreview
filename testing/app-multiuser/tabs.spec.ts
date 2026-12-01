/**
 * A doc with two tabs: the static `tabs` fixture doc, which has a comment and a
 * suggestion in each tab. Nothing is written to Google.
 */

import { CommentType, SuggestionType } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, trackFresh, openComments, threadRow, dbThread } from './fixtures';

test.describe('Fixture doc with two tabs', () => {
  test('threads in both tabs are synced, and suggestions carry their tab name', async ({ reviewer }) => {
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
    const { suggestionThreads } = await res.json() as { suggestionThreads?: Record<string, { tabName?: string }> };
    expect(suggestionThreads, 'the response has suggestion threads').toBeTruthy();
    for (const [name, thread] of threads.filter(([, t]) => t.kind === 'suggestion')) {
      expect(thread.tab, `${name}: the fixture records its tab`).toBeTruthy();
      expect.soft(suggestionThreads![thread.suggestionId!]?.tabName, `${name}: tab name`).toBe(thread.tab);
    }
  });
});
