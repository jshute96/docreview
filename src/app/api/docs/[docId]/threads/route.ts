import { NextRequest, NextResponse } from "next/server";
import { getValidSession } from "@/lib/auth-utils";
import { prisma } from "@/lib/prisma";
import { getDriveClient, createDriveService, fetchThreadDetail, fetchDocData, fetchCommentData, invalidGrantResponse, isDriveErrorCode, getDriveErrorCode, commentsAreHidden, COMMENT_VISIBILITY_FIELDS } from "@/lib/google-drive";
import { OfflineModeError } from "@/lib/offline";
import type { ThreadMap } from "@/lib/google-drive";
import { syncSingleComment, syncSingleSuggestion, unarchiveDocIfNeeded } from "@/lib/sync-comments";
import { logError, logWarning } from "@/lib/log";
import { runWithRequestId } from "@/lib/request-context";
import { GoogleMimeType, commentsFromDocsApi } from "@/lib/mime-types";
import { CommentType } from "@prisma/client";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ docId: string }> }
) {
  return runWithRequestId("GET", req, async () => {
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

  const commentId = req.nextUrl.searchParams.get("commentId");
  const checkOnly = req.nextUrl.searchParams.get("checkOnly") === "true";

  try {
    const driveAuth = await getDriveClient(userId);

    if (commentId && checkOnly && commentsFromDocsApi(doc.mimeType)) {
      // The Docs API reads a comment only as part of the whole list. Errors
      // answer like the Drive check below.
      try {
        const data = await fetchThreadDetail(driveAuth, doc.googleDocId, commentId, undefined, { fromDocsApi: true });
        return NextResponse.json({ modifiedTime: data?.thread.modifiedTime ?? null });
      } catch (err) {
        if (isDriveErrorCode(err, 404)) return NextResponse.json({ modifiedTime: null });
        if (isDriveErrorCode(err, 403)) return NextResponse.json({ modifiedTime: null, forbidden: true });
        throw err;
      }
    }
    if (commentId && checkOnly) {
      const drive = createDriveService(driveAuth);
      try {
        const commentRes = await drive.comments.get({
          fileId: doc.googleDocId,
          commentId,
          fields: "modifiedTime",
        });
        return NextResponse.json({ modifiedTime: commentRes.data.modifiedTime });
      } catch (err) {
        if (isDriveErrorCode(err, 404)) {
          return NextResponse.json({ modifiedTime: null });
        }
        if (isDriveErrorCode(err, 403)) {
          return NextResponse.json({ modifiedTime: null, forbidden: true });
        }
        throw err;
      }
    }

    // A suggestion's thread comes from the Docs API, not Drive comments. Rows
    // are addressed by suggest.xxx or, for rows only a Gmail notification has
    // created, by disco ID — so look the row up rather than guessing from the ID.
    if (commentId && doc.mimeType === GoogleMimeType.Doc) {
      const suggestionRow = await prisma.comment.findFirst({
        where: {
          docId,
          type: CommentType.SUGGESTION,
          OR: [{ googleSuggestionId: commentId }, { googleCommentId: commentId }],
        },
        select: { commentId: true },
      });
      if (suggestionRow) {
        const docData = await fetchDocData(driveAuth, doc.googleDocId, session.user.email ?? undefined);
        if (docData.suggestionsUnavailable === "error") {
          // Transient — a 502 lets the row say "couldn't load" and retry, rather
          // than claiming the user can't see comments.
          return NextResponse.json({ error: "Failed to fetch suggestion thread from Google Docs" }, { status: 502 });
        }
        if (docData.suggestionsUnavailable) {
          // Denied: the user can't see this doc's suggestions.
          return NextResponse.json({ threads: {}, forbidden: true });
        }
        const match = docData.suggestionThreads.find((t) => t.sync.suggestionId === commentId || t.sync.id === commentId);
        if (!match) return NextResponse.json({ threads: {} });
        return NextResponse.json({
          threads: { [match.thread.id]: match.thread },
          suggestionContent: { [match.sync.suggestionId]: docData.suggestionContent[match.sync.suggestionId] },
        });
      }
    }

    if (commentId) {
      let data;
      try {
        data = await fetchThreadDetail(driveAuth, doc.googleDocId, commentId, session.user.email ?? undefined, { fromDocsApi: commentsFromDocsApi(doc.mimeType) });
      } catch (err) {
        if (isDriveErrorCode(err, 404)) {
          // Comment was deleted — return empty threads so the UI updates cleanly
          return NextResponse.json({ threads: {} });
        }
        if (isDriveErrorCode(err, 403)) {
          return NextResponse.json({ threads: {}, forbidden: true });
        }
        throw err;
      }
      const threads: ThreadMap = {};
      if (data?.thread) threads[data.thread.id] = data.thread;
      return NextResponse.json({ threads });
    }

    // Full thread list: fetch all threads + viewedByMeTime in parallel
    const drive = createDriveService(driveAuth);
    const [threadResult, fileRes] = await Promise.all([
      fetchCommentData(driveAuth, doc.googleDocId, { threads: true, fromDocsApi: commentsFromDocsApi(doc.mimeType) }),
      drive.files.get({
        fileId: doc.googleDocId,
        fields: `viewedByMeTime, ${COMMENT_VISIBILITY_FIELDS}`,
        supportsAllDrives: true,
      }),
    ]);

    const threads: ThreadMap = {};
    for (const t of threadResult.threads ?? []) {
      threads[t.id] = t;
    }

    // comments.list can be refused — or quietly emptied — while files.get
    // succeeds: the doc is readable, its comments aren't. Without this the UI
    // would show the ordinary "no comments" empty state.
    const forbidden = commentsAreHidden({
      permissionDenied: threadResult.permissionDenied,
      canComment: fileRes.data.capabilities?.canComment,
      threadCount: Object.keys(threads).length,
    });

    return NextResponse.json({
      threads,
      viewedByMeTime: fileRes.data.viewedByMeTime ?? null,
      ...(forbidden ? { forbidden: true } : {}),
      // Lets the client disable Accept/Reject on suggestions ahead of a 403.
      ...(typeof fileRes.data.capabilities?.canEdit === "boolean" ? { canEdit: fileRes.data.capabilities.canEdit } : {}),
    });
  } catch (err) {
    if (err instanceof OfflineModeError) {
      logWarning(`[API] Offline mode — skipping Drive thread fetch for doc ${docId}`);
      return NextResponse.json({ threads: {} });
    }
    const reauth = invalidGrantResponse(err);
    if (reauth) return reauth;
    // 403 Forbidden — user doesn't have comment access to this doc.
    // 404 is ambiguous: the file was deleted, or Drive is hiding it because
    // access was revoked. Either way the threads aren't reachable, so report it
    // the same way rather than logging an error and returning a 502.
    const code = getDriveErrorCode(err);
    if (code === 403 || code === 404) {
      logWarning(`[API] Comments unavailable for doc ${docId} (code ${code})`);
      return NextResponse.json({ threads: {}, forbidden: true });
    }
    logError(`[API] Failed to fetch threads for doc ${docId}:`, err);
    return NextResponse.json(
      { error: "Failed to fetch comment threads from Drive" },
      { status: 502 }
    );
  }
  });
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

  const commentId = req.nextUrl.searchParams.get("commentId");
  if (!commentId) {
    return NextResponse.json({ error: "commentId required" }, { status: 400 });
  }

  // Determine whether this is a comment or suggestion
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

  try {
    const driveAuth = await getDriveClient(userId);

    // Suggestions live in the Docs API, not Drive comments
    if (commentRecord.type === CommentType.SUGGESTION) {
      if (doc.mimeType !== GoogleMimeType.Doc) {
        return NextResponse.json({ comment: commentRecord, threads: {} });
      }
      const result = await syncSingleSuggestion(doc, commentId, driveAuth, session.user.email ?? undefined);
      if (result.unavailable) {
        // Same contract as a comment 403 below: an error status, not an empty
        // 200 that would erase the thread the client is showing.
        return NextResponse.json(
          { error: "Suggestion threads aren't available on this document." },
          { status: result.unavailable === "error" ? 502 : 403 }
        );
      }
      await unarchiveDocIfNeeded(doc.docId, doc.status, result.shouldUnarchive);
      if (!result.comment) {
        // The sync deleted the row: the suggestion is gone from the doc.
        return NextResponse.json({ comment: null, threads: {} });
      }
      const key = result.thread?.id;
      return NextResponse.json({
        comment: result.comment,
        threads: result.thread && key ? { [key]: result.thread } : {},
        ...(result.suggestionContent && key ? { suggestionContent: { [key]: result.suggestionContent } } : {}),
      });
    }

    // Comments: use syncSingleComment for targeted fetch + DB update
    const userEmail = session.user.email ?? undefined;
    const result = await syncSingleComment(doc, commentId, driveAuth, { userEmail });
    if (result.permissionDenied) {
      // Comment access was revoked. This has to be an error status, not an empty
      // 200: the client replaces its thread state with whatever comes back, so a
      // 200 would silently erase the thread it is showing.
      return NextResponse.json(
        { error: "Comments are no longer visible on this document." },
        { status: 403 }
      );
    }
    if (!result.comment) {
      return NextResponse.json({ error: "Comment not found in Drive" }, { status: 404 });
    }
    // This sync commits the same row changes a full refresh would, so it also has
    // to act on the unarchive signal it just computed. Every trigger is a
    // transition (moved to INBOX, new replies, someone else resolved it), and the
    // write above consumes it — dropping the signal here would mean no later
    // refresh could ever re-derive it, leaving the doc archived for good.
    await unarchiveDocIfNeeded(doc.docId, doc.status, result.shouldUnarchive);

    return NextResponse.json({
      comment: result.comment,
      threads: result.thread ? { [result.thread.id]: result.thread } : {},
    });
  } catch (err) {
    if (err instanceof OfflineModeError) {
      logWarning(`[API] Offline mode — skipping Drive comment refresh for ${commentId}`);
      return NextResponse.json({ comment: commentRecord, threads: {} });
    }
    const reauth = invalidGrantResponse(err);
    if (reauth) return reauth;
    logError(`[API] Failed to refresh comment ${commentId} for doc ${docId}:`, err);
    return NextResponse.json(
      { error: "Failed to refresh comment from Drive" },
      { status: 502 }
    );
  }
  });
}
