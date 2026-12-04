import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const { commentsList } = vi.hoisted(() => ({
  commentsList: vi.fn(),
}));
vi.mock("@googleapis/drive", () => ({
  drive: vi.fn(() => ({ comments: { list: commentsList } })),
}));

const { documentsGet } = vi.hoisted(() => ({ documentsGet: vi.fn() }));
vi.mock("@googleapis/docs", () => ({
  docs: vi.fn(() => ({ documents: { get: documentsGet } })),
}));

import {
  fetchCommentData,
  fetchDocData,
  fetchThreadDetail,
  parseGoogleDocId,
  driveUrlFor,
  deriveCommentFlags,
  liveReplies,
  isDriveErrorCode,
  getDriveErrorCode,
  isInvalidGrantError,
  commentsAreHidden,
  commentAnchorInfo,
  tabTextRuns,
  textInRanges,
} from "./google-drive";

describe("driveUrlFor", () => {
  it("uses webViewLink for native Docs/Sheets/Slides URLs", () => {
    expect(
      driveUrlFor("id1", "https://docs.google.com/spreadsheets/d/id1/edit?usp=drivesdk")
    ).toBe("https://docs.google.com/spreadsheets/d/id1/edit?usp=drivesdk");
  });

  it("falls back to Docs editor URL when webViewLink is missing", () => {
    expect(driveUrlFor("id1", null)).toBe("https://docs.google.com/document/d/id1/edit");
  });

  it("uses the Docs editor URL for Markdown files with a Drive file preview link", () => {
    expect(
      driveUrlFor("id1", "https://drive.google.com/file/d/id1/view?usp=drivesdk", "text/markdown")
    ).toBe("https://docs.google.com/document/d/id1/edit");
  });

  it("does the same for a Markdown file stored as text/x-markdown", () => {
    expect(
      driveUrlFor("id1", "https://drive.google.com/file/d/id1/view?usp=drivesdk", "text/x-markdown")
    ).toBe("https://docs.google.com/document/d/id1/edit");
  });

  it("keeps the Drive file preview link for other non-native files (e.g. PDF)", () => {
    expect(
      driveUrlFor("id1", "https://drive.google.com/file/d/id1/view?usp=drivesdk", "application/pdf")
    ).toBe("https://drive.google.com/file/d/id1/view?usp=drivesdk");
  });
});

describe("parseGoogleDocId", () => {
  it("extracts ID from a Google Docs URL", () => {
    expect(
      parseGoogleDocId(
        "https://docs.google.com/document/d/1aBcDeFgHiJkLmNoPqRsTuVwXyZ/edit"
      )
    ).toBe("1aBcDeFgHiJkLmNoPqRsTuVwXyZ");
  });

  it("extracts ID from a Google Sheets URL", () => {
    expect(
      parseGoogleDocId(
        "https://docs.google.com/spreadsheets/d/abc-123_XYZ/edit#gid=0"
      )
    ).toBe("abc-123_XYZ");
  });

  it("extracts ID from a Google Slides URL", () => {
    expect(
      parseGoogleDocId(
        "https://docs.google.com/presentation/d/slideId123/edit"
      )
    ).toBe("slideId123");
  });

  it("returns null when /d/ segment is missing", () => {
    expect(
      parseGoogleDocId("https://docs.google.com/document/edit")
    ).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(parseGoogleDocId("")).toBeNull();
  });

  it("returns null for unrelated URL", () => {
    expect(parseGoogleDocId("https://example.com/page")).toBeNull();
  });

  it("extracts ID even with extra path segments after it", () => {
    expect(
      parseGoogleDocId(
        "https://docs.google.com/document/d/longId123/edit?usp=sharing"
      )
    ).toBe("longId123");
  });

  it("extracts ID from drive.google.com/open?id=ID URL", () => {
    expect(
      parseGoogleDocId(
        "https://drive.google.com/a/google.com/open?id=1TGgHwuXMrUvTWsbvBUZn3jjOGUHJ7i0rrocWSdwyvgs"
      )
    ).toBe("1TGgHwuXMrUvTWsbvBUZn3jjOGUHJ7i0rrocWSdwyvgs");
  });

  it("extracts ID from a direct doc ID (>= 20 chars)", () => {
    expect(parseGoogleDocId("1TGgHwuXMrUvTWsbvBUZn3jjOGUHJ7i0rrocWSdwyvgs")).toBe(
      "1TGgHwuXMrUvTWsbvBUZn3jjOGUHJ7i0rrocWSdwyvgs"
    );
  });

  it("unwraps Google redirect URL and extracts doc ID", () => {
    expect(
      parseGoogleDocId(
        "https://www.google.com/url?q=https://docs.google.com/document/d/1aBcDeFgHiJkLmNoPqRsTuVwXyZ/edit&sa=D&source=docs&ust=1774893510554844&usg=AOvVaw0zrv3Q"
      )
    ).toBe("1aBcDeFgHiJkLmNoPqRsTuVwXyZ");
  });

  it("unwraps Google redirect URL pointing to a shortener (returns null)", () => {
    expect(
      parseGoogleDocId(
        "https://www.google.com/url?q=http://goto.google.com/basic-data-skills&sa=D&source=docs"
      )
    ).toBeNull();
  });

  it("unwraps Google redirect URL with drive.google.com/open?id=", () => {
    expect(
      parseGoogleDocId(
        "https://www.google.com/url?q=https://drive.google.com/open?id%3D1TGgHwuXMrUvTWsbvBUZn3jjOGUHJ7i0rrocWSdwyvgs&sa=D"
      )
    ).toBe("1TGgHwuXMrUvTWsbvBUZn3jjOGUHJ7i0rrocWSdwyvgs");
  });
});

