/**
 * Edit and delete comments and replies on a doc, via the Drive API.
 *
 * PATCH  { commentId, replyId?, content }  — edit a comment or one of its replies
 * DELETE { commentId, replyId? }           — delete a reply, or the whole thread
 *
 * Drive only permits these on entries authored by the signed-in user; anything
 * else returns 403, which is surfaced as a 403 here rather than a generic 502.
 *
 * Suggestions go through the Docs API instead (updateCommentPost /
 * deleteCommentReply), and only for *replies*: a suggestion's head post is the
 * suggestion itself and can't be edited, and withdrawing a whole suggestion
 * isn't offered (see docs/suggestions.md).
 */
import { NextRequest, NextResponse } from "next/server";
import { getValidSession } from "@/lib/auth-utils";
import { prisma } from "@/lib/prisma";
import {
  getDriveClient,
  editComment,
  editReply,
  deleteComment,
  deleteReply,
  withViewedTimePinned,
  fetchThreadDetail,
  isInvalidGrantError,
  isDriveErrorCode,
  isRateLimitError,
} from "@/lib/google-drive";
import { OfflineModeError } from "@/lib/offline";
import { PostWriteError, writeErrorResponse } from "@/lib/write-errors";
import { syncSingleComment, syncSingleSuggestion, bumpLastCommentActivity, unarchiveDocIfNeeded } from "@/lib/sync-comments";
import { deleteSuggestionReply, editSuggestionReply, findSuggestionReplyIndex, postContentTooLong } from "@/lib/docs-suggestion-threads";
import { countsAfterReplyRemoved } from "@/lib/read-state";
import { logError, logInfo, logWarning } from "@/lib/log";
import { runWithRequestId } from "@/lib/request-context";
import { CommentType, type Doc } from "@prisma/client";
import { commentsFromDocsApi, DOCS_API_COMMENTS_READ_ONLY } from "@/lib/mime-types";

interface EditBody {
  commentId?: string;
  replyId?: string;
  content?: string;
}

/** Shared setup for both handlers: auth, doc ownership, comment lookup. */
async function resolveTarget(req: NextRequest, docId: string) {
  const session = await getValidSession();
  if (!session?.user?.id) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  const userId = session.user.id;

  const doc = await prisma.doc.findUnique({ where: { docId } });
  if (!doc || doc.userId !== userId) {
    return { error: NextResponse.json({ error: "Not found" }, { status: 404 }) };
  }
  if (commentsFromDocsApi(doc.mimeType)) {
    return { error: NextResponse.json({ error: DOCS_API_COMMENTS_READ_ONLY }, { status: 400 }) };
  }

  let body: EditBody;
  try {
    body = (await req.json()) as EditBody;
  } catch {
    return { error: NextResponse.json({ error: "Invalid request body" }, { status: 400 }) };
  }
  const { commentId, replyId } = body;
  if (!commentId) {
    return { error: NextResponse.json({ error: "commentId required" }, { status: 400 }) };
  }

  const record = await prisma.comment.findFirst({
    where: {
      docId,
      OR: [{ googleCommentId: commentId }, { googleSuggestionId: commentId }],
    },
  });
  if (!record) {
    return { error: NextResponse.json({ error: "Comment not found" }, { status: 404 }) };
  }
  if (record.type === CommentType.SUGGESTION) {
    if (!replyId) {
      return {
        error: NextResponse.json(
          { error: "Only replies to a suggestion can be edited or deleted from Docreview, not the suggestion itself" },
          { status: 400 }
        ),
      };
    }
    if (!record.googleSuggestionId) {
      return {
        error: NextResponse.json(
          { error: "This suggestion isn't linked to the document yet. Refresh and try again." },
          { status: 409 }
        ),
      };
    }
  }

  return {
    error: null,
    userId,
    userEmail: session.user.email ?? undefined,
    doc,
    record,
    commentId,
    replyId,
    body,
  };
}

