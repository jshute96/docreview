/**
 * Comments on a Markdown file, on the `markdown` fixture file, read by the
 * reviewer with no browser extension. Docreview reads them from the Docs API,
 * since Drive's comments API doesn't return comments made in the Docs editor
 * on a Markdown file. Read-only: writes nothing to Google.
 *
 * No API can add those comments, so the file has only the ones that
 * `extension-google/markdown.spec.ts` made in the Docs editor. The test is
 * skipped until that spec has run once.
 */

import { getFixtureDoc } from '../shared/fixtures-file';
import { listDocComments } from '../shared/google-docs-api';
import { TEST_BASE_URL } from '../shared/test-env';
import { test, expect, trackFresh, openComments, threadRow, dbThread } from './fixtures';

test('the reviewer sees the comments made in the Docs editor, read-only, with the file text', async ({ owner, reviewer }) => {
  const fixture = getFixtureDoc('markdown');
  const comments = await listDocComments(owner.google, fixture.docId);
  test.skip(comments.length === 0, 'the file has no comments yet: run extension-google/markdown.spec.ts first');

  const docId = await trackFresh(reviewer, fixture.docId);
  await openComments(reviewer, docId);

  // Each comment is synced in its state. The owner wrote them all.
  for (const c of comments) {
    expect(await dbThread(reviewer, fixture.docId, c.commentId), `comment ${c.commentId}`).toMatchObject({
      resolved: c.status === 'RESOLVED',
      replyCount: c.replies?.length ?? 0,
      isThreadAuthor: false,
    });
  }

  // A comment's thread shows its text, with no reply box.
  const sample = comments[0];
  const text = sample.headPost.content!;
  const row = threadRow(reviewer.page, text);
  await expect(row).toHaveCount(1);
  await row.locator('tr').first().locator('td').first().click();
  await expect(row.getByText(/^Google doesn't allow apps to change comments on Markdown files\./)).toBeVisible();
  await expect(row.locator('textarea[placeholder="Reply..."]')).toHaveCount(0);

  // /content reads the file text and each comment's anchor from the Docs API.
  const res = await reviewer.api.get(`${TEST_BASE_URL}/api/docs/${docId}/content`);
  expect(res.ok()).toBe(true);
  const body = await res.json() as { documentText?: string; commentAnchors?: Record<string, unknown> };
  expect(body.documentText).toContain('Tests comment on this paragraph in the Docs editor.');
  expect(body.commentAnchors?.[sample.commentId]).toMatchObject({ originalContentDeleted: false });
});
