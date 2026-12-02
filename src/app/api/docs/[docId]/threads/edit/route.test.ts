import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const txDeleteMany = vi.hoisted(() => vi.fn());

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    doc: { findUnique: vi.fn() },
    comment: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({ comment: { deleteMany: txDeleteMany } })
    ),
  },
}));
vi.mock("@/lib/google-drive", async () => {
  const actual = await vi.importActual<typeof import("@/lib/google-drive")>("@/lib/google-drive");
  return {
    ...actual,
    getDriveClient: vi.fn(),
    editComment: vi.fn(),
    editReply: vi.fn(),
    deleteComment: vi.fn(),
    deleteReply: vi.fn(),
    fetchThreadDetail: vi.fn(),
    // The viewedByMeTime pin is exercised by the reply route; here it just runs
    // the wrapped write so these tests don't need Drive file mocks.
    withViewedTimePinned: vi.fn(async (_a: unknown, _b: unknown, _c: unknown, fn: () => unknown) => fn()),
  };
});
vi.mock("@/lib/sync-comments", () => ({
  syncSingleComment: vi.fn(),
  syncSingleSuggestion: vi.fn(),
  bumpLastCommentActivity: vi.fn(),
  unarchiveDocIfNeeded: vi.fn(),
}));
vi.mock("@/lib/docs-suggestion-threads", async () => {
  const actual = await vi.importActual<typeof import("@/lib/docs-suggestion-threads")>("@/lib/docs-suggestion-threads");
  return { ...actual, editSuggestionReply: vi.fn(), deleteSuggestionReply: vi.fn(), findSuggestionReplyIndex: vi.fn() };
});

import { PATCH, DELETE } from "./route";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { editComment, editReply, deleteComment, deleteReply, fetchThreadDetail, withViewedTimePinned } from "@/lib/google-drive";
import { syncSingleComment, syncSingleSuggestion } from "@/lib/sync-comments";
import { editSuggestionReply, deleteSuggestionReply, findSuggestionReplyIndex } from "@/lib/docs-suggestion-threads";

const mockAuth = vi.mocked(auth) as unknown as ReturnType<typeof vi.fn>;
const mockDoc = prisma.doc as unknown as { findUnique: ReturnType<typeof vi.fn> };
const mockComment = prisma.comment as unknown as {
  findFirst: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};

const DOC = { docId: "d1", userId: "u1", googleDocId: "gdoc1" };
const COMMENT_RECORD = { commentId: "c1", docId: "d1", googleCommentId: "disco1", type: "COMMENT" };

function makeParams(docId: string) {
  return { params: Promise.resolve({ docId }) };
}