/** Maps write failures to useful statuses instead of a blanket 502. */
function errorResponseForEditOrDelete(
  err: unknown,
  action: "edit" | "delete",
  entity: "comment" | "reply",
  docId: string,
  commentId: string,
  { isSuggestion = false, writeLanded = false }: { isSuggestion?: boolean; writeLanded?: boolean } = {},
) {
  return writeErrorResponse(err, {
    offline: "Offline mode is on, so comments can't be edited or deleted.",
    // The document already changed, so saying "failed" would invite the user
    // to repeat a write that landed.
    landed: `Your ${action} was saved, but Docreview couldn't re-read the thread. Refresh to see it.`,
    // The UI only offers these on your own entries.
    forbidden: `You can only edit or delete your own ${entity === "reply" ? "replies" : "comments"}.`,
    notFound: `This ${entity} no longer exists in the document.`,
    // The Docs API answers 400, not 403, when the post isn't yours (or has an
    // action attached, like an accept).
    ...(isSuggestion ? { badRequest: { status: 403, message: "You can only edit or delete your own replies." } } : {}),
    failed: `Failed to ${action} ${entity}`,
  }, { label: `${action} of ${isSuggestion ? "suggestion " : ""}${entity} ${commentId}`, docId, writeLanded });
}

/** An error that the shared handling reports as "no longer exists" (404). */
function goneError(): Error {
  return Object.assign(new Error("comment no longer exists"), { code: 404 });
}

/**
 * Whether a failed edit is explained by the comment being gone. Drive answers
 * an edit of a deleted comment with an unnamed error ("Unknown Error."), not a
 * 404, so the comment is read once more to find out. When it is gone, the
 * stored row is dropped, as a sync would do. The read changes nothing else.
 * Errors that already have a clear cause are left alone.
 */
async function failedBecauseCommentIsGone(
  err: unknown,
  doc: Doc,
  commentId: string,
  driveAuth: Awaited<ReturnType<typeof getDriveClient>>,
  userEmail: string | undefined,
): Promise<boolean> {
  if (err instanceof OfflineModeError || err instanceof PostWriteError || isInvalidGrantError(err)) return false;
  if (isRateLimitError(err) || [403, 404, 429].some((code) => isDriveErrorCode(err, code))) return false;
  try {
    // Null means Drive returned the comment as deleted or empty.
    if (await fetchThreadDetail(driveAuth, doc.googleDocId, commentId, userEmail)) return false;
  } catch (readErr) {
    if (!isDriveErrorCode(readErr, 404)) {
      // The original error is the one to report.
      logWarning(`[API] couldn't re-read comment ${commentId} on ${doc.googleDocId} after a failed edit: ${(readErr as { message?: string }).message ?? readErr}`);
      return false;
    }
  }
  logWarning(`[API] edit of comment ${commentId} on ${doc.googleDocId} failed because the comment is gone (Drive answered: ${(err as { message?: string }).message ?? err})`);
  await prisma.$transaction(async (tx) => {
    const removed = await tx.comment.deleteMany({ where: { docId: doc.docId, googleCommentId: commentId, type: CommentType.COMMENT } });
    if (removed.count > 0) await bumpLastCommentActivity(doc.docId, [new Date()], tx);
  });
  return true;
}

/** Re-reads a thread after a successful write, tagging any failure so it isn't
 *  mistaken for the write itself failing. */
async function resyncAfterWrite(
  ...args: Parameters<typeof syncSingleComment>
): Promise<Awaited<ReturnType<typeof syncSingleComment>>> {
  try {
    const result = await syncSingleComment(...args);
    // A 403 here doesn't undo the write — report it the same way as a thrown
    // failure so the user is told their change was saved.
    if (result.permissionDenied) throw new PostWriteError(new Error("comment access denied (403)"));
    return result;
  } catch (err) {
    if (err instanceof PostWriteError) throw err;
    throw new PostWriteError(err);
  }
}

/** Re-syncs a suggestion after a reply edit/delete, in the response shape the
 *  client expects. A failure here is a PostWriteError: the write landed. */
