/**
 * Changes to the reviewer's access to a doc, on the scratch doc. The owner
 * removes and restores the share through the Drive API.
 */

import { AccessState } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { shareDoc, setShareRole, unshareDoc } from '../shared/google-docs-api';
import { getTestDb } from '../shared/test-db';
import { test, expect, ensureTracked, openComments, refreshCommentsUntil, type TestUser } from './fixtures';

async function accessState(docId: string): Promise<AccessState | undefined> {
  return (await getTestDb().doc.findUnique({ where: { docId }, select: { accessState: true } }))?.accessState;
}

test.describe('Access changes', () => {
  // Every other test needs the reviewer to have their usual access, so set it
  // on both sides of the test: before, in case an earlier run of this spec or
  // of thread-actions.spec.ts was killed with the share removed or raised.
  const restoreShare = async ({ owner, reviewer }: { owner: TestUser; reviewer: TestUser }) => {
    const fixture = getFixtureDoc('scratch');
    await setShareRole(owner.google, fixture.docId, reviewer.email, fixture.reviewerRole);
  };
  test.beforeEach(restoreShare);
  test.afterEach(restoreShare);

  test('a doc the reviewer loses access to is marked inaccessible, and recovers when access returns', async ({ owner, reviewer }) => {
    const fixture = getFixtureDoc('scratch');
    const docId = await ensureTracked(reviewer, fixture.docId);
    await openComments(reviewer, docId);
    expect(await accessState(docId)).toBe(AccessState.OK);

    expect(await unshareDoc(owner.google, fixture.docId, reviewer.email)).toBe(true);
    // The refresh request itself succeeds: losing access is an expected outcome.
    await refreshCommentsUntil(reviewer.page, async () => (await accessState(docId)) !== AccessState.OK);
    // Drive answers 404 for a private doc the user can't see, and 403 in some
    // cases, so either "not found" or "denied" is right. It must not stay OK.
    expect([AccessState.NOT_FOUND, AccessState.DENIED]).toContain(await accessState(docId));

    await shareDoc(owner.google, fixture.docId, reviewer.email, fixture.reviewerRole);
    await refreshCommentsUntil(reviewer.page, async () => (await accessState(docId)) === AccessState.OK);
    expect(await accessState(docId)).toBe(AccessState.OK);
  });
});
