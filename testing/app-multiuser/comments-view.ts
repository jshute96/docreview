/**
 * Helpers for the comments page's show modes and filters, checked against the
 * threads of a fixture doc.
 */

import type { Page } from '@playwright/test';
import type { FixtureThread } from '../shared/fixtures-file';
import { expect, clickToExclude } from './fixtures';

export type Threads = Record<string, FixtureThread>;

/** The names of the fixture threads that match `keep`, sorted. */
export function names(threads: Threads, keep: (t: FixtureThread) => boolean): string[] {
  return Object.entries(threads).filter(([, t]) => keep(t)).map(([name]) => name).sort();
}

/** The names of the fixture threads the comment table shows now, sorted. */
export async function shown(page: Page, threads: Threads): Promise<string[]> {
  const rows = await page.locator('tbody').allInnerTexts();
  return names(threads, (t) => rows.some((row) => row.includes(t.text)));
}

/** What the fixture's record of a thread means for the reviewer, whom these specs run as. */
export const REVIEWER = {
  /** The reviewer started the thread. */
  mine: (t: FixtureThread) => t.author === 'reviewer',
  /** The reviewer started the thread or replied on it. */
  involved: (t: FixtureThread) => t.author === 'reviewer' || t.repliedBy.includes('reviewer'),
  /** The thread is open. */
  open: (t: FixtureThread) => t.status === 'open',
};

export const MODE = {
  inbox: 'Show inbox comments',
  open: 'Show all unresolved comments',
  all: 'Show all comments including resolved',
};
export const FILTER = {
  mine: 'Comments you started',
  replied: "Comments you've replied to",
  resolved: 'Resolved comments',
  unread: 'Unread comments',
  starred: 'Starred comments',
  suggestions: 'Suggestions',
};

/** A button whose title starts with `title`. The titles continue with thread counts. */
export function byTitle(page: Page, title: string) {
  return page.locator(`button[title^="${title}"]`);
}

export type FilterState = 'off' | 'include' | 'exclude';

/**
 * Sets the comment filters to a wanted state.
 *
 * A filter button cycles off → include → exclude → off, but a click that comes
 * more than a second after the last click on that button turns an active filter
 * off instead. So the only dependable route to a state is through "off": wait
 * out the second and click once to turn the filter off, then click once for
 * include or twice in a row for exclude.
 */
export class Filters {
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
    if (wanted === 'include') await button.click();
    if (wanted === 'exclude') await clickToExclude(button);
    this.state.set(title, { value: wanted, clickedAt: Date.now() });
  }
}

/** Check that the comment table shows exactly the fixture threads that match `keep`. */
export async function expectShown(page: Page, threads: Threads, keep: (t: FixtureThread) => boolean): Promise<void> {
  const expected = names(threads, keep);
  await expect.poll(() => shown(page, threads)).toEqual(expected);
  // Each thread is one <tbody>, so this also rules out rows that match no fixture thread.
  await expect(page.locator('tbody')).toHaveCount(expected.length);
}