async function resyncSuggestionAfterWrite(
  doc: Doc,
  suggestionId: string,
  driveAuth: Awaited<ReturnType<typeof getDriveClient>>,
  userEmail: string | undefined,
) {
  let result;
  try {
    result = await syncSingleSuggestion(doc, suggestionId, driveAuth, userEmail);
  } catch (err) {
    throw new PostWriteError(err);
  }
  if (result.unavailable || !result.comment) {
    throw new PostWriteError(new Error(`suggestion re-read failed (${result.unavailable ?? "row missing"})`));
  }
  await unarchiveDocIfNeeded(doc.docId, doc.status, result.shouldUnarchive);
  return {
    comment: result.comment,
    threads: result.thread ? { [result.thread.id]: result.thread } : {},
    ...(result.suggestionContent ? { suggestionContent: { [suggestionId]: result.suggestionContent } } : {}),
  };
}

/**
 * Finds the reply's position before it is deleted. A failed lookup doesn't
 * block the delete: the stored read boundary just isn't shifted, as when the
 * reply is deleted in the doc itself.
 */
async function replyIndexBeforeDelete(
  driveAuth: Awaited<ReturnType<typeof getDriveClient>>,
  googleDocId: string,
  suggestionId: string,
  postId: string,
): Promise<number | null> {
  try {
    return await findSuggestionReplyIndex(driveAuth, googleDocId, suggestionId, postId);
  } catch (err) {
    if (isInvalidGrantError(err)) throw err;
    logWarning(`[API] couldn't read reply positions for suggestion ${suggestionId} on ${googleDocId}: ${(err as { message?: string }).message ?? err}`);
    return null;
  }
}

/**
 * Moves the stored reply and read counts down past a deleted suggestion reply.
 * Suggestion threads drop deleted replies, so without this the re-sync would
 * see the later replies in lower positions and treat the next unread one as
 * read.
 */
