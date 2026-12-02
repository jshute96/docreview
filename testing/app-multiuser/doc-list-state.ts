/**
 * A known docreview state for six of the fixture files in one user's doc list,
 * for tests of the doc list page and its dialogs. Nothing here writes to
 * Google: the state is set and cleared through the docreview API.
 *
 * A test that the request budget stops can't clear its state, because its
 * browser context is closed. The next `arrange` or `reset` clears it.
 */

import { DocRole, DocStatus } from '@prisma/client';
import type { Locator, Page } from '@playwright/test';
import { getFixtureDoc, type FixtureName } from '../shared/fixtures-file';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import { expect, ensureTracked, syncDocRecord, type TestUser } from './fixtures';

export const NAMES: FixtureName[] = ['threads', 'viewer', 'scratch', 'tabs', 'sheet', 'slides'];
export type DocIds = Record<FixtureName, string>;

export const NOTES = 'Budget review notes\nSecond line of notes';
export const LABEL_A = 'Fixture-A';
export const LABEL_B = 'Fixture-B';

/** Titles of the doc list's filter buttons. */
export const DOC_FILTER = {
  author: 'Docs that have the Author tag',
  inbox: 'Inbox (unarchived) docs',
  comments: 'Docs with open comments',
};

export interface Arranged {
  docIds: DocIds;
  labelA: string;
  labelB: string;
}

export async function patchDoc(user: TestUser, docId: string, data: Record<string, unknown>): Promise<void> {
  const res = await user.api.patch(`${TEST_BASE_URL}/api/docs/${docId}`, { data });
  expect(res.ok(), `PATCH of doc ${docId} returned ${res.status()}`).toBe(true);
}

/** Create a label for the user. Returns its ID. */
export async function makeLabel(user: TestUser, name: string): Promise<string> {
  const res = await user.api.post(`${TEST_BASE_URL}/api/labels`, { data: { name } });
  expect(res.ok(), `creating label ${name} returned ${res.status()}`).toBe(true);
  return ((await res.json()) as { labelId: string }).labelId;
}

/** The user's docreview record of a fixture file with its labels, if there is one. */
export function trackedDoc(user: TestUser, name: FixtureName) {
  return getTestDb().doc.findUnique({
    where: { userId_googleDocId: { userId: user.userId, googleDocId: getFixtureDoc(name).docId } },
    include: { labels: { include: { label: true } } },
  });
}

/** Remove the labels these tests create, and the star, notes, role and status they set. */
export async function reset(user: TestUser): Promise<void> {
  // Label names are stored encoded, so match them here and not in the query.
  const labels = (await getTestDb().label.findMany({ where: { userId: user.userId } }))
    .filter((label) => label.name.startsWith('Fixture-')); // every label these specs make has this prefix
  for (const label of labels) {
    const res = await user.api.delete(`${TEST_BASE_URL}/api/labels/${label.labelId}`);
    expect(res.ok(), `deleting label ${label.name} returned ${res.status()}`).toBe(true);
  }
  for (const name of NAMES) {
    const doc = await trackedDoc(user, name);
    if (doc) {
      await patchDoc(user, doc.docId, { status: DocStatus.INBOX, isStarred: false, notes: null, role: DocRole.REVIEWER, labelIds: [] });
    }
  }
}

/**
 * Track the six fixture files and give them this state:
 * - `threads`: starred, with notes and label A
 * - `tabs`: labels A and B
 * - `sheet`: the Author role
 * - `slides`: archived
 * - `scratch` and `viewer`: nothing set
 */
export async function arrange(user: TestUser): Promise<Arranged> {
  await reset(user);
  const docIds = {} as DocIds;
  for (const name of NAMES) docIds[name] = await ensureTracked(user, getFixtureDoc(name).docId);
  // Write tests leave this user's record of the scratch doc showing a thread as
  // open that was closed afterwards. Sync it, so its counts are the current ones.
  await syncDocRecord(user, getFixtureDoc('scratch').docId);
  const labelA = await makeLabel(user, LABEL_A);
  const labelB = await makeLabel(user, LABEL_B);
  await patchDoc(user, docIds.threads, { isStarred: true, notes: NOTES, labelIds: [labelA] });
  await patchDoc(user, docIds.tabs, { labelIds: [labelA, labelB] });
  await patchDoc(user, docIds.sheet, { role: DocRole.AUTHOR });
  await patchDoc(user, docIds.slides, { status: DocStatus.ARCHIVED });
  return { docIds, labelA, labelB };
}

/** Load the doc list and wait until its buttons respond: a click before hydration does nothing. */
export async function gotoDocList(page: Page): Promise<void> {
  await page.goto(`${TEST_BASE_URL}/docs`);
  await page.waitForLoadState('networkidle');
}

export function docLink(page: Page, docId: string): Locator {
  return page.locator(`a[href="/comments/${docId}"]`);
}

export function docRow(page: Page, docId: string): Locator {
  return page.locator('tr', { has: docLink(page, docId) });
}
