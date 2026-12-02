import { NextRequest, NextResponse } from "next/server";
import { getValidSession } from "@/lib/auth-utils";
import { prisma } from "@/lib/prisma";
import { getDriveClient, replyToComment, withViewedTimePinned } from "@/lib/google-drive";
import { PostWriteError, writeErrorResponse } from "@/lib/write-errors";
import { syncSingleComment, syncSingleSuggestion, unarchiveDocIfNeeded } from "@/lib/sync-comments";
import { postContentTooLong, writeSuggestion } from "@/lib/docs-suggestion-threads";
import type { SuggestionAction } from "@/lib/suggestion-status";
import { CommentType, type Comment, type Doc } from "@prisma/client";
import { runWithRequestId } from "@/lib/request-context";
import { commentsFromDocsApi, DOCS_API_COMMENTS_READ_ONLY } from "@/lib/mime-types";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ docId: string }> }
) {
  return runWithRequestId("POST", req, async () => {
  const session = await getValidSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;
  const { docId } = await params;

  const doc = await prisma.doc.findUnique({ where: { docId } });
  if (!doc || doc.userId !== userId) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (commentsFromDocsApi(doc.mimeType)) {
    return NextResponse.json({ error: DOCS_API_COMMENTS_READ_ONLY }, { status: 400 });
  }

  const body = await req.json();
  const { commentId, content, resolve, suggestionAction } = body as {
    commentId: string;
    content?: string;
    resolve?: boolean;
    /** Suggestions only: accept or reject it (after posting `content`, if any). */
    suggestionAction?: SuggestionAction;
  };

  if (!commentId) {
    return NextResponse.json({ error: "commentId required" }, { status: 400 });
  }

  // Look up by googleCommentId (comments) or googleSuggestionId (suggestions)
  const commentRecord = await prisma.comment.findFirst({
    where: {
      docId,
      OR: [
        { googleCommentId: commentId },
        { googleSuggestionId: commentId },
      ],
    },
  });
  if (!commentRecord) {
    return NextResponse.json({ error: "Comment not found" }, { status: 404 });
  }

  if (commentRecord.type === CommentType.SUGGESTION) {
    return replyToSuggestionRoute(doc, commentRecord, session.user.email ?? undefined, userId, content, suggestionAction, resolve);
  }
  if (suggestionAction) {
    return NextResponse.json({ error: "Only suggestions can be accepted or rejected" }, { status: 400 });
  }

  // Set once the reply/resolve itself lands. Everything after that point —
  // restoring viewedByMeTime, re-reading the thread — must never be reported as
  // "failed", or the user will post the same reply twice.
  let writeLanded = false;

  try {
    const driveAuth = await getDriveClient(userId);

    const trimmed = content?.trim() || "";

    // Single API call handles reply, resolve, or both
    if (trimmed || resolve) {
      await withViewedTimePinned(driveAuth, doc.googleDocId, `reply/resolve comment=${commentId}`, async () => {
        const result = await replyToComment(driveAuth, doc.googleDocId, commentId, trimmed, resolve);
        writeLanded = true;
        return result;
      });
    }

    // Refresh thread data from Drive using shared single-comment sync
    const userEmail = session.user.email ?? undefined;
    const syncResult = await syncSingleComment(doc, commentId, driveAuth, { userEmail, expectRecentComment: true });
    if (syncResult.permissionDenied) {
      throw new PostWriteError(new Error("comment access denied (403)"));
    }
    if (!syncResult.comment) {
      return NextResponse.json({ error: "Comment not found in Drive" }, { status: 404 });
    }

    return NextResponse.json({
      comment: syncResult.comment,
      threads: syncResult.thread ? { [syncResult.thread.id]: syncResult.thread } : {},
    });
  } catch (err) {
    // The reply may already be in the document, so a failure after it lands is
    // reported as "posted, but couldn't re-read" rather than inviting a repost.
    return writeErrorResponse(err, {
      offline: "Offline mode is on, so replies can't be posted.",
      landed: "Your reply was posted, but Docreview couldn't re-read the thread. Refresh to see it.",
      forbidden: "You don't have permission to comment on this document.",
      notFound: "This comment no longer exists in the document.",
      failed: "Failed to reply/resolve comment",
    }, { label: `reply/resolve of comment ${commentId}`, docId, writeLanded });
  }
  });
}

