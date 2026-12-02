/**
 * Shared setup and cleanup for write tests on the `scratch` fixture doc. Used
 * by this suite and by the extension suite.
 */

import { DocStatus } from '@prisma/client';
import { getFixtureDoc } from '../shared/fixtures-file';
import { setShareRole, waitForCommentAccess, waitForEditAccess, getDoc, docText, batchUpdate, insertTextReq, insertCommentReq, replyReq, deleteReplyReq, rejectSuggestionReq, createdSuggestionIds, createdCommentIds } from '../shared/google-docs-api';
import { getTestDb } from '../shared/test-db';
import { TEST_BASE_URL } from '../shared/test-env';
import type { OAuth2Client } from 'google-auth-library';
import type { ApiPost } from '../shared/google-docs-api';
import type { AppUser } from '../shared/docreview-app';

/** A user who can change the doc through the Google APIs. */
type DocUser = { google: OAuth2Client };
/** The doc's owner, who can also change their docreview record of it. */
type OwnerUser = DocUser & AppUser;

/** The first two words of the scratch doc ("Scratch document"), which its text always starts with. */
const COMMENT_ANCHOR = { startIndex: 1, endIndex: 17 };

/**
 * Give the reviewer their usual access to the scratch doc, and wait until
 * Google applies it. Tests that remove or change the share call this before as
 * well as after, in case an earlier run was killed with the share changed.
 */
export async function restoreScratchShare(owner: DocUser, reviewer: DocUser & { email: string }): Promise<void> {
  const fixture = getFixtureDoc('scratch');
  await setShareRole(owner.google, fixture.docId, reviewer.email, fixture.reviewerRole);
  await waitForCommentAccess(reviewer.google, fixture.docId, true);
  // The usual role is below editor. A test that made the reviewer an editor waits for that to end too.
  if (fixture.reviewerRole !== 'writer') await waitForEditAccess(reviewer.google, fixture.docId, false);
}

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

/** The posts after the head of a comment on the scratch doc, as the Docs API lists them now. */
async function repliesOf(user: DocUser, commentId: string): Promise<ApiPost[]> {
  const thread = (await getDoc(user.google, scratchDocId())).comments?.find((c) => c.commentId === commentId);
  return thread?.replies ?? [];
}

/**
 * As `user`, reply on a comment of the scratch doc. Returns the reply's post
 * ID, which is what deleting it needs.
 */
export async function addReply(user: DocUser, commentId: string, text: string): Promise<string> {
  const res = await batchUpdate(user.google, scratchDocId(), [replyReq({ commentId }, text)]);
  const postId = res.replies?.[0]?.addCommentReply?.post?.postId;
  if (postId) return postId;
  // No ID in the response: find the reply on the thread by its text. A read
  // just after a write can miss it, so look a few times.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1500));
    const post = (await repliesOf(user, commentId)).find((p) => p.content === text);
    if (post) return post.postId;
  }
  throw new Error(`The reply "${text}" did not appear on comment ${commentId}`);
}

/**
 * As `user`, delete a reply they wrote on a comment of the scratch doc, and
 * wait until Google no longer lists it as a live reply. A sync that ran before
 * that would still see the reply and treat it as new.
 */
export async function deleteReply(user: DocUser, commentId: string, postId: string): Promise<void> {
  await batchUpdate(user.google, scratchDocId(), [deleteReplyReq({ commentId }, postId)]);
  for (let attempt = 0; attempt < 4; attempt++) {
    await new Promise((r) => setTimeout(r, 1000));
    const post = (await repliesOf(user, commentId)).find((p) => p.postId === postId);
    if (!post || post.deleted) return;
  }
  throw new Error(`Reply ${postId} on comment ${commentId} is still listed after deleting it`);
}

/**
 * Leave the scratch doc as the next test expects it: no open suggestions, no
 * open comments, and in the owner's Inbox. Some tests end with a thread still
 * open or the doc archived, and a test that fails part way can too. Call from
 * `afterEach` with the owner, who can close any thread.
 */
export async function tidyScratchDoc(owner: OwnerUser): Promise<void> {
  const googleDocId = scratchDocId();
  try {
    const doc = await getDoc(owner.google, googleDocId);
    const requests = [
      ...(doc.suggestions ?? []).filter((s) => s.status === 'OPEN').map((s) => rejectSuggestionReq(s.suggestionId)),
      ...(doc.comments ?? []).filter((c) => c.status === 'OPEN').map((c) => replyReq({ commentId: c.commentId }, undefined, 'RESOLVE')),
    ];
    if (requests.length > 0) await batchUpdate(owner.google, googleDocId, requests);
  } finally {
    await returnToInbox(owner);
  }
}

/** Put the scratch doc back in a user's docreview Inbox, if they track it and it isn't there. */
export async function returnToInbox(user: AppUser): Promise<void> {
  const googleDocId = scratchDocId();
  const tracked = await getTestDb().doc.findUnique({
    where: { userId_googleDocId: { userId: user.userId, googleDocId } },
    select: { docId: true, status: true },
  });
  if (tracked && tracked.status !== DocStatus.INBOX) {
    const res = await user.api.patch(`${TEST_BASE_URL}/api/docs/${tracked.docId}`, { data: { status: DocStatus.INBOX } });
    if (!res.ok()) throw new Error(`Returning the scratch doc to the Inbox of ${user.role ?? 'the test user'} failed with status ${res.status()}`);
  }
}
