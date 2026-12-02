import { NextRequest, NextResponse } from "next/server";
import { getValidSession } from "@/lib/auth-utils";
import { prisma } from "@/lib/prisma";
import { getDriveClient, createDriveService, invalidGrantResponse, isInvalidGrantError, fetchCommentData, commentDataFromRaw, fetchDocData, fetchFileTextViaExport, driveUrlFor, isDriveErrorCode, commentsAreHidden, COMMENT_VISIBILITY_FIELDS } from "@/lib/google-drive";
import type { ThreadMap, SuggestionContent, DriveDoc, DocDataResult, CommentAnchorInfo } from "@/lib/google-drive";
import { upsertDocsAndSyncComments } from "@/lib/refresh";
import { docWithCommentsInclude, stripServerOnly } from "@/lib/doc-queries";
import { logError, logWarning } from "@/lib/log";
import { GoogleMimeType, commentsFromDocsApi, normalizeMimeType } from "@/lib/mime-types";
import { runWithRequestId } from "@/lib/request-context";
import { AccessState, DocRole } from "@prisma/client";

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ docId: string }> }
) {
  return runWithRequestId("POST", _req, async () => {
  const session = await getValidSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;
  const userEmail = session.user.email ?? undefined;
  const { docId } = await params;

  const doc = await prisma.doc.findUnique({ where: { docId } });
  if (!doc || doc.userId !== userId) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  let driveAuth;
  try {
    driveAuth = await getDriveClient(userId);
  } catch (err) {
    const reauth = invalidGrantResponse(err);
    if (reauth) return reauth;
    logError("[Refresh] Drive auth error:", err);
    return NextResponse.json({ error: "Failed to connect to Google Drive" }, { status: 502 });
  }

  // Update file metadata first so lastModifiedInDrive is current before comment sync.
  // `trashed` is carried alongside the DriveDoc fields for the local trashed-state check;
  // upsertDocsAndSyncComments only reads the DriveDoc fields.
  let driveDoc: (DriveDoc & { trashed: boolean }) | undefined;
  let viewedByMeTime: string | null = null;
  // Undefined when the response carried no `capabilities` object.
  let canComment: boolean | null | undefined;
  let canEdit: boolean | null | undefined;
  try {
    const drive = createDriveService(driveAuth);
    const fileRes = await drive.files.get({
      fileId: doc.googleDocId,
      fields: `id, name, mimeType, webViewLink, modifiedTime, createdTime, owners(me, displayName), trashed, viewedByMeTime, ${COMMENT_VISIBILITY_FIELDS}`,
      supportsAllDrives: true,
    });
    const f = fileRes.data;
    viewedByMeTime = f.viewedByMeTime ?? null;
    canComment = f.capabilities?.canComment;
    canEdit = f.capabilities?.canEdit;
    const isOwner = f.owners?.some((o) => o.me === true) ?? false;
    driveDoc = {
      googleDocId: f.id!,
      title: f.name!,
      driveUrl: driveUrlFor(f.id!, f.webViewLink, f.mimeType),
      mimeType: normalizeMimeType(f.mimeType!),
      role: isOwner ? DocRole.AUTHOR : DocRole.REVIEWER,
      lastModifiedInDrive: f.modifiedTime ? new Date(f.modifiedTime) : null,
      createdTimeInDrive: f.createdTime ? new Date(f.createdTime) : null,
      trashed: f.trashed === true,
    };
  } catch (err: unknown) {
    const reauth = invalidGrantResponse(err);
    if (reauth) return reauth;
    if (isDriveErrorCode(err, 404)) {
      // 404 is ambiguous for DENIED docs (Google returns 404 for permission denied too)
      if (doc.accessState !== AccessState.DENIED) {
        logWarning(`[Refresh] doc ${doc.docId} (${doc.googleDocId}) not found (code 404)`);
        await prisma.doc.update({ where: { docId }, data: { accessState: AccessState.NOT_FOUND } });
      } else {
        logWarning(`[Refresh] doc ${doc.docId} (${doc.googleDocId}) still inaccessible (code 404, keeping DENIED)`);
      }
    } else if (isDriveErrorCode(err, 403)) {
      logWarning(`[Refresh] doc ${doc.docId} (${doc.googleDocId}) permission denied (code 403)`);
      await prisma.doc.update({ where: { docId }, data: { accessState: AccessState.DENIED } });
    } else {
      logError("[Refresh] Failed to refresh file metadata:", err);
    }
  }

  let threadMap: ThreadMap | undefined;
  // Whether Drive refused comment access on this pass. Reported to the client so
  // a refresh can both raise and clear the "comments not visible" state.
  let commentsForbidden: boolean | undefined;
  let uiContent: {
    suggestions: Record<string, SuggestionContent>;
    documentText: string | null;
    commentAnchors?: Record<string, CommentAnchorInfo>;
  } | null = null;

  if (driveDoc) {
    if (driveDoc.trashed) {
      await prisma.doc.update({ where: { docId }, data: { accessState: AccessState.TRASHED } });
    } else {
      // Fetch comments+threads and doc content in parallel — each API is called
      // once, then the results feed both the DB sync and the client response.
      const mimeType = driveDoc.mimeType ?? doc.mimeType;
      // A Markdown file's comments come from the Docs API, in the same
      // documents.get that reads its text (see fetchDocData's commentThreads).
      const docsApiComments = commentsFromDocsApi(mimeType);
      const [driveCommentResult, docDataResult] = await Promise.all([
        docsApiComments ? null : fetchCommentData(driveAuth, doc.googleDocId, { sync: true, threads: true, userEmail }).catch((err) => {
          // A 403 propagates here rather than being swallowed (that only happens
          // on the threads-only path), so record it for the response.
          if (isDriveErrorCode(err, 403)) {
            logWarning(`[Refresh] no comment access for doc ${docId} (code 403)`);
            commentsForbidden = true;
            return null;
          }
          // Never pass an invalid_grant error to the logger: the raw gaxios
          // error includes the refresh token.
          if (isInvalidGrantError(err)) {
            logWarning("[Refresh] fetchCommentData failed: invalid_grant, will fall back to individual fetches");
          } else {
            logWarning("[Refresh] fetchCommentData failed, will fall back to individual fetches:", err);
          }
          return null;
        }),
        // Markdown files have no suggestions, but the same read gives their
        // text and comment anchors.
        (mimeType === GoogleMimeType.Doc || mimeType === GoogleMimeType.Markdown
          ? fetchDocData(driveAuth, doc.googleDocId, userEmail, { commentThreads: docsApiComments }).catch((err) => {
              // An expired token was already logged by fetchDocData (the raw
              // gaxios error would include the refresh token).
              if (!isInvalidGrantError(err)) logWarning("[Refresh] fetchDocData failed:", err);
              return null;
            })
          : mimeType === GoogleMimeType.Slides
            ? fetchFileTextViaExport(driveAuth, doc.googleDocId).then(
                // The export reads text only. Slides have no suggestions and the
                // sync skips its suggestion phase for them anyway, but the flag
                // keeps the empty list from being read as authoritative if the
                // stored mimeType and Drive's ever disagree.
                (text): DocDataResult => ({
                  suggestionContent: {} as Record<string, SuggestionContent>,
                  documentText: text,
                  suggestionsUnavailable: "error",
                }),
              ).catch(() => null)
            : Promise.resolve(null)),
      ]);

      let commentResult = driveCommentResult;
      if (docsApiComments) {
        if (docDataResult?.commentThreads) {
          commentResult = commentDataFromRaw(docDataResult.commentThreads, { sync: true, threads: true, userEmail });
        } else if (docDataResult?.suggestionsUnavailable === "denied") {
          logWarning(`[Refresh] no comment access for doc ${docId} (Docs API refused)`);
          commentsForbidden = true;
        }
        // Otherwise the sync below reads the comments itself, and handles the failure.
      }

      // Pass pre-fetched data to the sync so it doesn't re-fetch from Drive.
      await upsertDocsAndSyncComments(userId, userEmail, [driveDoc], {
        existingDocIds: new Set([doc.googleDocId]),
        mode: "selected",
        docId,
        prefetched: {
          ...(commentResult?.comments ? { comments: commentResult.comments } : {}),
          // The flag must travel with the threads: a doc we couldn't read must
          // not look like a doc with no suggestions left open.
          ...(docDataResult
            ? {
                ...(docDataResult.suggestionThreads ? { suggestionThreads: docDataResult.suggestionThreads } : {}),
                ...(docDataResult.suggestionsUnavailable
                  ? { suggestionsUnavailable: docDataResult.suggestionsUnavailable }
                  : {}),
              }
            : {}),
        },
      });

      // `permissionDenied` is always undefined here (a sync lets the 403 reach
      // the catch above) — passed so the rule stays in one place.
      if (commentResult) {
        commentsForbidden = commentsAreHidden({
          permissionDenied: commentResult.permissionDenied,
          canComment,
          threadCount: commentResult.threads?.length,
        });
      }
      // Build thread map keyed by thread ID for the client response.
      if (commentResult?.threads) {
        threadMap = {};
        for (const t of commentResult.threads) threadMap[t.id] = t;
      }
      // Suggestion threads are keyed by suggest.xxx, so they never collide
      // with comment (disco) keys.
      if (docDataResult?.suggestionThreads) {
        threadMap ??= {};
        for (const t of docDataResult.suggestionThreads) threadMap[t.thread.id] = t.thread;
      }
      if (docDataResult) {
        uiContent = {
          suggestions: docDataResult.suggestionContent,
          documentText: docDataResult.documentText,
          commentAnchors: docDataResult.commentAnchors,
        };
      }
    }
  }

  const updated = await prisma.doc.findUnique({
    where: { docId },
    include: docWithCommentsInclude,
  });

  const docData = updated ? stripServerOnly(updated) : updated;
  return NextResponse.json({
    ...docData,
    // Extra fields so the client can skip separate /comments + /content fetches
    ...(threadMap !== undefined && { threads: threadMap }),
    ...(commentsForbidden !== undefined && { forbidden: commentsForbidden }),
    ...(typeof canEdit === "boolean" && { canEdit }),
    viewedByMeTime,
    ...(uiContent && {
      suggestionContent: uiContent.suggestions,
      ...(uiContent.documentText != null && { documentText: uiContent.documentText }),
      ...(uiContent.commentAnchors && { commentAnchors: uiContent.commentAnchors }),
    }),
  });
  });
}