/**
 * Reply to a suggestion and/or accept or reject it, through the Docs API's
 * batchUpdate, then re-sync it. Same write-landed contract as the comment path:
 * once the write succeeds, a failure re-reading it is reported as "saved, but
 * couldn't re-read", never as a failure to save.
 */
async function replyToSuggestionRoute(
  doc: Doc,
  record: Comment,
  userEmail: string | undefined,
  userId: string,
  content: string | undefined,
  action: SuggestionAction | undefined,
  resolve: boolean | undefined,
): Promise<NextResponse> {
  const suggestionId = record.googleSuggestionId;
  const label = suggestionId ?? record.googleCommentId ?? record.commentId;
  if (resolve) {
    return NextResponse.json({ error: "Suggestions are accepted or rejected, not resolved" }, { status: 400 });
  }
  if (action !== undefined && action !== "accept" && action !== "reject") {
    return NextResponse.json({ error: "suggestionAction must be accept or reject" }, { status: 400 });
  }
  if (!suggestionId) {
    // Only Gmail or the extension has seen this one; the Docs API writes need
    // the suggest.xxx ID, which the next refresh links in.
    return NextResponse.json(
      { error: "This suggestion isn't linked to the document yet. Refresh and try again." },
      { status: 409 }
    );
  }
  const trimmed = content?.trim() || "";
  if (!trimmed && !action) {
    return NextResponse.json({ error: "content or suggestionAction required" }, { status: 400 });
  }
  if (postContentTooLong(trimmed)) {
    return NextResponse.json({ error: "Reply is too long for Google Docs (2048 bytes max)" }, { status: 400 });
  }

  let writeLanded = false;
  try {
    const driveAuth = await getDriveClient(userId);
    await withViewedTimePinned(driveAuth, doc.googleDocId, `${action ?? "reply"} suggestion=${suggestionId}`, async () => {
      await writeSuggestion(driveAuth, doc.googleDocId, suggestionId, { reply: trimmed || undefined, action });
      writeLanded = true;
    });

    const result = await syncSingleSuggestion(doc, suggestionId, driveAuth, userEmail);
    if (result.unavailable) throw new PostWriteError(new Error(`suggestion threads unavailable (${result.unavailable})`));
    await unarchiveDocIfNeeded(doc.docId, doc.status, result.shouldUnarchive);
    return NextResponse.json({
      comment: result.comment ?? record,
      threads: result.thread ? { [result.thread.id]: result.thread } : {},
      ...(result.suggestionContent ? { suggestionContent: { [suggestionId]: result.suggestionContent } } : {}),
    });
  } catch (err) {
    return writeErrorResponse(err, {
      offline: "Offline mode is on, so suggestions can't be changed.",
      landed: "Your change was saved, but Docreview couldn't re-read the suggestion. Refresh to see it.",
      forbidden: action === "accept"
        ? "You need edit access to accept suggestions on this document."
        : action === "reject"
          ? "Only editors or the suggestion's author can reject it."
          : "You don't have permission to comment on this document.",
      notFound: "This suggestion no longer exists in the document.",
      // e.g. accepting a suggestion that was already accepted or rejected.
      badRequest: {
        status: 409,
        message: "Google Docs refused the change. The suggestion may already be closed. Refresh to see its current state.",
      },
      failed: "Failed to update suggestion",
    }, { label: `${action ?? "reply"} on suggestion ${label}`, docId: doc.docId, writeLanded });
  }
}
