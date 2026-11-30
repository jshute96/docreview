import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { suppressingErrors } from "@/test-utils";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));
vi.mock("@/lib/prisma", () => {
  const comment = { findFirst: vi.fn(), update: vi.fn() };
  const doc = { findUnique: vi.fn() };
  return {
    prisma: {
      doc,
      comment,
      $executeRaw: vi.fn(),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({ doc, comment, $executeRaw: vi.fn() })),
    },
  };
});
vi.mock("@/lib/sync-comments", () => ({
  bumpLastCommentActivity: vi.fn(),
  syncSingleComment: vi.fn(),
  syncSingleSuggestion: vi.fn(),
  unarchiveDocIfNeeded: vi.fn(),
}));
vi.mock("@/lib/google-drive", async () => {
  const actual = await vi.importActual<typeof import("@/lib/google-drive")>("@/lib/google-drive");
  const commentsGet = vi.fn();
  const filesGet = vi.fn().mockResolvedValue({ data: { viewedByMeTime: null } });
  return {
    getDriveClient: vi.fn(),
    createDriveService: vi.fn(() => ({ comments: { get: commentsGet }, files: { get: filesGet } })),
    fetchThreadDetail: vi.fn(),
    fetchDocData: vi.fn(),
    fetchCommentData: vi.fn(),
    invalidGrantResponse: vi.fn(() => null),
    // Pure helpers — use real implementations so error-code checks work
    isDriveErrorCode: actual.isDriveErrorCode,
    getDriveErrorCode: actual.getDriveErrorCode,
    commentsAreHidden: actual.commentsAreHidden,
    COMMENT_VISIBILITY_FIELDS: actual.COMMENT_VISIBILITY_FIELDS,
    _commentsGet: commentsGet,
    _filesGet: filesGet,
  };
});

import { GET, POST } from "./route";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import {
  getDriveClient,
  fetchThreadDetail,
  fetchDocData,
  fetchCommentData,
} from "@/lib/google-drive";
import { syncSingleComment, syncSingleSuggestion, unarchiveDocIfNeeded } from "@/lib/sync-comments";
import * as googleDriveMod from "@/lib/google-drive";

const mockAuth = vi.mocked(auth) as unknown as ReturnType<typeof vi.fn>;
const mockDoc = prisma.doc as unknown as { findUnique: ReturnType<typeof vi.fn> };
const mockComment = prisma.comment as unknown as {
  findFirst: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};
const mockGetDriveClient = vi.mocked(getDriveClient);
const mockFetchThreadDetail = vi.mocked(fetchThreadDetail);
const mockFetchDocData = vi.mocked(fetchDocData);
const mockFetchCommentData = vi.mocked(fetchCommentData);
const mockSyncSingleComment = vi.mocked(syncSingleComment);
const mockSyncSingleSuggestion = vi.mocked(syncSingleSuggestion);
const mockUnarchiveDocIfNeeded = vi.mocked(unarchiveDocIfNeeded);
// Access the mock comments.get via the helper we attached to the mock module
const mockCommentsGet = (googleDriveMod as unknown as { _commentsGet: ReturnType<typeof vi.fn> })
  ._commentsGet;
const mockFilesGet = (googleDriveMod as unknown as { _filesGet: ReturnType<typeof vi.fn> })
  ._filesGet;

function makeParams(docId: string) {
  return { params: Promise.resolve({ docId }) };
}

const docRecord = {
  docId: "d1",
  userId: "u1",
  googleDocId: "gdoc1",
  mimeType: "application/vnd.google-apps.document",
};

beforeEach(() => {
  vi.resetAllMocks();
});

// --------------- GET ---------------

