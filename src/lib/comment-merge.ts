import { prisma } from "@/lib/prisma";
import { logInfo, logWarning } from "@/lib/log";
import { bumpLastCommentActivity } from "@/lib/sync-comments";
import { parseGmailNotificationFromParsed, type ParsedEmail } from "@/lib/parse-gmail-notification";
import { isDiscoId } from "@/lib/disco-id";
import { CommentStatus, CommentType, Prisma } from "@prisma/client";

/**
 * The notification's discussion ID if it's a real disco ID, else null (logged).
 * `extractDiscoId` is an unvalidated regex capture off the notification URL, so
 * a damaged link could in principle yield a malformed value; a malformed value
 * would corrupt a row's join key, so it is never stored. Shared by the comment
 * and suggestion merges.
 */
export function validGmailDiscoId(raw: string | null | undefined, googleDocId: string, tag: string): string | null {
  if (isDiscoId(raw)) return raw;
  if (raw) {
    logWarning(`${tag} ${googleDocId}: skipping thread with unrecognized discussionId ${JSON.stringify(String(raw).slice(0, 40))}`);
  }
  return null;
}

/**
 * Inserts a row for a thread only a Gmail notification knows about, keyed by its
 * disco ID — unless a row with that ID already exists, in which case it is the
 * API sync's to maintain and this is a no-op. Returns whether it inserted.
 * Shared by the comment and suggestion merges.
 */
export async function insertGmailThreadIfAbsent(
  docId: string,
  googleCommentId: string,
  data: Omit<Prisma.CommentUncheckedCreateInput, "docId" | "googleCommentId">,
): Promise<boolean> {
  const existing = await prisma.comment.findFirst({ where: { docId, googleCommentId } });
  if (existing) return false;
  const times = [data.driveCreatedAt, data.driveModifiedAt].map((t) => (t instanceof Date ? t : null));
  // The check above is only a fast path: a thread sync running concurrently
  // (a refresh, a reply route) can insert the same disco ID in between. Skip
  // the duplicate instead of failing on the unique index, which would reject
  // the whole refresh.
  try {
    await prisma.$transaction(async (tx) => {
      await tx.comment.create({ data: { ...data, docId, googleCommentId } });
      await bumpLastCommentActivity(docId, times, tx);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return false;
    throw err;
  }
  return true;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/**
 * Merges comment data from a Gmail notification into the database.
 * Only processes comments when noCommentsPermission is true — these are
 * mentions/assignments in docs where the Drive API can't list comments,
 * so the Gmail notification is the only source.
 *
 * For each comment thread:
 *   1. Check idempotency by googleCommentId (discussion ID).
 *   2. If already exists: skip.
 *   3. If new: insert with INBOX status (mention/assignment = high priority).
 *
 * Safe to call for any doc — if noCommentsPermission is false in the email,
 * or if Drive sync already created the comment, it's a no-op.
 *
 * Protection against Drive sync deleting these comments:
 *   - Inaccessible docs (DENIED/NOT_FOUND) never go through syncComments.
 *   - View-only docs get 403 from comments.list → syncComments returns early.
 *   - If access is later granted, Drive returns the same googleCommentId →
 *     syncDriveComments finds the existing record and updates (no deletion).
 */
export async function mergeCommentsFromGmail(
  docId: string,
  googleDocId: string,
  email: ParsedEmail,
): Promise<{ inserted: number; shouldUnarchive: boolean }> {
  let parsed;
  try {
    parsed = parseGmailNotificationFromParsed(email);
  } catch {
    return { inserted: 0, shouldUnarchive: false };
  }

  if (parsed.type !== "comment" || !parsed.noCommentsPermission || parsed.comments.length === 0) {
    return { inserted: 0, shouldUnarchive: false };
  }

  const emailDate = parsed.date ? new Date(parsed.date) : null;
  let inserted = 0;
  let shouldUnarchive = false;

  for (const thread of parsed.comments) {
    const discoId = validGmailDiscoId(thread.discussionId, googleDocId, "[Comments:Gmail]");
    if (!discoId) continue;

    // Timestamps from reply data
    const firstReply = thread.replies[0];
    const lastReply = thread.replies[thread.replies.length - 1];
    const createdAt = firstReply?.time ? new Date(firstReply.time) : emailDate;
    const modifiedAt = lastReply?.time ? new Date(lastReply.time) : createdAt;
    // Drive's replyCount excludes the root comment; Gmail replies includes all posts
    const replyCount = Math.max(0, thread.replies.length - 1);

    const didInsert = await insertGmailThreadIfAbsent(docId, discoId, {
      type: CommentType.COMMENT,
      resolved: false,
      status: CommentStatus.INBOX,
      mentionedMe: true,
      mentionedMeUnreplied: true,
      assignedToMe: thread.assignedTo === "you",
      isThreadAuthor: false,
      isReplyAuthor: false,
      driveCreatedAt: createdAt,
      driveModifiedAt: modifiedAt,
      replyCount,
      // Gmail never reports deleted replies, so slot space and render space
      // coincide (see src/lib/read-state.ts). Both read counts default to 0,
      // leaving the whole thread unread.
      replySlotCount: replyCount,
    });
    if (!didInsert) continue;
    logInfo(`[Comments:Gmail] ${googleDocId}: inserted comment ${discoId} (no comment access)`);

    shouldUnarchive = true;
    inserted++;
  }

  return { inserted, shouldUnarchive };
}
