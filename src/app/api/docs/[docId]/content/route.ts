import { NextRequest, NextResponse } from "next/server";
import { getValidSession } from "@/lib/auth-utils";
import { prisma } from "@/lib/prisma";
import { getDriveClient, fetchDocData, fetchFileTextViaExport, invalidGrantResponse, type ThreadMap } from "@/lib/google-drive";
import { runWithRequestId } from "@/lib/request-context";
import { GoogleMimeType } from "@/lib/mime-types";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ docId: string }> }
) {
  return runWithRequestId("GET", _req, async () => {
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

  let driveAuth;
  try {
    driveAuth = await getDriveClient(userId);
  } catch (err) {
    const reauth = invalidGrantResponse(err);
    if (reauth) return reauth;
    const message = err instanceof Error ? err.message : "Failed to connect to Google Drive";
    return NextResponse.json({ error: message }, { status: 502 });
  }

  try {
    // Markdown files have no suggestions, but documents.get reads their text
    // and comment anchors the same way.
    const isDoc = doc.mimeType === GoogleMimeType.Doc || doc.mimeType === GoogleMimeType.Markdown;
    const isSlides = doc.mimeType === GoogleMimeType.Slides;

    if (isDoc) {
      const { documentText, suggestionContent, suggestionThreads, commentAnchors } = await fetchDocData(
        driveAuth, doc.googleDocId, session.user.email ?? undefined,
      );
      // Suggestion threads ride along: they come from the same documents.get
      // call, keyed by suggest.xxx (see docs-suggestion-threads.ts).
      const threads: ThreadMap = {};
      for (const t of suggestionThreads ?? []) threads[t.thread.id] = t.thread;
      return NextResponse.json({
        suggestions: suggestionContent,
        ...(suggestionThreads ? { suggestionThreads: threads } : {}),
        ...(documentText != null ? { documentText } : {}),
        ...(commentAnchors ? { commentAnchors } : {}),
      });
    }

    if (isSlides) {
      const documentText = await fetchFileTextViaExport(driveAuth, doc.googleDocId);
      return NextResponse.json({ suggestions: {}, ...(documentText != null ? { documentText } : {}) });
    }

    return NextResponse.json({ suggestions: {} });
  } catch (err) {
    const reauth = invalidGrantResponse(err);
    if (reauth) return reauth;
    const message = err instanceof Error ? err.message : "Failed to fetch document content";
    return NextResponse.json({ error: message }, { status: 502 });
  }
  });
}