describe("GET /api/docs/[docId]/threads", () => {
  it("returns 401 when not authenticated", async () => {
    mockAuth.mockResolvedValue(null);
    const req = new NextRequest("http://localhost/api/docs/d1/threads");
    const res = await GET(req, makeParams("d1"));
    expect(res.status).toBe(401);
  });

  it("returns 404 when doc not found", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(null);
    const req = new NextRequest("http://localhost/api/docs/d1/threads");
    const res = await GET(req, makeParams("d1"));
    expect(res.status).toBe(404);
  });

  it("returns 404 when doc belongs to another user", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue({ ...docRecord, userId: "other" });
    const req = new NextRequest("http://localhost/api/docs/d1/threads");
    const res = await GET(req, makeParams("d1"));
    expect(res.status).toBe(404);
  });

  it("returns modifiedTime for checkOnly request", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockCommentsGet.mockResolvedValue({ data: { modifiedTime: "2024-06-15T00:00:00Z" } });

    const req = new NextRequest(
      "http://localhost/api/docs/d1/threads?commentId=c1&checkOnly=true"
    );
    const res = await GET(req, makeParams("d1"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.modifiedTime).toBe("2024-06-15T00:00:00Z");
  });

  it("returns single thread when commentId provided", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    const thread = { id: "c1", author: "Alice", fromMe: false, content: "Hi", createdTime: "", resolved: false, replies: [] };
    mockFetchThreadDetail.mockResolvedValue({
      comment: { id: "c1", resolved: false, isThreadAuthor: true, isReplyAuthor: false, iResolvedIt: false, isRead: false, assignedToMe: false, mentionedMe: false, mentionedMeUnreplied: false, driveCreatedAt: null, driveModifiedAt: null, replyCount: 0, replySlotCount: 0, replyDeleted: [], replyAuthorMeFlags: [], replyMentionedMeFlags: [], replyAssignedToMeFlags: [] },
      thread,
    });

    const req = new NextRequest("http://localhost/api/docs/d1/threads?commentId=c1");
    const res = await GET(req, makeParams("d1"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.threads["c1"]).toBeDefined();
    expect(data.threads["c1"].author).toBe("Alice");
  });

  it("returns empty threads when fetchThreadDetail returns null", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockFetchThreadDetail.mockResolvedValue(null);

    const req = new NextRequest("http://localhost/api/docs/d1/threads?commentId=c1");
    const res = await GET(req, makeParams("d1"));
    const data = await res.json();
    expect(Object.keys(data.threads)).toHaveLength(0);
  });

  it("returns all threads as record with viewedByMeTime when no commentId", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockFetchCommentData.mockResolvedValue({ threads: [
      { id: "c1", author: "A", fromMe: false, content: "x", createdTime: "", resolved: false, replies: [] },
      { id: "c2", author: "B", fromMe: false, content: "y", createdTime: "", resolved: true, replies: [] },
    ] });
    mockFilesGet.mockResolvedValue({ data: { viewedByMeTime: "2026-03-01T12:00:00Z" } });

    const req = new NextRequest("http://localhost/api/docs/d1/threads");
    const res = await GET(req, makeParams("d1"));
    const data = await res.json();
    expect(Object.keys(data.threads)).toHaveLength(2);
    expect(data.threads["c1"]).toBeDefined();
    expect(data.threads["c2"]).toBeDefined();
    expect(data.viewedByMeTime).toBe("2026-03-01T12:00:00Z");
    expect(data.forbidden).toBeUndefined();
  });

  it("returns forbidden when the file is readable but its comments are not", async () => {
    // comments.list is refused while files.get succeeds: fetchCommentData
    // swallows that 403 and reports it, so the UI can say "not visible"
    // rather than "no comments".
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockFetchCommentData.mockResolvedValue({ threads: [], permissionDenied: true });
    mockFilesGet.mockResolvedValue({ data: { viewedByMeTime: null } });

    const req = new NextRequest("http://localhost/api/docs/d1/threads");
    const res = await GET(req, makeParams("d1"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.threads).toEqual({});
    expect(data.forbidden).toBe(true);
  });

  it("returns forbidden when comments are hidden rather than refused", async () => {
    // View-only access returns an empty list rather than a 403.
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockFetchCommentData.mockResolvedValue({ threads: [] });
    mockFilesGet.mockResolvedValue({ data: { viewedByMeTime: null, capabilities: { canComment: false } } });

    const req = new NextRequest("http://localhost/api/docs/d1/threads");
    const res = await GET(req, makeParams("d1"));
    const data = await res.json();
    expect(data.forbidden).toBe(true);
  });

  it("does not report forbidden when a no-comment doc's threads are visible", async () => {
    // Threads came back, so comments are readable whatever the capability says.
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockFetchCommentData.mockResolvedValue({ threads: [
      { id: "c1", author: "A", fromMe: false, content: "x", createdTime: "", resolved: false, replies: [] },
    ] });
    mockFilesGet.mockResolvedValue({ data: { viewedByMeTime: null, capabilities: { canComment: false } } });

    const req = new NextRequest("http://localhost/api/docs/d1/threads");
    const res = await GET(req, makeParams("d1"));
    const data = await res.json();
    expect(data.forbidden).toBeUndefined();
  });

  it("returns Drive's canEdit capability so the client can gate Accept/Reject", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockFetchCommentData.mockResolvedValue({ threads: [] });
    mockFilesGet.mockResolvedValue({ data: { viewedByMeTime: null, capabilities: { canComment: true, canEdit: false } } });

    const res = await GET(new NextRequest("http://localhost/api/docs/d1/threads"), makeParams("d1"));
    expect((await res.json()).canEdit).toBe(false);
  });

  it("omits canEdit when Drive doesn't report it", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockFetchCommentData.mockResolvedValue({ threads: [] });
    mockFilesGet.mockResolvedValue({ data: { viewedByMeTime: null } });

    const res = await GET(new NextRequest("http://localhost/api/docs/d1/threads"), makeParams("d1"));
    expect((await res.json()).canEdit).toBeUndefined();
  });

  it("asks Drive for the capabilities the hidden-comments check and Accept/Reject depend on", async () => {
    // Dropping the field would silently disable the check, not fail loudly.
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockFetchCommentData.mockResolvedValue({ threads: [] });
    mockFilesGet.mockResolvedValue({ data: { viewedByMeTime: null } });

    const req = new NextRequest("http://localhost/api/docs/d1/threads");
    await GET(req, makeParams("d1"));
    expect(mockFilesGet.mock.calls[0][0].fields).toContain("capabilities(canComment,canEdit)");
  });

  it("returns forbidden when the file is not found in Drive (404)", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockFetchCommentData.mockResolvedValue({ threads: [] });
    mockFilesGet.mockRejectedValue(Object.assign(new Error("File not found: gdoc1"), { code: 404 }));

    const req = new NextRequest("http://localhost/api/docs/d1/threads");
    const res = await GET(req, makeParams("d1"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.threads).toEqual({});
    expect(data.forbidden).toBe(true);
  });

  it("returns forbidden when Drive denies access (403)", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockFetchCommentData.mockResolvedValue({ threads: [] });
    mockFilesGet.mockRejectedValue(Object.assign(new Error("Forbidden"), { code: 403 }));

    const req = new NextRequest("http://localhost/api/docs/d1/threads");
    const res = await GET(req, makeParams("d1"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.threads).toEqual({});
    expect(data.forbidden).toBe(true);
  });

  it("returns 502 when Drive API fails", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockGetDriveClient.mockRejectedValue(new Error("Drive error"));

    await suppressingErrors(async () => {
      const req = new NextRequest("http://localhost/api/docs/d1/threads");
      const res = await GET(req, makeParams("d1"));
      expect(res.status).toBe(502);
    });
  });
});

