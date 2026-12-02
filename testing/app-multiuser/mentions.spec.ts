/**
 * @-mentions between two users, on the scratch doc. A comment or reply whose
 * text has `+<email>` is stored by Google as a mention of that user. Google may
 * email the mentioned test account each time, so each run sends it a few
 * notifications.
 */

import { CommentStatus } from '@prisma/client';
import { batchUpdate, replyReq } from '../shared/google-docs-api';
import { TEST_BASE_URL } from '../shared/test-env';
import {
  test, expect, ensureTracked, openCommentsUntil, refreshCommentsUntil,
  threadRow, expandThread, dbThread, dbSuggestion, uniqueWord,
} from './fixtures';
import { scratchDocId, suggestWord, addComment, tidyScratchDoc } from './scratch';
import { Filters } from './comments-view';

const MENTIONED_BADGE = 'You were @mentioned in this thread';
const MENTIONED_FILTER = 'Comments where you were @mentioned';

test.describe('@-mentions', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('a comment that mentions the reviewer goes to their Inbox until they reply', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('mention');
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);

    const commentId = await addComment(owner, `+${reviewer.email} please look at ${word}`);
    // A second comment with no mention, for the filter check below.
    const plainWord = uniqueWord('plain');
    const plainId = await addComment(owner, `Owner note ${plainWord}`);

    // Without the mention this comment would start archived for the reviewer.
    await openCommentsUntil(reviewer, reviewerDocId, async () => (
      !!(await dbThread(reviewer, googleDocId, commentId)) && !!(await dbThread(reviewer, googleDocId, plainId))
    ));
    const row = threadRow(reviewer.page, word);
    expect(await dbThread(reviewer, googleDocId, commentId)).toMatchObject({
      mentionedMe: true, mentionedMeUnreplied: true, status: CommentStatus.INBOX,
    });
    await expect(row.getByTitle(MENTIONED_BADGE)).toHaveCount(1);
    // An unread mention that has no answer yet colors its row amber.
    await reviewer.page.mouse.move(0, 0); // a row under the mouse has another shade
    await expect(row.locator('tr').first()).toHaveClass(/bg-amber-100/);
    // The doc's row in the doc list is amber too.
    const list = await reviewer.context.newPage();
    await list.goto(`${TEST_BASE_URL}/docs`);
    const docRow = list.locator('tr', { has: list.locator(`a[href="/comments/${reviewerDocId}"]`) });
    await expect(docRow).toHaveClass(/bg-amber-100/);
    await list.close();
    // The @Mentioned filter keeps the thread when it includes, and drops it when it excludes.
    const filters = new Filters(reviewer.page);
    const plainRow = threadRow(reviewer.page, plainWord);
    await expect(plainRow).toHaveCount(1);
    await filters.set(MENTIONED_FILTER, 'include');
    await expect(plainRow).toHaveCount(0);
    await expect(row).toHaveCount(1);
    await filters.set(MENTIONED_FILTER, 'exclude');
    await expect(row).toHaveCount(0);
    await expect(plainRow).toHaveCount(1);
    await filters.set(MENTIONED_FILTER, 'off');
    await expect(row).toHaveCount(1);

    // Replying answers the mention.
    await expandThread(row);
    await row.locator('textarea[placeholder="Reply..."]').fill(`Looked at ${word}`);
    await row.getByTitle('Reply to this comment').click();
    await expect.poll(async () => (await dbThread(reviewer, googleDocId, commentId))?.mentionedMeUnreplied, { timeout: 30_000 }).toBe(false);
    expect(await dbThread(reviewer, googleDocId, commentId)).toMatchObject({ mentionedMe: true, isReplyAuthor: true });
    // Answered and read, the row is no longer amber, and neither is the doc's row in the doc list.
    await expect(row.locator('tr').first()).not.toHaveClass(/bg-amber/);
    const listAfter = await reviewer.context.newPage();
    await listAfter.goto(`${TEST_BASE_URL}/docs`);
    const docRowAfter = listAfter.locator('tr', { has: listAfter.locator(`a[href="/comments/${reviewerDocId}"]`) });
    await expect(docRowAfter).toHaveCount(1);
    await expect(docRowAfter).not.toHaveClass(/bg-amber/);
    await listAfter.close();
  });

  test('a muted thread stays muted on a plain reply and returns to the Inbox on a mention', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('muted');
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);
    const status = async () => (await dbThread(reviewer, googleDocId, commentId))?.status;

    const commentId = await addComment(reviewer, `Reviewer comment ${word}`);
    await openCommentsUntil(reviewer, reviewerDocId, async () => !!(await dbThread(reviewer, googleDocId, commentId)));
    await threadRow(reviewer.page, word).getByTitle('Permanently hide this comment', { exact: true }).click();
    await expect.poll(status).toBe(CommentStatus.MUTED);

    const replies = async () => (await dbThread(reviewer, googleDocId, commentId))?.replyCount;

    // The reply count shows the plain reply was synced, so "still muted" means something.
    await batchUpdate(owner.google, googleDocId, [replyReq({ commentId }, `Plain reply ${word}`)]);
    await refreshCommentsUntil(reviewer.page, async () => (await replies()) === 1);
    expect(await dbThread(reviewer, googleDocId, commentId)).toMatchObject({ replyCount: 1, status: CommentStatus.MUTED });

    await batchUpdate(owner.google, googleDocId, [replyReq({ commentId }, `+${reviewer.email} this one needs you ${word}`)]);
    await refreshCommentsUntil(reviewer.page, async () => (await replies()) === 2);
    expect(await dbThread(reviewer, googleDocId, commentId)).toMatchObject({
      replyCount: 2, mentionedMe: true, status: CommentStatus.INBOX,
    });
  });

  test('a mention in a reply on a suggestion reaches the reviewer', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('ask');
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);

    const suggestionId = await suggestWord(owner, word);
    await batchUpdate(owner.google, googleDocId, [replyReq({ suggestionId }, `+${reviewer.email} is ${word} all right?`)]);

    await openCommentsUntil(reviewer, reviewerDocId, async () => (
      (await dbSuggestion(reviewer, googleDocId, suggestionId))?.mentionedMe === true
    ));
    expect(await dbSuggestion(reviewer, googleDocId, suggestionId)).toMatchObject({
      mentionedMe: true, status: CommentStatus.INBOX,
    });
    await expect(threadRow(reviewer.page, word).getByTitle(MENTIONED_BADGE)).toHaveCount(1);
  });

  test('a reply with a mention on a resolved thread reopens it and brings it to the Inbox', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('late');
    const reviewerDocId = await ensureTracked(reviewer, googleDocId);
    const thread = () => dbThread(reviewer, googleDocId, commentId);

    // An owner's comment that doesn't involve the reviewer, resolved by the owner.
    const commentId = await addComment(owner, `Owner comment ${word}`);
    await batchUpdate(owner.google, googleDocId, [replyReq({ commentId }, undefined, 'RESOLVE')]);
    await openCommentsUntil(reviewer, reviewerDocId, async () => (await thread())?.resolved === true);
    expect(await thread()).toMatchObject({ resolved: true, status: CommentStatus.ARCHIVED, mentionedMe: false });

    // A later reply mentions the reviewer. Google reopens a resolved thread when
    // a reply is added through the API, so the thread arrives open, in the Inbox.
    await batchUpdate(owner.google, googleDocId, [replyReq({ commentId }, `+${reviewer.email} see this ${word}`)]);
    await refreshCommentsUntil(reviewer.page, async () => (await thread())?.mentionedMe === true);
    expect(await thread()).toMatchObject({ resolved: false, mentionedMe: true, status: CommentStatus.INBOX });
    await expect(threadRow(reviewer.page, `Owner comment ${word}`).getByTitle(MENTIONED_BADGE)).toHaveCount(1);
  });
});
