/**
 * Shared setup and cleanup for write tests on the `scratch` fixture doc. Used
 * by this suite and by the extension suite.
 */

import { DocStatus } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { getDoc, docText, batchUpdate, insertTextReq, insertCommentReq, replyReq, rejectSuggestionReq, createdSuggestionIds, createdCommentIds } from '../shared/google-docs-api';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import type { OAuth2Client } from 'google-auth-library';
import type { AppUser } from '../shared/docreview-app';

/** A user who can change the doc through the Google APIs. */
type DocUser = { google: OAuth2Client };
/** The doc's owner, who can also change their docreview record of it. */
type OwnerUser = DocUser & AppUser;

/** The first two words of the scratch doc ("Scratch document"), which its text always starts with. */
const COMMENT_ANCHOR = { startIndex: 1, endIndex: 17 };

/** The Google Doc ID of the scratch doc. */
export function scratchDocId(): string {
  return getFixtureDoc('scratch').docId;
}

/**
 * As `user`, suggest adding `word` at the end of the scratch doc. Returns the suggestion ID.
 *
 * Docs merges an insertion into an open suggestion by the same author right
 * next to it, and then reports no new suggestion. `tidyScratchDoc` keeps the
 * doc free of open suggestions between tests so that doesn't happen.
 */
export async function suggestWord(user: DocUser, word: string): Promise<string> {
  const googleDocId = scratchDocId();
  const { text, base } = docText(await getDoc(user.google, googleDocId));
  // The body ends with a newline that can't be written past, so insert before it.
  const res = await batchUpdate(user.google, googleDocId, [insertTextReq(base + text.length - 1, ` ${word}`)], { suggest: true });
  return createdSuggestionIds(res)[0];
}

/** As `user`, add a comment anchored to the start of the scratch doc. Returns the comment ID. */
export async function addComment(user: DocUser, text: string): Promise<string> {
  return createdCommentIds(await batchUpdate(user.google, scratchDocId(), [insertCommentReq(COMMENT_ANCHOR, text)]))[0];
}

/**
 * Leave the scratch doc as the next test expects it: no open suggestions, no
 * open comments, and in the owner's Inbox. Some tests end with a thread still
 * open or the doc archived, and a test that fails part way can too. Call from
 * `afterEach` with the owner, who can close any thread.
 */
export async function tidyScratchDoc(owner: OwnerUser): Promise<void> {
  const googleDocId = scratchDocId();
  const doc = await getDoc(owner.google, googleDocId);
  const requests = [
    ...(doc.suggestions ?? []).filter((s) => s.status === 'OPEN').map((s) => rejectSuggestionReq(s.suggestionId)),
    ...(doc.comments ?? []).filter((c) => c.status === 'OPEN').map((c) => replyReq({ commentId: c.commentId }, undefined, 'RESOLVE')),
  ];
  if (requests.length > 0) await batchUpdate(owner.google, googleDocId, requests);

  await returnToInbox(owner);
}

/** Put the scratch doc back in the owner's Inbox, if they track it and it isn't there. */
export async function returnToInbox(owner: OwnerUser): Promise<void> {
  const googleDocId = scratchDocId();
  const tracked = await getTestDb().doc.findUnique({
    where: { userId_googleDocId: { userId: owner.userId, googleDocId } },
    select: { docId: true, status: true },
  });
  if (tracked && tracked.status !== DocStatus.INBOX) {
    const res = await owner.api.patch(`${TEST_BASE_URL}/api/docs/${tracked.docId}`, { data: { status: DocStatus.INBOX } });
    if (!res.ok()) throw new Error(`Returning the scratch doc to the owner's Inbox failed with status ${res.status()}`);
  }
}
