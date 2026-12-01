/**
 * The comments page's show modes, filters and bulk actions, checked against the
 * static `threads` fixture doc as the reviewer.
 *
 * Nothing is written to Google. Each test tracks the doc from a clean slate, so
 * the bulk actions (which change read and archive state in docreview only)
 * don't carry over.
 */

import { CommentStatus } from '@prisma/client';
import type { Page } from '@playwright/test';
import { getFixtureDoc, type FixtureThread } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { test, expect, trackFresh, openComments } from './fixtures';

type Threads = Record<string, FixtureThread>;

/** The names of the fixture threads that match `keep`, sorted. */
function names(threads: Threads, keep: (t: FixtureThread) => boolean): string[] {
  return Object.entries(threads).filter(([, t]) => keep(t)).map(([name]) => name).sort();
}

/** The names of the fixture threads the comment table shows now, sorted. */
async function shown(page: Page, threads: Threads): Promise<string[]> {
  const rows = await page.locator('tbody').allInnerTexts();
  return names(threads, (t) => rows.some((row) => row.includes(t.text)));
}

const MODE = {
  inbox: 'Show inbox comments',
  open: 'Show all unresolved comments',
  all: 'Show all comments including resolved',
};
const FILTER = {
  mine: 'Comments you started',
  replied: "Comments you've replied to",
  resolved: 'Resolved comments',
  suggestions: 'Suggestions',
};

/** A button whose title starts with `title`. The titles continue with thread counts. */
function byTitle(page: Page, title: string) {
  return page.locator(`button[title^="${title}"]`);
}

type FilterState = 'off' | 'include' | 'exclude';

/**
 * Sets the comment filters to a wanted state.
 *
 * A filter button cycles off → include → exclude → off, but a click that comes
 * more than a second after the last click on that button turns an active filter
 * off instead. So the only dependable route to a state is through "off": wait
 * out the second and click once to turn the filter off, then click once for
 * include or twice in a row for exclude.
 */
class Filters {
  private state = new Map<string, { value: FilterState; clickedAt: number }>();
  constructor(private page: Page) {}

  async set(title: string, wanted: FilterState): Promise<void> {
    const button = byTitle(this.page, title);
    const current = this.state.get(title) ?? { value: 'off' as FilterState, clickedAt: 0 };
    if (current.value === wanted) return;
    if (current.value !== 'off') {
      const sinceClick = Date.now() - current.clickedAt;
      if (sinceClick <= 1100) await this.page.waitForTimeout(1100 - sinceClick);
      await button.click();
    }
    if (wanted !== 'off') await button.click();
    if (wanted === 'exclude') await button.click();
    this.state.set(title, { value: wanted, clickedAt: Date.now() });
  }
}

/** Check that the comment table shows exactly the fixture threads that match `keep`. */
async function expectShown(page: Page, threads: Threads, keep: (t: FixtureThread) => boolean): Promise<void> {
  const expected = names(threads, keep);
  await expect.poll(() => shown(page, threads)).toEqual(expected);
  // Each thread is one <tbody>, so this also rules out rows that match no fixture thread.
  await expect(page.locator('tbody')).toHaveCount(expected.length);
}

test.describe('Comments page on the threads fixture doc', () => {
  test('show modes and filters select the expected threads', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const { threads } = fixture;
    const page = reviewer.page;
    await openComments(reviewer, await trackFresh(reviewer, fixture.docId));
    const mine = (t: FixtureThread) => t.author === 'reviewer';
    const involved = (t: FixtureThread) => mine(t) || t.repliedBy.includes('reviewer');

    const filters = new Filters(page);
    const all = () => true;
    const open = (t: FixtureThread) => t.status === 'open';
    const suggestion = (t: FixtureThread) => t.kind === 'suggestion';

    // Show modes. On a doc the user only reviews, the Inbox starts with the open
    // threads they are part of.
    await byTitle(page, MODE.all).click();
    await expectShown(page, threads, all);
    await byTitle(page, MODE.open).click();
    await expectShown(page, threads, open);
    await byTitle(page, MODE.inbox).click();
    await expectShown(page, threads, (t) => open(t) && involved(t));

    // Filters, against all threads.
    await byTitle(page, MODE.all).click();
    await filters.set(FILTER.mine, 'include');
    await expectShown(page, threads, mine);
    await filters.set(FILTER.mine, 'exclude');
    await expectShown(page, threads, (t) => !mine(t));
    await filters.set(FILTER.mine, 'off');
    await expectShown(page, threads, all);

    await filters.set(FILTER.replied, 'include');
    await expectShown(page, threads, (t) => t.repliedBy.includes('reviewer'));
    await filters.set(FILTER.replied, 'off');

    await filters.set(FILTER.resolved, 'include');
    await expectShown(page, threads, (t) => !open(t));
    await filters.set(FILTER.resolved, 'off');

    await filters.set(FILTER.suggestions, 'exclude');
    await expectShown(page, threads, (t) => !suggestion(t));

    // Two filters combine, and both combine with the show mode: a thread must pass all of them.
    await filters.set(FILTER.suggestions, 'include');
    await expectShown(page, threads, suggestion);
    await filters.set(FILTER.mine, 'include');
    await expectShown(page, threads, (t) => suggestion(t) && mine(t));
    await byTitle(page, MODE.open).click();
    await expectShown(page, threads, (t) => suggestion(t) && mine(t) && open(t));
    await byTitle(page, MODE.all).click();
    await filters.set(FILTER.mine, 'off');
    await filters.set(FILTER.suggestions, 'off');
    await expectShown(page, threads, all);

    // Search matches comment text and suggestion text, whatever the letter case.
    const search = page.getByTitle('Filter by regex or substring');
    await search.fill('OWNER QUESTION');
    await expectShown(page, threads, (t) => t === threads.commentOwnerReplied);
    await search.fill('few extra');
    await expectShown(page, threads, (t) => t === threads.suggestionOwnerInsert);
  });

  test('bulk actions mark every thread read and archive the Inbox', async ({ reviewer }) => {
    const fixture = getFixtureDoc('threads');
    const page = reviewer.page;
    const docId = await trackFresh(reviewer, fixture.docId);
    await openComments(reviewer, docId);
    const rows = () => getTestDb().comment.findMany({ where: { docId } });
    const total = Object.keys(fixture.threads).length;

    // Expand all and collapse all, with every thread shown. A collapsed thread
    // has a one-line preview under its row, and an expanded one doesn't. (The
    // reply box can't tell them apart: a collapsed panel is clipped, not hidden.)
    const previews = page.locator('tbody p.truncate');
    await expect(previews).toHaveCount(total);
    await page.getByTitle('Expand all comment threads').click();
    await expect(previews).toHaveCount(0);
    await expect(page.locator('textarea[placeholder="Reply..."]')).toHaveCount(total);
    await page.getByTitle('Collapse all comment threads').click();
    await expect(previews).toHaveCount(total);

    // Mark all read acts on the threads shown, which in this mode is all of
    // them: every row's read count reaches its message count.
    await page.getByTitle('Mark all visible comments as read').click();
    await expect.poll(async () => (await rows()).filter((r) => r.readMessageCount < r.replyCount + 1).length).toBe(0);
    await expect(page.getByTitle('Expand all unread comment threads')).toBeDisabled();

    // Archive the Inbox: nothing is left in it.
    await byTitle(page, MODE.inbox).click();
    await page.getByTitle('Archive all visible inbox comments').click();
    await expect.poll(async () => (await rows()).filter((r) => r.status === CommentStatus.INBOX).length).toBe(0);
    await expect.poll(() => shown(page, fixture.threads)).toEqual([]);
  });
});
