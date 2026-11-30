// Status and doc-unarchive rules for an existing suggestion row receiving new
// thread data from the Docs API suggestion-thread sync (sync-comments.ts).
//
// These parallel the comment rules (computeCommentStatus / updateExistingComment
// in sync-comments.ts, and docs/inbox-states.md), adapted for suggestions:
// nothing can be assigned, and accepting/rejecting stands in for resolving.

import { CommentStatus, DocRole, type Doc } from "@prisma/client";

export type SuggestionAction = "accept" | "reject";

/** The incoming state of one suggestion thread, in slot space (see
 *  src/lib/read-state.ts). Sources without tombstones pass live counts. */
export interface SuggestionThreadState {
  resolved: boolean;
  isThreadAuthor: boolean;
  isReplyAuthor: boolean;
  /** Mentioned anywhere in the thread. */
  mentionedMe: boolean;
  /** Live replies — the accept/reject post counts, like a comment's resolve. */
  liveReplyCount: number;
  /** Slot-indexed, length = new slot count. */
  replyMentionedMeFlags: boolean[];
  replyAuthorMeFlags: boolean[];
  /** Slot-indexed tombstone flags; omitted for sources that have none. */
  replyDeleted?: boolean[];
  /** The user authored the last accept/reject. */
  iResolvedIt: boolean;
  /** The action of the last accept/reject post, if any. */
  lastResolveAction?: SuggestionAction;
}

/**
 * Target status for an existing suggestion, or undefined to leave it as is.
 * `oldSlotCount` is the stored slot count to compare the incoming flags against.
 *
 * Keep in sync with computeCommentStatus() in sync-comments.ts.
 */
export function computeSuggestionStatusUpdate(
  doc: Pick<Doc, "role">,
  existing: { status: CommentStatus },
  oldSlotCount: number,
  s: SuggestionThreadState,
): typeof CommentStatus.INBOX | typeof CommentStatus.ARCHIVED | undefined {
  const newSlots = s.replyAuthorMeFlags.length;
  const isLive = (i: number) => !s.replyDeleted?.[i];
  const newIdx = Array.from({ length: Math.max(0, newSlots - oldSlotCount) }, (_, k) => oldSlotCount + k).filter(isLive);
  const hasNewReplies = newIdx.length > 0;
  const newReplyMentionsMe = newIdx.some((i) => s.replyMentionedMeFlags[i]);

  // New reply @-mentions me → INBOX (overrides MUTED)
  if (newReplyMentionsMe) return CommentStatus.INBOX;

  // MUTED without new mention → preserve (don't check further).
  // Must be before resolve rules so muted suggestions stay muted even on
  // accept/reject (consistent with comment behavior where the MUTED fast-path
  // fires before computeCommentStatus).
  if (existing.status === CommentStatus.MUTED) return undefined;

  // I accepted or rejected it → ARCHIVED, whoever wrote the suggestion. Same as
  // a comment I resolved myself (computeCommentStatus): closing it was my own
  // action, so there's nothing left for me to look at.
  if (s.resolved && s.iResolvedIt) return CommentStatus.ARCHIVED;

  // My suggestion was accepted with no discussion replies → ARCHIVED (silent accept,
  // nothing interesting to see). Rejections or threads with replies stay — may need
  // follow-up. Applies regardless of who accepted it.
  if (s.resolved && s.isThreadAuthor && s.lastResolveAction === "accept") {
    // Archive if the only reply is the accept action itself (no discussion)
    if (s.liveReplyCount <= 1) return CommentStatus.ARCHIVED;
  }

  // Check for new activity
  if (!hasNewReplies) return undefined;

  // With new activity, apply relevance rules
  if (s.mentionedMe) return CommentStatus.INBOX;
  if (doc.role === DocRole.AUTHOR) return CommentStatus.INBOX;
  if (s.isThreadAuthor) {
    // Only INBOX if someone else replied (not just my own self-replies)
    if (newIdx.some((i) => !s.replyAuthorMeFlags[i])) return CommentStatus.INBOX;
  } else if (s.isReplyAuthor) {
    // I participated on someone else's suggestion — any activity → INBOX
    return CommentStatus.INBOX;
  }

  return undefined;
}

/**
 * Doc-level unarchive rules for an existing suggestion update. Parallels the
 * three rules in sync-comments.ts (`updateExistingComment`), all gated on
 * `!isRead` so my own activity doesn't resurface an archived doc.
 */
export function suggestionShouldUnarchive(opts: {
  previousStatus: CommentStatus;
  targetStatus: CommentStatus;
  hasNewReplies: boolean;
  wasResolved: boolean;
  isResolved: boolean;
  iResolvedIt: boolean;
  isRead: boolean;
}): boolean {
  if (opts.isRead) return false;

  // 1. Status transitions from non-INBOX to INBOX
  if (opts.previousStatus !== CommentStatus.INBOX && opts.targetStatus === CommentStatus.INBOX) return true;

  // If this sync is archiving the suggestion (e.g., silent-accept on my own
  // suggestion routes it INBOX → ARCHIVED), don't resurface the doc — there's
  // nothing interesting there for the user to look at. Rules 2 and 3 only
  // apply when the suggestion ends up in INBOX.
  if (opts.targetStatus !== CommentStatus.INBOX) return false;

  // 2. Existing INBOX with new replies (unless I resolved/accepted/rejected it myself)
  if (opts.previousStatus === CommentStatus.INBOX && opts.hasNewReplies && !(opts.isResolved && opts.iResolvedIt)) return true;

  // 3. INBOX suggestion is resolved by someone else — mirrors the comment rule
  // at sync-comments.ts. Like it, this fires on the resolve *transition* only:
  // a standing resolved-by-not-me state would re-fire on every sync and make
  // the doc impossible to archive.
  //
  // Accept vs reject is NOT differentiated here — both are "resolved by
  // not-me". The distinction has already been made upstream in
  // computeSuggestionStatusUpdate: a silent accept of my own suggestion
  // routes targetStatus to ARCHIVED (and is blocked by the gate above), while
  // a rejection, or an accept with discussion, leaves targetStatus on INBOX
  // and reaches this rule as "worth surfacing for follow-up".
  if (opts.previousStatus === CommentStatus.INBOX && !opts.wasResolved && opts.isResolved && !opts.iResolvedIt) return true;

  return false;
}

/**
 * The stronger of two statuses the user may have chosen for the same
 * suggestion, used when two rows for it are merged: Muted beats Archived beats
 * Inbox.
 */
export function strongerUserStatus(a: CommentStatus, b: CommentStatus): CommentStatus {
  const rank = (s: CommentStatus) => (s === CommentStatus.MUTED ? 2 : s === CommentStatus.ARCHIVED ? 1 : 0);
  return rank(b) > rank(a) ? b : a;
}