describe("deriveCommentFlags", () => {
  it("returns isThreadAuthor true when author.me is true", () => {
    const result = deriveCommentFlags({ me: true }, []);
    expect(result.isThreadAuthor).toBe(true);
  });

  it("returns isThreadAuthor false when author.me is false", () => {
    const result = deriveCommentFlags({ me: false }, []);
    expect(result.isThreadAuthor).toBe(false);
  });

  it("returns isThreadAuthor false when author is null", () => {
    const result = deriveCommentFlags(null, []);
    expect(result.isThreadAuthor).toBe(false);
  });

  it("returns isReplyAuthor true when a non-resolve reply is mine", () => {
    const result = deriveCommentFlags({ me: false }, [
      { action: null, author: { me: true } },
    ]);
    expect(result.isReplyAuthor).toBe(true);
  });

  it("returns isReplyAuthor true when only resolve reply is mine", () => {
    const result = deriveCommentFlags({ me: false }, [
      { action: "resolve", author: { me: true } },
    ]);
    expect(result.isReplyAuthor).toBe(true);
  });

  it("returns isReplyAuthor false when no replies are mine", () => {
    const result = deriveCommentFlags({ me: false }, [
      { action: null, author: { me: false } },
      { action: null, author: { me: false } },
    ]);
    expect(result.isReplyAuthor).toBe(false);
  });

  it("returns iResolvedIt true when last resolve reply is mine", () => {
    const result = deriveCommentFlags({ me: false }, [
      { action: "resolve", author: { me: false } },
      { action: null, author: { me: false } },
      { action: "resolve", author: { me: true } },
    ]);
    expect(result.iResolvedIt).toBe(true);
  });

  it("returns iResolvedIt false when last resolve reply is not mine", () => {
    const result = deriveCommentFlags({ me: false }, [
      { action: "resolve", author: { me: true } },
      { action: "resolve", author: { me: false } },
    ]);
    expect(result.iResolvedIt).toBe(false);
  });

  it("returns iResolvedIt false when there are no resolve replies", () => {
    const result = deriveCommentFlags({ me: true }, [
      { action: null, author: { me: true } },
    ]);
    expect(result.iResolvedIt).toBe(false);
  });

  it("returns isReplyAuthor false when thread author with only others' replies", () => {
    const result = deriveCommentFlags({ me: true }, [
      { action: null, author: { me: false } },
    ]);
    expect(result.isThreadAuthor).toBe(true);
    expect(result.isReplyAuthor).toBe(false);
  });

  it("handles empty replies array", () => {
    const result = deriveCommentFlags({ me: true }, []);
    expect(result).toEqual({ isThreadAuthor: true, isReplyAuthor: false, iResolvedIt: false, isRead: true });
  });
});

