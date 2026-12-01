/**
 * Threads inside a table and in a child tab (a tab under another tab), on the
 * static `rich` fixture doc as the reviewer. Nothing is written to Google.
 */

import { CommentType, SuggestionType } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, trackFresh, openComments, threadRow, expandThread, dbThread, type TestUser } from './fixtures';

interface DocContent { documentText?: string; suggestionThreads?: Record<string, { tabName?: string }> }

async function readContent(user: TestUser, docId: string): Promise<DocContent> {
  const res = await user.api.get(`${TEST_BASE_URL}/api/docs/${docId}/content`);
  expect(res.ok()).toBe(true);
  return await res.json() as DocContent;
}

test.describe('Fixture doc with a table and a child tab', () => {
  test('threads in the table and in the child tab are synced, and the table\'s text is part of the doc text', async ({ reviewer }) => {
    const fixture = getFixtureDoc('rich');
    const threads = Object.entries(fixture.threads);
    const page = reviewer.page;
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId);

    // Every thread has a row, wherever it is in the doc.
    expect(await getTestDb().comment.count({ where: { docId } })).toBe(threads.length);
    for (const [name, thread] of threads) {
      const row = await dbThread(reviewer, fixture.docId, thread.discoId);
      expect(row, `${name}: row`).not.toBeNull();
      expect.soft(row!.type, `${name}: type`).toBe(thread.kind === 'comment' ? CommentType.COMMENT : CommentType.SUGGESTION);
      expect.soft(row!.suggestionType, `${name}: suggestion type`).toBe(thread.kind === 'comment' ? null : SuggestionType.INSERT);
      expect.soft(row!.resolved, `${name}: resolved`).toBe(false);
      // A suggestion's text is also part of a comment's text here, so tell the rows apart by kind.
      const rows = thread.kind === 'comment'
        ? threadRow(page, thread.text)
        : threadRow(page, thread.text).filter({ hasNotText: 'Owner comment' });
      await expect.soft(rows, `${name}: one table row`).toHaveCount(1);
    }

    // The doc text that docreview reads has the text inside the table.
    expect((await readContent(reviewer, docId)).documentText).toContain('the owner made a note in the table');
    // So the quoted text of the comment in the table is found, and no warning shows that it is gone.
    const row = threadRow(page, fixture.threads.commentTable.text);
    await expandThread(row);
    await expect(row.locator('div.border-l-2.bg-zinc-100')).toHaveText('in the table');
    await expect(row.getByTitle('Reply to this comment')).toHaveCount(1);
    await expect(row.locator('p.text-amber-600')).toHaveCount(0);
  });

  // Known failure, found while writing these tests. Docreview's Docs API request
  // names the fields it wants, and the list has no `childTabs` (see `tabsFields`
  // and `tabsFieldsNoSuggestions` in src/lib/google-drive.ts). The unit test for
  // this case passes because its mock ignores the field list. The code that
  // walks child tabs therefore never gets one, and for a doc with one top-level
  // tab and a child tab:
  // - the doc text has no text from the child tab,
  // - a comment in the child tab shows "This text no longer exists in the document",
  // - no suggestion is labeled with its tab, because the doc counts as having one tab.
  // Remove `fixme` when child tabs are read.
  test.fixme('the child tab\'s text is part of the doc text, and suggestions are labeled with their tab', async ({ reviewer }) => {
    const fixture = getFixtureDoc('rich');
    const page = reviewer.page;
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId);

    const content = await readContent(reviewer, docId);
    expect.soft(content.documentText).toContain('the owner made a note down here');
    for (const [name, thread] of Object.entries(fixture.threads).filter(([, t]) => t.kind === 'suggestion')) {
      expect.soft(content.suggestionThreads?.[thread.suggestionId!]?.tabName, `${name}: tab name`).toBe(thread.tab);
    }
    const row = threadRow(page, fixture.threads.commentChildTab.text);
    await expandThread(row);
    await expect.soft(row.locator('div.border-l-2.bg-zinc-100')).toHaveText('down here');
    await expect.soft(row.locator('p.text-amber-600')).toHaveCount(0);
  });
});