function makeReq(method: string, body: unknown) {
  return new NextRequest("http://localhost/api/docs/d1/threads/edit", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Drive rejects writes to other people's comments with a 403. */
function driveError(code: number) {
  return Object.assign(new Error(`Drive ${code}`), { code });
}

beforeEach(() => {
  vi.resetAllMocks();
  mockAuth.mockResolvedValue({ user: { id: "u1", email: "user@example.com" } });
  mockDoc.findUnique.mockResolvedValue(DOC);
  mockComment.findFirst.mockResolvedValue(COMMENT_RECORD);
  vi.mocked(syncSingleComment).mockResolvedValue({
    comment: { commentId: "c1" },
    thread: { id: "disco1", replies: [] },
    created: false,
    updated: true,
    deleted: false,
    shouldUnarchive: false,
  } as unknown as Awaited<ReturnType<typeof syncSingleComment>>);
});

describe("PATCH /api/docs/[docId]/threads/edit", () => {
  it("returns 401 when not authenticated", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(res.status).toBe(401);
  });

  it("returns 404 when the doc belongs to another user", async () => {
    mockDoc.findUnique.mockResolvedValue({ ...DOC, userId: "someone-else" });
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(res.status).toBe(404);
  });

  it("refuses a Markdown file, whose comments no API can change", async () => {
    mockDoc.findUnique.mockResolvedValue({ ...DOC, mimeType: "text/markdown" });
    const patch = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(patch.status).toBe(400);
    expect((await patch.json()).error).toMatch(/Markdown files/);
    const del = await DELETE(makeReq("DELETE", { commentId: "disco1" }), makeParams("d1"));
    expect(del.status).toBe(400);
    expect(editComment).not.toHaveBeenCalled();
    expect(deleteComment).not.toHaveBeenCalled();
  });

  it("rejects editing a suggestion itself — only its replies are editable", async () => {
    mockComment.findFirst.mockResolvedValue({ ...COMMENT_RECORD, type: "SUGGESTION" });
    const res = await PATCH(makeReq("PATCH", { commentId: "sug1", content: "hi" }), makeParams("d1"));
    expect(res.status).toBe(400);
    expect(editComment).not.toHaveBeenCalled();
  });

  it("requires non-empty content", async () => {
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "   " }), makeParams("d1"));
    expect(res.status).toBe(400);
    expect(editComment).not.toHaveBeenCalled();
  });

  it("edits the top-level comment and returns the re-synced thread", async () => {
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: " new text " }), makeParams("d1"));
    expect(res.status).toBe(200);
    expect(editComment).toHaveBeenCalledWith(undefined, "gdoc1", "disco1", "new text");
    expect(editReply).not.toHaveBeenCalled();
    const data = await res.json();
    expect(data.threads).toHaveProperty("disco1");
  });

  it("edits a reply when replyId is given", async () => {
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", replyId: "r1", content: "fixed" }), makeParams("d1"));
    expect(res.status).toBe(200);
    expect(editReply).toHaveBeenCalledWith(undefined, "gdoc1", "disco1", "r1", "fixed");
    expect(editComment).not.toHaveBeenCalled();
  });

  it("returns 400 when commentId is missing", async () => {
    const res = await PATCH(makeReq("PATCH", { content: "hi" }), makeParams("d1"));
    expect(res.status).toBe(400);
    expect(editComment).not.toHaveBeenCalled();
  });

  it("returns 400 on a malformed body instead of throwing", async () => {
    const req = new NextRequest("http://localhost/api/docs/d1/threads/edit", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    const res = await PATCH(req, makeParams("d1"));
    expect(res.status).toBe(400);
  });

  // The write landed, so the user must not be told it failed — repeating it
  // would apply the edit twice.
  it("reports a post-write sync failure as saved-but-unread, not as a failed edit", async () => {
    vi.mocked(syncSingleComment).mockRejectedValue(driveError(404));
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(editComment).toHaveBeenCalled();
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/was saved/i);
  });

  // Drive answers an edit of a deleted comment with an unnamed error, not a 404.
  it("reports an edit of a comment that was deleted elsewhere as gone, and drops its row", async () => {
    vi.mocked(editComment).mockRejectedValue(new Error("Unknown Error."));
    vi.mocked(fetchThreadDetail).mockResolvedValue(null);
    txDeleteMany.mockResolvedValue({ count: 1 });
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("This comment no longer exists in the document.");
    expect(txDeleteMany).toHaveBeenCalledWith({ where: { docId: "d1", googleCommentId: "disco1", type: "COMMENT" } });
    // A read only: the row of a comment that is still there must not be re-synced here.
    expect(syncSingleComment).not.toHaveBeenCalled();
  });

  it("treats a 404 on the re-read as gone too", async () => {
    vi.mocked(editComment).mockRejectedValue(new Error("Unknown Error."));
    vi.mocked(fetchThreadDetail).mockRejectedValue(driveError(404));
    txDeleteMany.mockResolvedValue({ count: 0 });
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(res.status).toBe(404);
  });

  it("keeps the general failure when the comment is still there after an unnamed error", async () => {
    vi.mocked(editComment).mockRejectedValue(new Error("Unknown Error."));
    vi.mocked(fetchThreadDetail).mockResolvedValue({ comment: {}, thread: {} } as never);
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe("Failed to edit comment");
    expect(txDeleteMany).not.toHaveBeenCalled();
  });

  it("keeps the general failure when the re-read fails for another reason", async () => {
    vi.mocked(editComment).mockRejectedValue(new Error("Unknown Error."));
    vi.mocked(fetchThreadDetail).mockRejectedValue(driveError(500));
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(res.status).toBe(502);
    expect(txDeleteMany).not.toHaveBeenCalled();
  });

  it("doesn't re-read the comment after a refusal that already has a cause", async () => {
    vi.mocked(editComment).mockRejectedValue(driveError(403));
    await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(fetchThreadDetail).not.toHaveBeenCalled();
  });

  // A delete of the same comment landed while the edit was saving.
  it("reports the comment as gone when it vanished between the edit and the re-read", async () => {
    vi.mocked(syncSingleComment).mockResolvedValue({
      comment: null, created: false, updated: false, deleted: true, shouldUnarchive: false,
    } as unknown as Awaited<ReturnType<typeof syncSingleComment>>);
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(editComment).toHaveBeenCalled();
    expect(res.status).toBe(404);
  });

  it("says 'replies' when a reply edit is refused", async () => {
    vi.mocked(editReply).mockRejectedValue(driveError(403));
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", replyId: "r1", content: "hi" }), makeParams("d1"));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/your own replies/i);
  });

  // The user's own edit bumps Drive's modifiedTime; the sync must be told so it
  // doesn't read that as activity and pull an archived comment back to INBOX.
  it("marks the re-sync as a self-edit", async () => {
    await PATCH(makeReq("PATCH", { commentId: "disco1", content: "typo fixed" }), makeParams("d1"));
    expect(syncSingleComment).toHaveBeenCalledWith(
      DOC,
      "disco1",
      undefined,
      expect.objectContaining({ selfEdited: true })
    );
    // The status comes straight from the single sync write — no second update
    // to walk one back.
    expect(mockComment.update).not.toHaveBeenCalled();
  });

  it("maps a Drive 403 to 403 with an ownership message", async () => {
    vi.mocked(editComment).mockRejectedValue(driveError(403));
    const res = await PATCH(makeReq("PATCH", { commentId: "disco1", content: "hi" }), makeParams("d1"));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/your own comments/i);
  });
});