describe("isDriveErrorCode", () => {
  it("matches numeric err.code", () => {
    expect(isDriveErrorCode({ code: 404 }, 404)).toBe(true);
    expect(isDriveErrorCode({ code: 403 }, 403)).toBe(true);
  });

  it("matches stringified err.code", () => {
    expect(isDriveErrorCode({ code: "404" }, 404)).toBe(true);
    expect(isDriveErrorCode({ code: "403" }, 403)).toBe(true);
  });

  it("falls back to err.status when err.code is absent", () => {
    expect(isDriveErrorCode({ status: 403 }, 403)).toBe(true);
    expect(isDriveErrorCode({ status: "404" }, 404)).toBe(true);
  });

  it("returns false for non-matching codes", () => {
    expect(isDriveErrorCode({ code: 500 }, 404)).toBe(false);
    expect(isDriveErrorCode({ code: "500" }, 404)).toBe(false);
  });

  it("returns false for nullish/non-object errors", () => {
    expect(isDriveErrorCode(null, 404)).toBe(false);
    expect(isDriveErrorCode(undefined, 404)).toBe(false);
    expect(isDriveErrorCode("string error", 404)).toBe(false);
    expect(isDriveErrorCode(42, 404)).toBe(false);
  });

  it("returns false when neither code nor status are present", () => {
    expect(isDriveErrorCode({ message: "oops" }, 404)).toBe(false);
    expect(isDriveErrorCode({}, 404)).toBe(false);
  });

  it("handles real Error instances with a code property", () => {
    const err = Object.assign(new Error("boom"), { code: 404 });
    expect(isDriveErrorCode(err, 404)).toBe(true);
  });
});

describe("getDriveErrorCode", () => {
  it("returns numeric err.code as-is", () => {
    expect(getDriveErrorCode({ code: 404 })).toBe(404);
  });

  it("parses stringified err.code", () => {
    expect(getDriveErrorCode({ code: "500" })).toBe(500);
  });

  it("falls back to err.status when err.code missing", () => {
    expect(getDriveErrorCode({ status: 403 })).toBe(403);
    expect(getDriveErrorCode({ status: "429" })).toBe(429);
  });

  it("prefers err.code over err.status when both present", () => {
    expect(getDriveErrorCode({ code: 404, status: 200 })).toBe(404);
  });

  it("returns undefined for non-numeric / missing codes", () => {
    expect(getDriveErrorCode({})).toBeUndefined();
    expect(getDriveErrorCode({ code: "not-a-number" })).toBeUndefined();
    expect(getDriveErrorCode(null)).toBeUndefined();
    expect(getDriveErrorCode("oops")).toBeUndefined();
  });
});

describe("isInvalidGrantError", () => {
  it("matches Error instances whose message includes invalid_grant", () => {
    expect(isInvalidGrantError(new Error("400 invalid_grant"))).toBe(true);
  });

  it("matches plain errors with code=400 whose stringified form includes invalid_grant", () => {
    expect(isInvalidGrantError({ code: 400, toString: () => "invalid_grant" })).toBe(true);
  });

  it("does not match other 400 errors", () => {
    expect(isInvalidGrantError({ code: 400, message: "bad request" })).toBe(false);
  });

  it("does not match non-grant errors", () => {
    expect(isInvalidGrantError(new Error("some other error"))).toBe(false);
    expect(isInvalidGrantError({ code: 403 })).toBe(false);
    expect(isInvalidGrantError(null)).toBe(false);
  });
});

describe("liveReplies", () => {
  it("returns all replies when none are deleted", () => {
    const replies = [{ content: "a" }, { content: "b", deleted: false }];
    expect(liveReplies({ replies })).toHaveLength(2);
  });

  // With includeDeleted, both comments.list and comments.get return deleted
  // replies as tombstones (deleted: true, content and author stripped). They
  // hold their slot for read tracking, but Google Docs hides them, so they must
  // not render or count toward replyCount.
  it("drops replies marked deleted", () => {
    const replies = [
      { id: "r1", content: "kept" },
      { id: "r2", content: "", deleted: true },
      { id: "r3", content: "also kept" },
    ];
    expect(liveReplies({ replies }).map((r) => r.id)).toEqual(["r1", "r3"]);
  });

  it("returns an empty array when there are no replies", () => {
    expect(liveReplies({})).toEqual([]);
    expect(liveReplies({ replies: null })).toEqual([]);
  });
});

/** The whole slot model rests on Drive actually returning tombstones and on
 *  deleted threads being dropped again afterwards. Neither is visible in the
 *  parsed output, so both are pinned here — if the flag is ever dropped,
 *  replySlotCount silently collapses to the live count and every stored read
 *  boundary shifts. */
