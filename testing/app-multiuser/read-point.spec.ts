/**
 * Read state inside one thread, on the scratch doc: how many messages count as
 * unread after a sync, the per-message read point in the expanded thread, and
 * the fold that hides read messages.
 *
 * One user builds the thread through the Docs API. The other reads it in
 * docreview. The tests leave the scratch doc with no open threads.
 */

import { CommentStatus } from '@prisma/client';
import type { Locator } from '@playwright/test';
import { scratchDocId, addComment, addReply, tidyScratchDoc } from './scratch';
import { getDriveComment } from '../shared/google-docs-api';
import {
  test, expect, ensureTracked, gotoComments, refreshComments, refreshCommentsUntil, showAllThreads, showOpenThreads, threadRow, expandThread, dbThread, uniqueWord,
  type TestUser,
} from './fixtures';

/** The "unread / total" cell of a thread's row. */
const counts = (row: Locator) => row.locator('tr').first().locator('td').nth(2);
const shows = (unread: number | '', total: number | '') => new RegExp(`^\\s*${unread}\\s*${total === '' ? '' : '/'}\\s*${total}\\s*$`);

/** The read-point button on message `position` of `total`. */
function readPointButton(row: Locator, action: 'Mark read through' | 'Mark unread from', position: number, total: number): Locator {
  return row.getByRole('button', { name: `${action} message ${position} of ${total}`, exact: true });
}

async function setReadPoint(row: Locator, action: 'Mark read through' | 'Mark unread from', position: number, total: number): Promise<void> {
  const button = readPointButton(row, action, position, total);
  await button.hover();
  await button.click();
}