describe("DELETE /api/docs/[docId]/threads/edit", () => {
  it("deletes the whole thread and drops the DB record", async () => {
    const res = await DELETE(makeReq("DELETE", { commentId: "disco1" }), makeParams("d1"));
    expect(res.status).toBe(200);
    expect(deleteComment).toHaveBeenCalledWith(undefined, "gdoc1", "disco1");
    expect(await res.json()).toEqual({ deleted: true });
    // The row is gone, so there is nothing left to re-sync from Drive.
    expect(syncSingleComment).not.toHaveBeenCalled();
    // deleteMany, so a row that an overlapping edit already removed isn't an error.
    expect(txDeleteMany).toHaveBeenCalledWith({ where: { commentId: "c1" } });
  });

  it("marks a reply delete as a self-edit too", async () => {
    await DELETE(makeReq("DELETE", { commentId: "disco1", replyId: "r1" }), makeParams("d1"));
    expect(syncSingleComment).toHaveBeenCalledWith(
      DOC,
      "disco1",
      undefined,
      expect.objectContaining({ selfEdited: true })
    );
    expect(mockComment.update).not.toHaveBeenCalled();
  });

  it("deletes a single reply and re-syncs the surviving thread", async () => {
    const res = await DELETE(makeReq("DELETE", { commentId: "disco1", replyId: "r1" }), makeParams("d1"));
    expect(res.status).toBe(200);
    expect(deleteReply).toHaveBeenCalledWith(undefined, "gdoc1", "disco1", "r1");
    expect(deleteComment).not.toHaveBeenCalled();
    const data = await res.json();
    expect(data.comment).toEqual({ commentId: "c1" });
    expect(data.threads).toHaveProperty("disco1");
  });

  it("rejects deleting a suggestion itself", async () => {
    mockComment.findFirst.mockResolvedValue({ ...COMMENT_RECORD, type: "SUGGESTION" });
    const res = await DELETE(makeReq("DELETE", { commentId: "sug1" }), makeParams("d1"));
    expect(res.status).toBe(400);
    expect(deleteComment).not.toHaveBeenCalled();
  });

  it("maps a Drive 404 to 404 — the comment is already gone", async () => {
    vi.mocked(deleteComment).mockRejectedValue(driveError(404));
    const res = await DELETE(makeReq("DELETE", { commentId: "disco1" }), makeParams("d1"));
    expect(res.status).toBe(404);
  });
});