describe("fetchCommentData tombstone handling", () => {
  const auth = {} as Parameters<typeof fetchCommentData>[0];

  function respondWith(comments: unknown[]) {
    commentsList.mockReset();
    commentsList.mockResolvedValue({ data: { comments, nextPageToken: null } });
  }

  it("asks Drive for deleted comments and replies", async () => {
    respondWith([]);
    await fetchCommentData(auth, "gdoc1", { sync: true, userEmail: "me@example.com" });
    expect(commentsList.mock.calls[0][0]).toMatchObject({ includeDeleted: true });
  });

  it("counts tombstone slots separately from live replies", async () => {
    respondWith([{
      id: "c1",
      content: "head",
      createdTime: "2024-06-01T00:00:00Z",
      author: { me: false },
      replies: [
        { id: "r0", author: { me: false }, content: "kept" },
        { id: "r1", deleted: true, content: "" },
        { id: "r2", author: { me: false }, content: "also kept" },
      ],
    }]);

    const { comments } = await fetchCommentData(auth, "gdoc1", { sync: true, userEmail: "me@example.com" });
    expect(comments![0].replyCount).toBe(2);
    expect(comments![0].replySlotCount).toBe(3);
    expect(comments![0].replyDeleted).toEqual([false, true, false]);
    // Slot-indexed, so the flags line up with replyDeleted for slicing.
    expect(comments![0].replyAuthorMeFlags).toHaveLength(3);
  });

  it("keeps tombstones in the thread for display, flagged rather than dropped", async () => {
    respondWith([{
      id: "c1",
      content: "head",
      createdTime: "2024-06-01T00:00:00Z",
      author: { displayName: "Alice", me: false },
      replies: [
        { id: "r0", author: { displayName: "Bob" }, content: "kept", createdTime: "2024-06-02T00:00:00Z" },
        { id: "r1", deleted: true, content: "", createdTime: "2024-06-03T00:00:00Z" },
      ],
    }]);

    const { threads } = await fetchCommentData(auth, "gdoc1", { threads: true });
    expect(threads![0].replies.map((r) => r.deleted)).toEqual([undefined, true]);
  });

  it("skips a deleted thread, so includeDeleted can't resurrect a deleted row", async () => {
    // Sync deletes DB rows for comments Drive didn't return. A deleted thread
    // now *is* returned, so it has to be dropped here or it would never be
    // cleaned up. Drive strips its content and author, and deleting a head
    // takes every reply with it.
    respondWith([
      { id: "gone", deleted: true, createdTime: "2024-06-01T00:00:00Z", replies: [{ id: "r0", deleted: true }] },
      { id: "c1", content: "still here", createdTime: "2024-06-01T00:00:00Z", author: { me: false }, replies: [] },
    ]);

    const { comments, threads } = await fetchCommentData(
      auth, "gdoc1", { sync: true, threads: true, userEmail: "me@example.com" },
    );
    expect(comments!.map((c) => c.id)).toEqual(["c1"]);
    expect(threads!.map((t) => t.id)).toEqual(["c1"]);
  });
});

describe("fetchCommentData permission handling", () => {
  const auth = {} as Parameters<typeof fetchCommentData>[0];

  function rejectWith(code: number) {
    commentsList.mockReset();
    commentsList.mockRejectedValue(Object.assign(new Error(`code ${code}`), { code }));
  }

  it("reports a 403 on the threads-only path instead of throwing", async () => {
    // The doc itself is readable — only its comments aren't — so the page still
    // loads, and the flag is what lets it say so.
    rejectWith(403);
    await expect(fetchCommentData(auth, "gdoc1", { threads: true }))
      .resolves.toEqual({ threads: [], permissionDenied: true });
  });

  it("propagates a 403 when syncing, so the sync can stamp and flag it itself", async () => {
    rejectWith(403);
    await expect(fetchCommentData(auth, "gdoc1", { sync: true, userEmail: "me@example.com" }))
      .rejects.toThrow();
    rejectWith(403);
    await expect(fetchCommentData(auth, "gdoc1", { sync: true, threads: true }))
      .rejects.toThrow();
  });

  it("propagates any other error", async () => {
    rejectWith(500);
    await expect(fetchCommentData(auth, "gdoc1", { threads: true })).rejects.toThrow();
  });

  it("leaves the flag off when the fetch succeeds", async () => {
    commentsList.mockReset();
    commentsList.mockResolvedValue({ data: { comments: [], nextPageToken: null } });
    const result = await fetchCommentData(auth, "gdoc1", { threads: true });
    expect(result.permissionDenied).toBeUndefined();
  });
});

describe("commentsAreHidden", () => {
  it("reports a refused comments.list", () => {
    expect(commentsAreHidden({ permissionDenied: true, threadCount: 0 })).toBe(true);
  });

  it("reports an empty list from a doc the user can't comment on", () => {
    // View-only access silently returns no comments instead of a 403.
    expect(commentsAreHidden({ canComment: false, threadCount: 0 })).toBe(true);
  });

  it("stays off when threads came back, whatever the capability says", () => {
    expect(commentsAreHidden({ canComment: false, threadCount: 2 })).toBe(false);
  });

  it("stays off for a genuinely empty doc the user can comment on", () => {
    expect(commentsAreHidden({ canComment: true, threadCount: 0 })).toBe(false);
  });

  it("stays off when the capability wasn't fetched", () => {
    expect(commentsAreHidden({ threadCount: 0 })).toBe(false);
  });

  it("stays off when threads weren't requested at all", () => {
    expect(commentsAreHidden({ canComment: false, threadCount: undefined })).toBe(false);
  });
});