test.describe('Read state inside a thread', () => {
  test.afterEach(async ({ owner }) => { await tidyScratchDoc(owner); });

  test('replies after my comment are unread, and the read point can be moved message by message', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('point');
    const page = reviewer.page;
    const commentId = await addComment(reviewer, `Reviewer comment ${word}`);
    const reply = async (n: number) => { await addReply(owner, commentId, `Owner reply ${n} ${word}`); };
    for (const n of [1, 2, 3]) await reply(n);
    const stored = async () => {
      const row = await dbThread(reviewer, googleDocId, commentId);
      return row ? { read: row.readMessageCount, replies: row.replyCount } : undefined;
    };
    const syncUntilReplies = (n: number) => refreshCommentsUntil(page, async () => (await stored())?.replies === n);

    await gotoComments(page, await ensureTracked(reviewer, googleDocId));
    await syncUntilReplies(3);
    await showAllThreads(page);
    const row = threadRow(page, `Reviewer comment ${word}`);

    // My own comment counts as read. The three replies that came after it don't.
    expect(await stored()).toEqual({ read: 1, replies: 3 });
    await expect(counts(row)).toHaveText(shows(3, 4));

    // The expanded thread has a divider above the first unread message and a rail on each unread one.
    await expandThread(row);
    const divider = row.getByTitle('Messages below this line are unread');
    const rails = row.locator('.border-blue-400');
    const replyRail = (n: number) => row.locator('.ml-8', { hasText: `Owner reply ${n} ${word}` }).locator('.border-blue-400');
    await expect(divider).toHaveText('3 unread');
    await expect(rails).toHaveCount(3);
    await expect(replyRail(1)).toHaveCount(1);

    // The read-point button stays out of sight until its message is hovered.
    const reveal = readPointButton(row, 'Mark read through', 3, 4).locator('..');
    await page.mouse.move(0, 0);
    await expect(reveal).toHaveCSS('opacity', '0');
    await row.locator('.ml-8', { hasText: `Owner reply 2 ${word}` }).hover();
    await expect(reveal).toHaveCSS('opacity', '1');

    // "Mark read" on the third message reads everything up to it.
    await setReadPoint(row, 'Mark read through', 3, 4);
    await expect.poll(stored).toEqual({ read: 3, replies: 3 });
    await expect(counts(row)).toHaveText(shows(1, 4));
    await expect(divider).toHaveText('1 unread');
    await expect(rails).toHaveCount(1);
    await expect(replyRail(3)).toHaveCount(1);
    // "Mark unread" on a read message makes it the first unread one.
    await setReadPoint(row, 'Mark unread from', 2, 4);
    await expect.poll(stored).toEqual({ read: 1, replies: 3 });
    await expect(counts(row)).toHaveText(shows(3, 4));
    // On the first message it makes the whole thread unread, which needs no divider.
    await setReadPoint(row, 'Mark unread from', 1, 4);
    await expect.poll(stored).toEqual({ read: 0, replies: 3 });
    await expect(counts(row)).toHaveText(shows(4, 4));
    await expect(divider).toHaveCount(0);
    await expect(rails).toHaveCount(4);
    // On the last message, "Mark read" reads the whole thread.
    await setReadPoint(row, 'Mark read through', 4, 4);
    await expect.poll(stored).toEqual({ read: 4, replies: 3 });
    await expect(counts(row)).toHaveText(shows('', 4));
    await expect(rails).toHaveCount(0);

    // The row's own button acts on the whole thread, whatever the read point was.
    const rowButtons = row.locator('tr').first();
    await setReadPoint(row, 'Mark unread from', 3, 4);
    await expect.poll(stored).toEqual({ read: 2, replies: 3 });
    await rowButtons.getByTitle('Mark as read', { exact: true }).click();
    await expect.poll(stored).toEqual({ read: 4, replies: 3 });
    await rowButtons.getByTitle('Mark as unread', { exact: true }).click();
    await expect.poll(stored).toEqual({ read: 0, replies: 3 });
    await rowButtons.getByTitle('Mark as read', { exact: true }).click();
    await expect.poll(stored).toEqual({ read: 4, replies: 3 });
    await expect(counts(row)).toHaveText(shows('', 4));

    // Two more replies arrive: exactly those two are unread.
    for (const n of [4, 5]) await reply(n);
    await syncUntilReplies(5);
    expect(await stored()).toEqual({ read: 4, replies: 5 });
    await expect(counts(row)).toHaveText(shows(2, 6));
    await expect(row.locator('.ml-8')).toHaveCount(5); // the open thread has loaded the new replies

    // A thread I marked unread stays that way when another reply arrives.
    await setReadPoint(row, 'Mark unread from', 1, 6);
    await expect.poll(stored).toEqual({ read: 0, replies: 5 });
    await reply(6);
    await syncUntilReplies(6);
    expect(await stored()).toEqual({ read: 0, replies: 6 });
    await expect(counts(row)).toHaveText(shows(7, 7));

    // My own reply from docreview reads the whole thread.
    await row.locator('textarea[placeholder="Reply..."]').fill(`Reviewer answer ${word}`);
    await row.getByTitle('Reply to this comment').click();
    await expect.poll(stored, { timeout: 30_000 }).toEqual({ read: 8, replies: 7 });
    await expect(counts(row)).toHaveText(shows('', 8));
  });

  test('a thread opened with read messages in the middle folds them behind a button', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('fold');
    const page = reviewer.page;
    const commentId = await addComment(reviewer, `Reviewer comment ${word}`);
    for (const n of [1, 2, 3, 4, 5]) await addReply(owner, commentId, `Owner reply ${n} ${word}`);

    await gotoComments(page, await ensureTracked(reviewer, googleDocId));
    await refreshCommentsUntil(page, async () => (await dbThread(reviewer, googleDocId, commentId))?.replyCount === 5);
    await showAllThreads(page);
    const row = threadRow(page, `Reviewer comment ${word}`);
    const replies = row.locator('.ml-8');
    const fold = row.getByTitle(/^Show \d+ hidden read message/);

    // Read through the fifth of six messages while the thread is open. Nothing
    // folds while it stays open.
    await expandThread(row);
    await expect(replies).toHaveCount(5);
    await setReadPoint(row, 'Mark read through', 5, 6);
    await expect.poll(async () => (await dbThread(reviewer, googleDocId, commentId))?.readMessageCount).toBe(5);
    await expect(row.getByTitle('Messages below this line are unread')).toHaveText('1 unread'); // the page has the new read point
    await expect(fold).toHaveCount(0);
    await expect(replies).toHaveCount(5);

    // Closed and opened again, the read replies between the first message and
    // the last read one are behind a button.
    await row.locator('tr').first().locator('td').first().click();
    await expect(row.locator('p.truncate')).toHaveCount(1); // The row is collapsed.
    await expandThread(row);
    await expect(fold).toHaveText(/3 hidden/);
    await expect(replies).toHaveCount(2);
    await expect(row.getByTitle('Messages below this line are unread')).toHaveText('1 unread');
    await fold.click();
    await expect(fold).toHaveCount(0);
    await expect(replies).toHaveCount(5);

    // A thread that is fully read doesn't fold.
    await setReadPoint(row, 'Mark read through', 6, 6);
    await expect.poll(async () => (await dbThread(reviewer, googleDocId, commentId))?.readMessageCount).toBe(6);
    await row.locator('tr').first().locator('td').first().click();
    await expect(row.locator('p.truncate')).toHaveCount(1);
    await expandThread(row);
    await expect(fold).toHaveCount(0);
    await expect(replies).toHaveCount(5);
  });

  test('on a doc I own, a comment by someone else arrives unread in my Inbox', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('mine');
    const page = owner.page;
    const commentId = await addComment(reviewer, `Reviewer comment ${word}`);
    const thread = (user: TestUser) => dbThread(user, googleDocId, commentId);

    await gotoComments(page, await ensureTracked(owner, googleDocId));
    await refreshCommentsUntil(page, async () => !!(await thread(owner)));
    expect(await thread(owner)).toMatchObject({
      status: CommentStatus.INBOX, isThreadAuthor: false, isReplyAuthor: false, readMessageCount: 0, replyCount: 0,
    });
    // It shows in the default Inbox view, as one unread message of one.
    const row = threadRow(page, `Reviewer comment ${word}`);
    await expect(counts(row)).toHaveText(shows(1, 1));
    // Once read, a thread of a single message shows no counts at all.
    await row.getByTitle('Mark as read', { exact: true }).click();
    await expect.poll(async () => (await thread(owner))?.readMessageCount).toBe(1);
    await expect(counts(row)).toHaveText(/^\s*$/);
  });

  test('a reply from docreview keeps the rows in place until the header is clicked again', async ({ owner }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('order');
    const page = owner.page;
    // Two open threads. The first one made is the older by creation and, until the reply, by last change.
    const older = await addComment(owner, `Older comment ${word}`);
    const newer = await addComment(owner, `Newer comment ${word}`);
    await gotoComments(page, await ensureTracked(owner, googleDocId));
    await refreshCommentsUntil(page, async () => !!(await dbThread(owner, googleDocId, older)) && !!(await dbThread(owner, googleDocId, newer)));
    // The unresolved view lists only these two: the scratch doc has no other open thread.
    await showOpenThreads(page);
    const order = async () => (await page.locator('tbody').allInnerTexts()).map((text) => (text.includes(`Older comment ${word}`) ? 'older' : 'newer'));
    await expect(page.locator('tbody')).toHaveCount(2);

    // Sort by last change, most recent first.
    const modified = page.getByTitle('Thread last-modified time');
    await modified.click();
    if (!(await modified.innerText()).includes('↓')) await modified.click();
    await expect(modified).toContainText('↓');
    await expect.poll(order).toEqual(['newer', 'older']);

    // A reply on the older thread makes it the most recently changed. Its row stays where it is.
    const row = threadRow(page, `Older comment ${word}`);
    await expandThread(row);
    await row.locator('textarea[placeholder="Reply..."]').fill(`Reply ${word}`);
    await row.getByTitle('Reply to this comment').click();
    await expect.poll(async () => (await dbThread(owner, googleDocId, older))?.replyCount, { timeout: 30_000 }).toBe(1);
    await expect(modified).toContainText('↕');
    expect(await order()).toEqual(['newer', 'older']);

    // A click on the header sorts again. The first click also reverses the
    // direction (oldest change first), which here is the order already shown.
    await modified.click();
    await expect(modified).toContainText('↑');
    await expect.poll(order).toEqual(['newer', 'older']);
    // The next click gives most recent first: the replied thread moves to the top.
    await modified.click();
    await expect(modified).toContainText('↓');
    await expect.poll(order).toEqual(['older', 'newer']);
  });

  test('a new thread is read through my own reply, and the replies after it are unread', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('mid');
    const page = reviewer.page;
    const commentId = await addComment(owner, `Owner comment ${word}`);
    await addReply(reviewer, commentId, `Reviewer reply ${word}`);
    for (const n of [1, 2]) await addReply(owner, commentId, `Owner reply ${n} ${word}`);

    // Wait until Google lists all three replies, so that one sync sees the whole thread.
    await expect.poll(async () => (await getDriveComment(reviewer.google, googleDocId, commentId)).replies?.length, {
      intervals: [1000, 2000, 3000], timeout: 20_000,
    }).toBe(3);
    // The reviewer's first sync of this thread.
    expect(await dbThread(reviewer, googleDocId, commentId)).toBeNull();
    await gotoComments(page, await ensureTracked(reviewer, googleDocId));
    await refreshComments(page);
    await showAllThreads(page);
    expect(await dbThread(reviewer, googleDocId, commentId)).toMatchObject({
      isReplyAuthor: true, replyCount: 3, readMessageCount: 2, status: CommentStatus.INBOX,
    });
    const row = threadRow(page, `Owner comment ${word}`);
    await expect(counts(row)).toHaveText(shows(2, 4));
    await expandThread(row);
    await expect(row.getByTitle('Messages below this line are unread')).toHaveText('2 unread');
  });

  test('one read message in the middle folds only when it is long, and Expand all or a search shows it again', async ({ owner, reviewer }) => {
    const googleDocId = scratchDocId();
    const word = uniqueWord('long');
    const page = reviewer.page;
    const longText = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a long reply ${word}`).join('\n');
    // Two threads of four messages. In one, the second message is long.
    const withLong = await addComment(reviewer, `Long thread ${word}`);
    await addReply(owner, withLong, longText);
    const withShort = await addComment(reviewer, `Short thread ${word}`);
    await addReply(owner, withShort, `A short reply ${word}`);
    for (const id of [withLong, withShort]) {
      for (const n of [1, 2]) await addReply(owner, id, `Later reply ${n} ${word}`);
    }

    await gotoComments(page, await ensureTracked(reviewer, googleDocId));
    await refreshCommentsUntil(page, async () => (
      (await dbThread(reviewer, googleDocId, withLong))?.replyCount === 3 && (await dbThread(reviewer, googleDocId, withShort))?.replyCount === 3
    ));
    // The unresolved view: "Expand all" below then opens only the open threads.
    await showOpenThreads(page);
    const long = threadRow(page, `Long thread ${word}`);
    const short = threadRow(page, `Short thread ${word}`);
    const fold = (row: Locator) => row.getByTitle(/^Show \d+ hidden read message/);
    const toggle = (row: Locator) => row.locator('tr').first().locator('td').first().click();

    // Read each thread through its third message, then close it.
    for (const [row, id] of [[long, withLong], [short, withShort]] as const) {
      await expandThread(row);
      await setReadPoint(row, 'Mark read through', 3, 4);
      await expect.poll(async () => (await dbThread(reviewer, googleDocId, id))?.readMessageCount).toBe(3);
      await expect(row.getByTitle('Messages below this line are unread')).toHaveText('1 unread');
      await toggle(row);
      await expect(row.locator('p.truncate')).toHaveCount(1);
    }

    // Opened again, the long message is behind the fold. The short one is shown.
    await expandThread(long);
    await expect(fold(long)).toHaveText(/1 hidden/);
    await expect(long.locator('.ml-8')).toHaveCount(2);
    await expandThread(short);
    await expect(short.locator('.ml-8')).toHaveCount(3);
    await expect(fold(short)).toHaveCount(0);

    // Expand all shows every message of a thread that is open and folded.
    await page.getByTitle('Expand all comment threads').click();
    await expect(fold(long)).toHaveCount(0);
    await expect(long.locator('.ml-8')).toHaveCount(3);

    // A search shows every message too: close the thread, open it folded, then search.
    await toggle(long);
    await expect(long.locator('p.truncate')).toHaveCount(1);
    await expandThread(long);
    await expect(fold(long)).toHaveText(/1 hidden/);
    await page.getByTitle('Filter by regex or substring').fill(`Long thread ${word}`);
    await expect(fold(long)).toHaveCount(0);
    await expect(long.locator('.ml-8')).toHaveCount(3);
  });
});