// --------------- POST ---------------

describe("POST /api/docs/[docId]/threads", () => {
  it("returns 401 when not authenticated", async () => {
    mockAuth.mockResolvedValue(null);
    const req = new NextRequest("http://localhost/api/docs/d1/threads", { method: "POST" });
    const res = await POST(req, makeParams("d1"));
    expect(res.status).toBe(401);
  });

  it("returns 404 when doc not found", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(null);
    const req = new NextRequest("http://localhost/api/docs/d1/threads", { method: "POST" });
    const res = await POST(req, makeParams("d1"));
    expect(res.status).toBe(404);
  });

  it("returns 400 when commentId missing", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    const req = new NextRequest("http://localhost/api/docs/d1/threads", { method: "POST" });
    const res = await POST(req, makeParams("d1"));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toMatch(/commentId/i);
  });

  it("returns 404 when comment record not found", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockComment.findFirst.mockResolvedValue(null);
    const req = new NextRequest(
      "http://localhost/api/docs/d1/threads?commentId=c1",
      { method: "POST" }
    );
    const res = await POST(req, makeParams("d1"));
    expect(res.status).toBe(404);
  });

  it("refreshes a comment and updates DB", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1", email: "u1@test.com" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    const commentRecord = {
      commentId: "cr1", docId: "d1", googleCommentId: "c1",
      type: "COMMENT", status: "INBOX", resolved: false,
    };
    mockComment.findFirst.mockResolvedValue(commentRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);

    const thread = { id: "c1", author: "Alice", fromMe: false, content: "Hi", createdTime: "", resolved: false, replies: [] };
    mockSyncSingleComment.mockResolvedValue({
      comment: { ...commentRecord, isThreadAuthor: true, replyCount: 2 } as any,
      thread,
      created: false, updated: true, deleted: false, shouldUnarchive: false,
    });

    const req = new NextRequest(
      "http://localhost/api/docs/d1/threads?commentId=c1",
      { method: "POST" }
    );
    const res = await POST(req, makeParams("d1"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.comment.isThreadAuthor).toBe(true);
    expect(Object.keys(data.threads)).toHaveLength(1);
  });

  // This route commits the same row changes a full refresh would, so it owns the
  // unarchive signal too. Every trigger is a transition, and the write consumes
  // it — dropping it here would strand the doc in ARCHIVED for good.
  it("acts on the unarchive signal from the single-comment sync", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1", email: "u1@test.com" } });
    mockDoc.findUnique.mockResolvedValue({ ...docRecord, status: "ARCHIVED" });
    const commentRecord = {
      commentId: "cr1", docId: "d1", googleCommentId: "c1",
      type: "COMMENT", status: "INBOX", resolved: false,
    };
    mockComment.findFirst.mockResolvedValue(commentRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);

    const thread = { id: "c1", author: "Alice", fromMe: false, content: "Hi", createdTime: "", resolved: true, replies: [] };
    mockSyncSingleComment.mockResolvedValue({
      comment: { ...commentRecord, resolved: true } as any,
      thread,
      created: false, updated: true, deleted: false, shouldUnarchive: true,
    });

    const req = new NextRequest(
      "http://localhost/api/docs/d1/threads?commentId=c1",
      { method: "POST" }
    );
    const res = await POST(req, makeParams("d1"));

    expect(res.status).toBe(200);
    expect(mockUnarchiveDocIfNeeded).toHaveBeenCalledWith("d1", "ARCHIVED", true);
  });

  it("auto-archives resolved comment when I resolved it", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1", email: "u1@test.com" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    const commentRecord = {
      commentId: "cr1", docId: "d1", googleCommentId: "c1",
      type: "COMMENT", status: "INBOX", resolved: false,
    };
    mockComment.findFirst.mockResolvedValue(commentRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);

    mockSyncSingleComment.mockResolvedValue({
      comment: { ...commentRecord, resolved: true, status: "ARCHIVED" } as any,
      thread: { id: "c1", author: "Me", fromMe: true, content: "Done", createdTime: "", resolved: true, replies: [] },
      created: false, updated: true, deleted: false, shouldUnarchive: false,
    });

    const req = new NextRequest(
      "http://localhost/api/docs/d1/threads?commentId=c1",
      { method: "POST" }
    );
    const res = await POST(req, makeParams("d1"));
    const data = await res.json();
    expect(data.comment.status).toBe("ARCHIVED");
  });

  it("preserves MUTED status even when resolved by me", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1", email: "u1@test.com" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    const commentRecord = {
      commentId: "cr1", docId: "d1", googleCommentId: "c1",
      type: "COMMENT", status: "MUTED", resolved: false,
    };
    mockComment.findFirst.mockResolvedValue(commentRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);

    mockSyncSingleComment.mockResolvedValue({
      comment: { ...commentRecord, resolved: true, status: "MUTED" } as any,
      thread: { id: "c1", author: "X", fromMe: false, content: "y", createdTime: "", resolved: true, replies: [] },
      created: false, updated: true, deleted: false, shouldUnarchive: false,
    });

    const req = new NextRequest(
      "http://localhost/api/docs/d1/threads?commentId=c1",
      { method: "POST" }
    );
    const res = await POST(req, makeParams("d1"));
    const data = await res.json();
    expect(data.comment.status).toBe("MUTED");
  });

  it("re-syncs a suggestion through the Docs API and returns its thread", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1", email: "me@example.com" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    const commentRecord = {
      commentId: "cr1", docId: "d1", googleSuggestionId: "suggest.abc",
      type: "SUGGESTION", status: "INBOX", resolved: false,
    };
    mockComment.findFirst.mockResolvedValue(commentRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    const thread = { id: "suggest.abc", author: "A", fromMe: false, content: "Add: “x”", createdTime: "", resolved: true, replies: [] };
    mockSyncSingleSuggestion.mockResolvedValue({
      comment: { ...commentRecord, resolved: true, status: "ARCHIVED" } as never,
      thread,
      suggestionContent: { insertedText: "x", deletedText: "" },
      shouldUnarchive: true,
    });

    const req = new NextRequest(
      "http://localhost/api/docs/d1/threads?commentId=suggest.abc",
      { method: "POST" }
    );
    const res = await POST(req, makeParams("d1"));
    const data = await res.json();
    expect(mockSyncSingleSuggestion).toHaveBeenCalledWith(docRecord, "suggest.abc", expect.anything(), "me@example.com");
    expect(data.comment.resolved).toBe(true);
    expect(data.threads["suggest.abc"]).toEqual(thread);
    expect(data.suggestionContent["suggest.abc"].insertedText).toBe("x");
    expect(mockUnarchiveDocIfNeeded).toHaveBeenCalledWith("d1", undefined, true);
  });

  it("answers 403 (not an empty 200) when suggestion threads are unavailable", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockComment.findFirst.mockResolvedValue({
      commentId: "cr1", docId: "d1", googleSuggestionId: "suggest.abc",
      type: "SUGGESTION", status: "INBOX", resolved: false,
    });
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockSyncSingleSuggestion.mockResolvedValue({ comment: null, shouldUnarchive: false, unavailable: "noThreads" });

    const req = new NextRequest(
      "http://localhost/api/docs/d1/threads?commentId=suggest.abc",
      { method: "POST" }
    );
    const res = await POST(req, makeParams("d1"));
    expect(res.status).toBe(403);
  });

  it("skips suggestion check for non-Docs MIME type", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue({
      ...docRecord,
      mimeType: "application/vnd.google-apps.spreadsheet",
    });
    const commentRecord = {
      commentId: "cr1", docId: "d1", googleSuggestionId: "suggest.abc",
      type: "SUGGESTION", status: "INBOX", resolved: false,
    };
    mockComment.findFirst.mockResolvedValue(commentRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);

    const req = new NextRequest(
      "http://localhost/api/docs/d1/threads?commentId=suggest.abc",
      { method: "POST" }
    );
    const res = await POST(req, makeParams("d1"));
    const data = await res.json();
    expect(data.comment).toBeTruthy();
    expect(Object.keys(data.threads)).toHaveLength(0);
    expect(mockFetchDocData).not.toHaveBeenCalled();
  });

  it("returns 404 when comment deleted from Drive", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1", email: "u1@test.com" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    const commentRecord = {
      commentId: "cr1", docId: "d1", googleCommentId: "c1",
      type: "COMMENT", status: "INBOX", resolved: false,
    };
    mockComment.findFirst.mockResolvedValue(commentRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockSyncSingleComment.mockResolvedValue({
      comment: null, deleted: true, created: false, updated: false, shouldUnarchive: false,
    });

    const req = new NextRequest(
      "http://localhost/api/docs/d1/threads?commentId=c1",
      { method: "POST" }
    );
    const res = await POST(req, makeParams("d1"));
    expect(res.status).toBe(404);
  });

  it("returns 403 when comment access was revoked, rather than an empty 200", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    mockComment.findFirst.mockResolvedValue({ commentId: "x", type: "COMMENT", status: "INBOX", resolved: false });
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockSyncSingleComment.mockResolvedValue({
      comment: null, created: false, updated: false, deleted: false,
      shouldUnarchive: false, permissionDenied: true,
    } as unknown as Awaited<ReturnType<typeof syncSingleComment>>);

    const req = new NextRequest("http://localhost/api/docs/d1/threads?commentId=c1", { method: "POST" });
    const res = await POST(req, makeParams("d1"));
    // A 200 with empty threads would wipe the thread the client is showing.
    expect(res.status).toBe(403);
  });

  it("returns 502 when Drive API fails for comment", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1", email: "u1@test.com" } });
    mockDoc.findUnique.mockResolvedValue(docRecord);
    const commentRecord = {
      commentId: "cr1", docId: "d1", googleCommentId: "c1",
      type: "COMMENT", status: "INBOX", resolved: false,
    };
    mockComment.findFirst.mockResolvedValue(commentRecord);
    mockGetDriveClient.mockResolvedValue({} as Awaited<ReturnType<typeof getDriveClient>>);
    mockSyncSingleComment.mockRejectedValue(new Error("Drive error"));

    await suppressingErrors(async () => {
      const req = new NextRequest(
        "http://localhost/api/docs/d1/threads?commentId=c1",
        { method: "POST" }
      );
      const res = await POST(req, makeParams("d1"));
      expect(res.status).toBe(502);
    });
  });
});