// A minimal documents.get response: one paragraph, no suggestions.
function plainDocResponse() {
  return {
    data: {
      tabs: [{ documentTab: { body: { content: [
        { paragraph: { elements: [{ textRun: { content: "Hello" } }] } },
      ] } } }],
    },
  };
}

function driveError(code: number, message: string) {
  return Object.assign(new Error(message), { code });
}

describe("fetchDocData suggestion readability", () => {
  const auth = {} as Parameters<typeof fetchDocData>[0];

  it("leaves suggestionsUnavailable unset when the read succeeds", async () => {
    documentsGet.mockReset().mockResolvedValue(plainDocResponse());

    const result = await fetchDocData(auth, "doc1");

    // An empty list here is authoritative — the doc really has no suggestions.
    expect(result.suggestionThreads).toEqual([]);
    expect(result.suggestionsUnavailable).toBeUndefined();
  });

  it("reports 'denied' when suggestions are withheld but the text reads", async () => {
    documentsGet
      .mockReset()
      // The threaded read is refused (no comment access); the text-only retry reads.
      .mockRejectedValueOnce(driveError(403, "The caller does not have permission"))
      .mockResolvedValueOnce(plainDocResponse());

    const result = await fetchDocData(auth, "doc1");

    // One retry, with no suggestion or comment fields at all.
    expect(documentsGet).toHaveBeenCalledTimes(2);
    const retry = documentsGet.mock.calls[1][0];
    expect(retry.commentsViewMode).toBeUndefined();
    expect(retry.suggestionsViewMode).toBeUndefined();
    // So the empty list proves nothing, and there's no thread list to sync.
    expect(result.documentText).toContain("Hello");
    expect(result.suggestionsUnavailable).toBe("denied");
    expect(result.suggestionThreads).toBeUndefined();
  });

  it("reports 'error' when the text-only retry fails for a reason that may clear", async () => {
    documentsGet
      .mockReset()
      .mockRejectedValueOnce(driveError(403, "The caller does not have permission"))
      .mockRejectedValueOnce(driveError(500, "Backend error"));

    const result = await fetchDocData(auth, "doc1");

    expect(result.documentText).toBeNull();
    expect(result.suggestionsUnavailable).toBe("error");
  });

  it("reports 'denied' when the text-only retry is refused too", async () => {
    documentsGet
      .mockReset()
      .mockRejectedValueOnce(driveError(403, "The caller does not have permission"))
      .mockRejectedValueOnce(driveError(403, "The caller does not have permission"));

    const result = await fetchDocData(auth, "doc1");

    expect(result.suggestionsUnavailable).toBe("denied");
  });

  it("reports 'error' for a rate-limit 403 without retrying text only", async () => {
    const err = Object.assign(driveError(403, "User rate limit exceeded"), {
      errors: [{ reason: "userRateLimitExceeded" }],
    });
    documentsGet.mockReset().mockRejectedValue(err);

    const result = await fetchDocData(auth, "doc1");

    expect(documentsGet).toHaveBeenCalledTimes(1);
    expect(result.suggestionsUnavailable).toBe("error");
  });

  it("reports 'denied' when the document itself is inaccessible", async () => {
    documentsGet.mockReset().mockRejectedValue(driveError(404, "File not found"));

    const result = await fetchDocData(auth, "doc1");

    expect(result.documentText).toBeNull();
    expect(result.suggestionsUnavailable).toBe("denied");
  });

  it("reports 'error' for any other failure", async () => {
    documentsGet.mockReset().mockRejectedValue(driveError(500, "Backend error"));

    const result = await fetchDocData(auth, "doc1");

    expect(result.suggestionsUnavailable).toBe("error");
  });

  it("rethrows invalid_grant so the route can answer 401", async () => {
    // An expired OAuth token isn't a property of the doc, so it must not be
    // folded into the "error" result — that would give the client an empty 200.
    const err = driveError(400, "invalid_grant");
    documentsGet.mockReset().mockRejectedValue(err);

    await expect(fetchDocData(auth, "doc1")).rejects.toBe(err);
  });
});