describe("suggestion replies", () => {
  const SUGGESTION = { commentId: "s1", docId: "d1", googleCommentId: "AAABdisco", googleSuggestionId: "suggest.x", type: "SUGGESTION" };
  beforeEach(() => {
    mockComment.findFirst.mockResolvedValue(SUGGESTION);
    vi.mocked(syncSingleSuggestion).mockResolvedValue({
      comment: { commentId: "s1" },
      thread: { id: "suggest.x", replies: [] },
      shouldUnarchive: false,
    } as unknown as Awaited<ReturnType<typeof syncSingleSuggestion>>);
  });

  it("edits a reply through the Docs API and returns the re-synced thread", async () => {
    const res = await PATCH(makeReq("PATCH", { commentId: "suggest.x", replyId: "doco.r1", content: "new" }), makeParams("d1"));
    expect(res.status).toBe(200);
    expect(editSuggestionReply).toHaveBeenCalledWith(undefined, "gdoc1", "suggest.x", "doco.r1", "new");
    expect(editReply).not.toHaveBeenCalled();
    expect((await res.json()).threads).toHaveProperty("suggest.x");
  });

  it("deletes a reply through the Docs API", async () => {
    const res = await DELETE(makeReq("DELETE", { commentId: "suggest.x", replyId: "doco.r1" }), makeParams("d1"));
    expect(res.status).toBe(200);
    expect(deleteSuggestionReply).toHaveBeenCalledWith(undefined, "gdoc1", "suggest.x", "doco.r1");
  });

  it("moves the stored read boundary down past a deleted reply that was read", async () => {
    // Replies other1, me2, other3 with other3 unread; me2 is deleted.
    vi.mocked(findSuggestionReplyIndex).mockResolvedValue(1);
    mockComment.findUnique.mockResolvedValue({ ...SUGGESTION, readSlotCount: 3, replySlotCount: 3, replyCount: 3 });
    const res = await DELETE(makeReq("DELETE", { commentId: "suggest.x", replyId: "doco.r2" }), makeParams("d1"));
    expect(res.status).toBe(200);
    expect(mockComment.update).toHaveBeenCalledWith({
      where: { commentId: "s1" },
      data: { readSlotCount: 2, replySlotCount: 2, replyCount: 2 },
    });
    // The counts move before the re-sync reads them.
    expect(mockComment.update.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(syncSingleSuggestion).mock.invocationCallOrder[0]);
  });

  it("still deletes when the reply positions can't be read", async () => {
    vi.mocked(findSuggestionReplyIndex).mockRejectedValue(driveError(500));
    const res = await DELETE(makeReq("DELETE", { commentId: "suggest.x", replyId: "doco.r1" }), makeParams("d1"));
    expect(res.status).toBe(200);
    expect(deleteSuggestionReply).toHaveBeenCalled();
    expect(mockComment.update).not.toHaveBeenCalled();
  });

  it("maps the Docs API's 400 for someone else's reply to 403", async () => {
    vi.mocked(editSuggestionReply).mockRejectedValue(driveError(400));
    const res = await PATCH(makeReq("PATCH", { commentId: "suggest.x", replyId: "doco.r1", content: "new" }), makeParams("d1"));
    expect(res.status).toBe(403);
  });

  it("asks for a refresh when the row has no suggestion ID yet", async () => {
    mockComment.findFirst.mockResolvedValue({ ...SUGGESTION, googleSuggestionId: null });
    const res = await PATCH(makeReq("PATCH", { commentId: "AAABdisco", replyId: "doco.r1", content: "new" }), makeParams("d1"));
    expect(res.status).toBe(409);
    expect(editSuggestionReply).not.toHaveBeenCalled();
  });

  it("reports a failure after the delete landed as saved, and still shifts the read boundary", async () => {
    // The viewedByMeTime restore runs after the write; its failure doesn't undo it.
    vi.mocked(withViewedTimePinned).mockImplementation(async (_a, _b, _c, fn) => {
      await fn();
      throw driveError(403);
    });
    vi.mocked(findSuggestionReplyIndex).mockResolvedValue(1);
    mockComment.findUnique.mockResolvedValue({ ...SUGGESTION, readSlotCount: 3, replySlotCount: 3, replyCount: 3 });
    const res = await DELETE(makeReq("DELETE", { commentId: "suggest.x", replyId: "doco.r2" }), makeParams("d1"));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/was saved/);
    expect(mockComment.update).toHaveBeenCalled();
  });

  it("reports a failure after an edit landed as saved, not as a refusal", async () => {
    vi.mocked(withViewedTimePinned).mockImplementation(async (_a, _b, _c, fn) => {
      await fn();
      throw driveError(403);
    });
    const res = await PATCH(makeReq("PATCH", { commentId: "suggest.x", replyId: "doco.r1", content: "new" }), makeParams("d1"));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/was saved/);
  });

  it("reports a failed re-read after the write as saved-but-unread", async () => {
    vi.mocked(syncSingleSuggestion).mockResolvedValue({ comment: null, shouldUnarchive: false, unavailable: "error" });
    const res = await DELETE(makeReq("DELETE", { commentId: "suggest.x", replyId: "doco.r1" }), makeParams("d1"));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/was saved/);
  });
});