async function shiftCountsForDeletedReply(commentId: string, replyIndex: number) {
  // Runs right after the delete lands, inside withViewedTimePinned: a DB
  // failure here is logged, not thrown, so it can't skip the viewed-time restore.
  try {
    const row = await prisma.comment.findUnique({ where: { commentId } });
    if (!row) return;
    const next = countsAfterReplyRemoved(row, replyIndex);
    if (next) await prisma.comment.update({ where: { commentId }, data: next });
  } catch (err) {
    logError(`[API] couldn't shift read counts after deleting a reply on ${commentId}:`, err);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ docId: string }> }
) {
  return runWithRequestId("PATCH", req, async () => {
    const { docId } = await params;
    const target = await resolveTarget(req, docId);
    if (target.error) return target.error;
    const { doc, userId, userEmail, record, commentId, replyId, body } = target;

    const content = body.content?.trim();
    if (!content) {
      return NextResponse.json({ error: "content required" }, { status: 400 });
    }

    if (record.type === CommentType.SUGGESTION) {
      if (postContentTooLong(content)) {
        return NextResponse.json({ error: "Reply is too long for Google Docs (2048 bytes max)" }, { status: 400 });
      }
      // withViewedTimePinned still calls Drive after the write returns, so a
      // failure there must not be reported as a failed edit.
      let writeLanded = false;
      try {
        const driveAuth = await getDriveClient(userId);
        const suggestionId = record.googleSuggestionId!;
        await withViewedTimePinned(driveAuth, doc.googleDocId, `edit suggestion reply=${replyId}`, async () => {
          await editSuggestionReply(driveAuth, doc.googleDocId, suggestionId, replyId!, content);
          writeLanded = true;
        });
        return NextResponse.json(await resyncSuggestionAfterWrite(doc, suggestionId, driveAuth, userEmail));
      } catch (err) {
        return errorResponseForEditOrDelete(err, "edit", "reply", docId, commentId, { isSuggestion: true, writeLanded });
      }
    }

    let writeLanded = false;
    let driveAuth: Awaited<ReturnType<typeof getDriveClient>> | undefined;
    let haveAuth = false;
    try {
      const auth = await getDriveClient(userId);
      driveAuth = auth;
      haveAuth = true;
      const label = replyId ? `edit reply=${replyId}` : `edit comment=${commentId}`;
      await withViewedTimePinned(driveAuth, doc.googleDocId, label, async () => {
        await (replyId
          ? editReply(auth, doc.googleDocId, commentId, replyId, content)
          : editComment(auth, doc.googleDocId, commentId, content));
        writeLanded = true;
      });

      // Re-read from Drive so the client renders the stored content, not the
      // text it optimistically typed (Drive may normalize it).
      // selfEdited: this bumps Drive's modifiedTime, but the user's own edit is
      // not activity that should move the comment back to their Inbox.
      const result = await resyncAfterWrite(doc, commentId, auth, {
        userEmail,
        expectRecentComment: true,
        selfEdited: true,
      });
      if (!result.comment) {
        // The entry was edited but the thread vanished between the two calls:
        // it was deleted meanwhile, here or in the doc. The re-read has dropped
        // the stored row. Report that the comment is gone.
        return errorResponseForEditOrDelete(goneError(), "edit", "comment", docId, commentId);
      }
      return NextResponse.json({
        comment: result.comment,
        threads: result.thread ? { [result.thread.id]: result.thread } : {},
      });
    } catch (err) {
      if (!writeLanded && haveAuth && await failedBecauseCommentIsGone(err, doc, commentId, driveAuth!, userEmail)) {
        return errorResponseForEditOrDelete(goneError(), "edit", "comment", docId, commentId);
      }
      return errorResponseForEditOrDelete(err, "edit", replyId ? "reply" : "comment", docId, commentId, { writeLanded });
    }
  });
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ docId: string }> }
) {
  return runWithRequestId("DELETE", req, async () => {
    const { docId } = await params;
    const target = await resolveTarget(req, docId);
    if (target.error) return target.error;
    const { doc, userId, userEmail, record, commentId, replyId } = target;

    if (record.type === CommentType.SUGGESTION) {
      let writeLanded = false;
      try {
        const driveAuth = await getDriveClient(userId);
        const suggestionId = record.googleSuggestionId!;
        const replyIndex = await replyIndexBeforeDelete(driveAuth, doc.googleDocId, suggestionId, replyId!);
        await withViewedTimePinned(driveAuth, doc.googleDocId, `delete suggestion reply=${replyId}`, async () => {
          await deleteSuggestionReply(driveAuth, doc.googleDocId, suggestionId, replyId!);
          writeLanded = true;
          // Shift right away, before anything else that can throw: skipping it
          // would make the next sync credit the next unread reply as read.
          if (replyIndex !== null) await shiftCountsForDeletedReply(record.commentId, replyIndex);
        });
        return NextResponse.json(await resyncSuggestionAfterWrite(doc, suggestionId, driveAuth, userEmail));
      } catch (err) {
        return errorResponseForEditOrDelete(err, "delete", "reply", docId, commentId, { isSuggestion: true, writeLanded });
      }
    }

    let writeLanded = false;
    try {
      const driveAuth = await getDriveClient(userId);
      const label = replyId ? `delete reply=${replyId}` : `delete comment=${commentId}`;
      await withViewedTimePinned(driveAuth, doc.googleDocId, label, async () => {
        await (replyId
          ? deleteReply(driveAuth, doc.googleDocId, commentId, replyId)
          : deleteComment(driveAuth, doc.googleDocId, commentId));
        writeLanded = true;
      });

      // Deleting a reply leaves the thread — re-sync it so replyCount and the
      // derived status flags follow. Deleting the comment removes the thread,
      // so drop our record instead of syncing a thread that no longer exists.
      if (replyId) {
        const result = await resyncAfterWrite(doc, commentId, driveAuth, {
          userEmail,
          expectRecentComment: true,
          selfEdited: true,
        });
        return NextResponse.json({
          comment: result.comment,
          threads: result.thread ? { [result.thread.id]: result.thread } : {},
          deleted: result.deleted,
        });
      }

      await prisma.$transaction(async (tx) => {
        // deleteMany: the row can be gone already, when an edit of this comment
        // that was still saving re-read the thread after the delete landed.
        await tx.comment.deleteMany({ where: { commentId: record.commentId } });
        await bumpLastCommentActivity(doc.docId, [new Date()], tx);
      });
      logInfo(`[Comments] ${doc.googleDocId}: deleted comment thread ${commentId}`);
      return NextResponse.json({ deleted: true });
    } catch (err) {
      return errorResponseForEditOrDelete(err, "delete", replyId ? "reply" : "comment", docId, commentId, { writeLanded });
    }
  });
}