describe("fetchDocData suggestion threads", () => {
  const auth = {} as Parameters<typeof fetchDocData>[0];

  function docWithThreads() {
    return {
      data: {
        tabs: [{ documentTab: { body: { content: [
          { paragraph: { elements: [
            { textRun: { content: "x", suggestedInsertionIds: ["suggest.open"] } },
          ] } },
        ] } } }],
        suggestions: [
          {
            suggestionId: "suggest.open", status: "OPEN", summaryText: "Add: “x”",
            headPost: { postId: "AAABhead1", author: { displayName: "A", me: true }, createTime: "2026-03-01T10:00:00Z", updateTime: "2026-03-01T11:00:00Z" },
            replies: [
              { postId: "doco.r1", author: { displayName: "B" }, content: "@me@example.com look", contentHtml: '@<a href="mailto:me@example.com">me@example.com</a> look', createTime: "2026-03-01T11:00:00Z" },
            ],
          },
          {
            suggestionId: "suggest.closed", status: "ACCEPTED", summaryText: "Replace: “a” with “b”",
            headPost: { postId: "AAABhead2", author: { displayName: "B" }, createTime: "2026-02-01T10:00:00Z" },
            replies: [{ postId: "doco.r2", author: { displayName: "A", me: true }, suggestionAction: "ACCEPT", createTime: "2026-02-02T10:00:00Z" }],
          },
        ],
      },
    };
  }

  it("requests the threads and parses them alongside the body", async () => {
    documentsGet.mockReset().mockResolvedValue(docWithThreads());

    const result = await fetchDocData(auth, "doc1", "Me@Example.com");

    const call = documentsGet.mock.calls[0][0];
    expect(call.commentsViewMode).toBe("COMMENTS_VIEW_MODE_INCLUDED");
    expect(call.fields).toContain("suggestions(");
    expect(result.suggestionThreads).toHaveLength(2);
    const [open, closed] = result.suggestionThreads!;
    expect(open.sync).toMatchObject({
      id: "AAABhead1", suggestionId: "suggest.open", resolved: false,
      isThreadAuthor: true, replyCount: 1, mentionedMeUnreplied: true,
    });
    expect(open.sync.replyMentionedMeFlags).toEqual([true]);
    expect(open.sync.driveModifiedAt?.toISOString()).toBe("2026-03-01T11:00:00.000Z");
    expect(closed.sync).toMatchObject({ resolved: true, iResolvedIt: true, lastResolveAction: "accept" });
    expect(closed.thread.replies[0].action).toBe("accept");
    // Display content comes from each thread's summary, open or closed.
    expect(result.suggestionContent["suggest.closed"]).toEqual({ deletedText: "a", insertedText: "b" });
    expect(result.suggestionContent["suggest.open"]).toEqual({ insertedText: "x", deletedText: "" });
    expect(closed.sync.replyActionFlags).toEqual([true]);
    expect(open.sync.replyActionFlags).toEqual([false]);
  });

  it("labels suggestions with their tab when the only top-level tab has child tabs", async () => {
    const doc = docWithThreads();
    doc.data.tabs = [{
      tabProperties: { title: "Parent" }, documentTab: { body: { content: [] } },
      childTabs: [{ tabProperties: { title: "Child" }, documentTab: doc.data.tabs[0].documentTab }],
    } as never];
    documentsGet.mockReset().mockResolvedValue(doc);

    const result = await fetchDocData(auth, "doc1");

    expect(result.suggestionThreads![0].thread.tabName).toBe("Child");
  });

  it("flags an open suggestion whose ID is nowhere in the doc, looking in headers too", async () => {
    const doc = docWithThreads();
    const head = (postId: string) => ({ postId, createTime: "2026-03-01T10:00:00Z" });
    doc.data.suggestions.push(
      { suggestionId: "suggest.header", status: "OPEN", summaryText: "Add: “h”", headPost: head("AAABhead3") } as never,
      { suggestionId: "suggest.gone", status: "OPEN", summaryText: "Add: “g”", headPost: head("AAABhead4") } as never,
    );
    (doc.data.tabs[0].documentTab as Record<string, unknown>).headers = {
      "kix.h": { content: [{ paragraph: { elements: [{ textRun: { content: "h", suggestedInsertionIds: ["suggest.header"] } }] } }] },
    };
    documentsGet.mockReset().mockResolvedValue(doc);

    const result = await fetchDocData(auth, "doc1");

    // The request names headers, so the read can find suggestions there.
    expect(documentsGet.mock.calls[0][0].fields).toContain("headers");
    const deleted = Object.fromEntries(result.suggestionThreads!.map((t) => [t.sync.suggestionId, t.thread.originalContentDeleted]));
    expect(deleted).toEqual({ "suggest.open": false, "suggest.closed": false, "suggest.header": false, "suggest.gone": true });
  });
});

