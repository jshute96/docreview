/**
 * Cleanup for tests that add a comment of their own to a fixture file whose
 * recorded threads must stay as they are.
 */

import type { OAuth2Client } from 'google-auth-library';
import { getFixtureDoc, type FixtureName } from '../shared/fixtures-file';
import { deleteDriveComment, listDriveComments } from '../shared/google-docs-api';

/** The text that the Sheet and Slides write tests of both suites start their comments with. */
export const TEST_COMMENT = /^Owner comment (pane|cell)/;

/**
 * As the owner, delete the comments on a fixture file that its record doesn't
 * list and whose text matches `written`: the pattern of the comments the tests
 * add. The pattern keeps this from deleting a recorded thread that the Drive
 * API lists under another ID.
 */
export async function deleteUnrecordedComments(owner: OAuth2Client, name: FixtureName, written: RegExp): Promise<void> {
  const fixture = getFixtureDoc(name);
  const recorded = new Set(Object.values(fixture.threads).map((t) => t.discoId));
  for (const comment of await listDriveComments(owner, fixture.docId)) {
    if (!recorded.has(comment.id) && written.test(comment.content ?? '')) {
      await deleteDriveComment(owner, fixture.docId, comment.id);
    }
  }
}
