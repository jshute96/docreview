import { NextRequest, NextResponse } from "next/server";
import { getValidSession } from "@/lib/auth-utils";
import { prisma } from "@/lib/prisma";
import {
  getDriveClient,
  replyToComment,
  withViewedTimePinned,
  invalidGrantResponse,
  isDriveErrorCode,
} from "@/lib/google-drive";
import { OfflineModeError } from "@/lib/offline";
import { syncSingleComment, syncSingleSuggestion, unarchiveDocIfNeeded } from "@/lib/sync-comments";
import { postContentTooLong, writeSuggestion } from "@/lib/docs-suggestion-threads";
import type { SuggestionAction } from "@/lib/suggestion-status";
import { CommentType, type Comment, type Doc } from "@prisma/client";
import { logError, logWarning } from "@/lib/log";
import { runWithRequestId } from "@/lib/request-context";

/** Thrown when the reply landed but reading it back didn't, so the failure is
 *  never reported as though the reply hadn't been posted. */
class PostWriteError extends Error {
  constructor(readonly cause: unknown) {
    super("post-write sync failed");
  }
}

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
    if (err instanceof OfflineModeError) {
      return NextResponse.json(
        { error: "Offline mode — replies can't be posted." },
        { status: 503 }
      );
    }
    const reauth = invalidGrantResponse(err);
    if (reauth) return reauth;
    if (err instanceof PostWriteError || writeLanded) {
      // The reply is already in the document — saying "failed" would invite the
      // user to post it again. Same contract as the edit route.
      logError(`[API] reply/resolve of ${commentId} succeeded but re-reading it failed (doc ${docId}):`, err instanceof PostWriteError ? err.cause : err);
      return NextResponse.json(
        { error: "Your reply was posted, but Docreview couldn't re-read the thread. Refresh to see it." },
        { status: 502 }
      );
    }
    // Match the edit/delete route: Drive's own refusals get real statuses and
    // messages instead of a blanket 502 (see threads/edit/route.ts).
    if (isDriveErrorCode(err, 403)) {
      logWarning(`[API] Drive refused reply/resolve of comment ${commentId} on doc ${docId} (code 403)`);
      return NextResponse.json(
        { error: "You don't have permission to comment on this document." },
        { status: 403 }
      );
    }
    if (isDriveErrorCode(err, 404)) {
      logWarning(`[API] Comment ${commentId} no longer exists on doc ${docId} (code 404)`);
      return NextResponse.json(
        { error: "This comment no longer exists in the document." },
        { status: 404 }
      );
    }
    logError(`[API] Failed to reply/resolve comment ${commentId} for doc ${docId}:`, err);
    return NextResponse.json(
      { error: "Failed to reply/resolve comment" },
      { status: 502 }
    );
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
    if (err instanceof OfflineModeError) {
      return NextResponse.json({ error: "Offline mode — suggestions can't be changed." }, { status: 503 });
    }
    const reauth = invalidGrantResponse(err);
    if (reauth) return reauth;
    if (err instanceof PostWriteError || writeLanded) {
      logError(`[API] ${action ?? "reply"} on suggestion ${label} succeeded but re-reading it failed (doc ${doc.docId}):`, err instanceof PostWriteError ? err.cause : err);
      return NextResponse.json(
        { error: "Your change was saved, but Docreview couldn't re-read the suggestion. Refresh to see it." },
        { status: 502 }
      );
    }
    if (isDriveErrorCode(err, 403)) {
      logWarning(`[API] Docs refused ${action ?? "reply"} on suggestion ${label} (doc ${doc.docId}, code 403)`);
      const message = action === "accept"
        ? "You need edit access to accept suggestions on this document."
        : action === "reject"
          ? "Only editors or the suggestion's author can reject it."
          : "You don't have permission to comment on this document.";
      return NextResponse.json({ error: message }, { status: 403 });
    }
    if (isDriveErrorCode(err, 404)) {
      logWarning(`[API] Suggestion ${label} or its doc is gone (doc ${doc.docId}, code 404)`);
      return NextResponse.json({ error: "This suggestion no longer exists in the document." }, { status: 404 });
    }
    if (isDriveErrorCode(err, 400)) {
      // e.g. accepting a suggestion that was already accepted or rejected.
      logWarning(`[API] Docs rejected ${action ?? "reply"} on suggestion ${label} (doc ${doc.docId}, code 400)`);
      return NextResponse.json(
        { error: "Google Docs refused the change — the suggestion may already be closed. Refresh to see its current state." },
        { status: 409 }
      );
    }
    logError(`[API] Failed ${action ?? "reply"} on suggestion ${label} for doc ${doc.docId}:`, err);
    return NextResponse.json({ error: "Failed to update suggestion" }, { status: 502 });
  }
}