describe("commentAnchorInfo", () => {
  const anchors = new Map([["kix.a", "Tab 1"], ["kix.b", "Notes"]]);

  it("flags a comment whose anchor no tab has as deleted content", () => {
    const result = commentAnchorInfo(
      [{ commentId: "c1", anchorId: "kix.a" }, { commentId: "c2", anchorId: "kix.gone" }],
      anchors, false,
    );
    expect(result).toEqual({
      c1: { originalContentDeleted: false },
      c2: { originalContentDeleted: true },
    });
  });

  it("gives no verdict for a comment that was never anchored", () => {
    expect(commentAnchorInfo([{ commentId: "c1" }], anchors, false)).toEqual({});
  });

  it("names the tab only in multi-tab docs", () => {
    const comments = [{ commentId: "c1", anchorId: "kix.b" }, { commentId: "c2", anchorId: "kix.gone" }];
    expect(commentAnchorInfo(comments, anchors, true)).toEqual({
      c1: { originalContentDeleted: false, tabName: "Notes" },
      c2: { originalContentDeleted: true },
    });
    expect(commentAnchorInfo(comments, anchors, false).c1).toEqual({ originalContentDeleted: false });
  });
});

describe("fetchDocData comment anchors", () => {
  const auth = {} as Parameters<typeof fetchDocData>[0];
  const body = { content: [{ paragraph: { elements: [{ startIndex: 1, textRun: { content: "Hi there" } }] } }] };

  it("reads anchors from every tab, including child tabs", async () => {
    documentsGet.mockReset().mockResolvedValue({
      data: {
        tabs: [{
          tabProperties: { title: "Main" },
          documentTab: { body, commentAnchors: { "kix.a": { anchorId: "kix.a", ranges: [{ startIndex: 4, endIndex: 9 }] } } },
          childTabs: [{
            tabProperties: { title: "Child" },
            documentTab: { body, commentAnchors: { "kix.b": { anchorId: "kix.b" } } },
          }],
        }],
        comments: [
          { commentId: "c1", anchorId: "kix.a" },
          { commentId: "c2", anchorId: "kix.b" },
          { commentId: "c3", anchorId: "kix.gone" },
        ],
      },
    });

    const result = await fetchDocData(auth, "doc1");

    // The mask has to ask for the comments and for child tabs' anchors.
    const fields: string = documentsGet.mock.calls[0][0].fields;
    expect(fields).toContain("comments(commentId,anchorId)");
    expect(fields).toMatch(/childTabs\(.*commentAnchors/);
    // The start index of each run places the anchors' ranges in the text.
    expect(fields).toContain("paragraph(elements(startIndex,");
    expect(result.commentAnchors).toEqual({
      c1: { originalContentDeleted: false, tabName: "Main", currentText: "there" },
      c2: { originalContentDeleted: false, tabName: "Child" },
      c3: { originalContentDeleted: true },
    });
  });

  it("leaves comment anchors out when comments can't be read", async () => {
    documentsGet
      .mockReset()
      .mockRejectedValueOnce(driveError(403, "The caller does not have permission"))
      .mockResolvedValueOnce(plainDocResponse());

    const result = await fetchDocData(auth, "doc1");

    expect(result.commentAnchors).toBeUndefined();
  });
});

describe("comments from the Docs API (Markdown files)", () => {
  const docsComments = {
    data: {
      comments: [
        {
          commentId: "c1", anchorId: "kix.1", status: "OPEN",
          headPost: { postId: "c1", content: "First", author: { displayName: "A", me: true }, createTime: "2026-10-09T03:00:00Z" },
          replies: [{ postId: "r1", content: "Reply", author: { displayName: "B" }, createTime: "2026-10-09T03:01:00Z" }],
        },
        {
          commentId: "c2", status: "RESOLVED",
          headPost: { postId: "c2", content: "Second", author: { displayName: "B" }, createTime: "2026-10-09T04:00:00Z" },
        },
      ],
    },
  };
  const auth = {} as Parameters<typeof fetchCommentData>[0];

  it("fetchCommentData reads the threads from documents.get, not Drive's comments.list", async () => {
    commentsList.mockReset();
    documentsGet.mockReset().mockResolvedValue(docsComments);
    const result = await fetchCommentData(auth, "md1", { sync: true, threads: true, fromDocsApi: true });
    expect(commentsList).not.toHaveBeenCalled();
    expect(result.comments?.map((c) => [c.id, c.resolved, c.replyCount, c.isThreadAuthor])).toEqual([
      ["c1", false, 1, true],
      ["c2", true, 0, false],
    ]);
    expect(result.threads?.map((t) => t.id)).toEqual(["c1", "c2"]);
  });

  it("fetchThreadDetail finds the one thread in the list, and gives null for one that isn't there", async () => {
    documentsGet.mockReset().mockResolvedValue(docsComments);
    const found = await fetchThreadDetail(auth, "md1", "c2", undefined, { fromDocsApi: true });
    expect(found?.thread).toMatchObject({ id: "c2", content: "Second", resolved: true });
    expect(await fetchThreadDetail(auth, "md1", "gone", undefined, { fromDocsApi: true })).toBeNull();
  });

  it("fetchDocData returns the comment threads with the text when asked, in the same call", async () => {
    documentsGet.mockReset().mockResolvedValue({
      data: { ...docsComments.data, tabs: [{ tabProperties: { title: "Tab 1" }, documentTab: { body: { content: [] }, commentAnchors: { "kix.1": {} } } }] },
    });
    const result = await fetchDocData(auth, "md1", undefined, { commentThreads: true });
    expect(documentsGet).toHaveBeenCalledTimes(1);
    expect(result.commentThreads?.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(result.commentAnchors).toEqual({ c1: { originalContentDeleted: false } });
  });
});

describe("tabTextRuns and textInRanges", () => {
  const para = (...runs: [number, string, string[]?][]) => ({
    paragraph: { elements: runs.map(([startIndex, content, suggestedInsertionIds]) => ({ startIndex, textRun: { content, suggestedInsertionIds } })) },
  });

  it("cuts a range out of the middle of the runs", () => {
    const runs = tabTextRuns([para([1, "Alpha bravo "], [13, "charlie delta\n"])]);
    expect(textInRanges(runs, [{ startIndex: 7, endIndex: 20 }])).toBe("bravo charlie");
  });

  it("reads text inside tables and across paragraphs", () => {
    const runs = tabTextRuns([
      para([1, "done\n"]),
      { table: { tableRows: [{ tableCells: [{ content: [para([8, "cell one\n"])] }, { content: [para([18, "cell two\n"])] }] }] } },
    ]);
    expect(textInRanges(runs, [{ startIndex: 2, endIndex: 26 }])).toBe("one\ncell one\ncell two");
  });

  it("leaves out suggested insertions and keeps text a suggestion would delete", () => {
    const runs = tabTextRuns([para([1, "Kilo "], [6, "SUGG ", ["suggest.a"]], [11, "lima mike\n"])]);
    expect(textInRanges(runs, [{ startIndex: 1, endIndex: 20 }])).toBe("Kilo lima mike");
  });

  it("gives an empty string for a range with no text, such as an image", () => {
    const runs = tabTextRuns([{ paragraph: { elements: [{ startIndex: 1, textRun: { content: "Image: " } }, { startIndex: 8, inlineObjectElement: {} }] } }]);
    expect(textInRanges(runs, [{ startIndex: 8, endIndex: 9 }])).toBe("");
    expect(textInRanges(runs, [{ startIndex: 1, endIndex: 9 }])).toBe("Image:");
  });

  it("counts indexes in UTF-16 code units", () => {
    const runs = tabTextRuns([para([1, "Emoji \u{1F600} smile\n"])]);
    expect(textInRanges(runs, [{ startIndex: 7, endIndex: 15 }])).toBe("\u{1F600} smile");
  });

  it("joins the parts of a split anchor and cuts very long text", () => {
    const runs = tabTextRuns([para([1, "one two three\n"])]);
    expect(textInRanges(runs, [{ startIndex: 1, endIndex: 4 }, { startIndex: 9, endIndex: 14 }])).toBe("one\nthree");
    const long = tabTextRuns([para([1, "x".repeat(1500)])]);
    expect(textInRanges(long, [{ startIndex: 1, endIndex: 1501 }])).toBe(`${"x".repeat(1000)}…`);
    // An emoji that straddles the limit is left out whole.
    const emoji = tabTextRuns([para([1, `${"x".repeat(999)}\u{1F600}more`])]);
    expect(textInRanges(emoji, [{ startIndex: 1, endIndex: 1006 }])).toBe(`${"x".repeat(999)}…`);
  });
});

describe("commentAnchorInfo with anchor texts", () => {
  it("gives the current text of an anchor that is still there, and none for a deleted one", () => {
    const comments = [{ commentId: "c1", anchorId: "kix.a" }, { commentId: "c2", anchorId: "kix.gone" }];
    const result = commentAnchorInfo(comments, new Map([["kix.a", ""]]), false, new Map([["kix.a", "now"], ["kix.gone", "stale"]]));
    expect(result).toEqual({
      c1: { originalContentDeleted: false, currentText: "now" },
      c2: { originalContentDeleted: true },
    });
  });
});
