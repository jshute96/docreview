import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/prisma", () => {
  const comment = {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
  return {
    prisma: {
      comment,
      $executeRaw: vi.fn(),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({ comment, $executeRaw: vi.fn() })),
    },
  };
});
vi.mock("@/lib/parse-gmail-notification", async () => {
  const actual = await vi.importActual("@/lib/parse-gmail-notification");
  return {
    ...actual,
    parseGmailNotificationFromParsed: vi.fn(),
  };
});

import { mergeSuggestionsFromGmail } from "./suggestion-merge";
import { prisma } from "@/lib/prisma";
import { parseGmailNotificationFromParsed } from "@/lib/parse-gmail-notification";

const mockComment = prisma.comment as unknown as {
  findFirst: ReturnType<typeof vi.fn>;
  findMany: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};
const mockParse = vi.mocked(parseGmailNotificationFromParsed);

const email = { headers: new Map(), textBody: "", htmlBody: "<html></html>" };

function makeSuggestion(overrides: Record<string, unknown> = {}) {
  return {
    author: "Alice",
    time_str: "3:00 PM",
    time: "2026-03-20T15:00:00Z",
    action: "Add",
    text: "new text",
    isNew: true,
    discussionId: "AAAB0abc",
    openUrl: "https://docs.google.com/...",
    replyTo: "reply@docs.google.com",
    replies: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mockComment.findFirst.mockResolvedValue(null);
  mockComment.findMany.mockResolvedValue([]);
  mockComment.create.mockResolvedValue({});
  mockComment.update.mockResolvedValue({});
  mockComment.delete.mockResolvedValue({});
});

function notification(suggestions: ReturnType<typeof makeSuggestion>[]) {
  mockParse.mockReturnValue({
    type: "comment",
    subject: "", from: "", to: "", date_str: "", date: "2026-03-20T16:00:00Z",
    documentId: "gdoc1", documentTitle: "Test", documentUrl: "https://docs.google.com/document/d/gdoc1/edit",
    comments: [], suggestions,
  } as unknown as ReturnType<typeof parseGmailNotificationFromParsed>);
}

describe("mergeSuggestionsFromGmail", () => {
  it("returns zeros when parse fails", async () => {
    mockParse.mockImplementation(() => { throw new Error("parse error"); });
    const result = await mergeSuggestionsFromGmail("d1", "gdoc1", email);
    expect(result).toEqual({ inserted: 0, shouldUnarchive: false });
  });

  it("returns zeros when no suggestions in notification", async () => {
    notification([]);
    const result = await mergeSuggestionsFromGmail("d1", "gdoc1", email);
    expect(result).toEqual({ inserted: 0, shouldUnarchive: false });
    expect(mockComment.findFirst).not.toHaveBeenCalled();
  });

  it("is a no-op when a row already has the disco ID (the Docs API sync owns it)", async () => {
    notification([makeSuggestion({ replies: [{ author: "B", time: "2026-03-20T15:30:00Z" }] })]);
    mockComment.findFirst.mockResolvedValue({ commentId: "cr1", googleCommentId: "AAAB0abc" });

    const result = await mergeSuggestionsFromGmail("d1", "gdoc1", email);

    expect(mockComment.findFirst).toHaveBeenCalledWith({ where: { docId: "d1", googleCommentId: "AAAB0abc" } });
    expect(mockComment.create).not.toHaveBeenCalled();
    expect(mockComment.update).not.toHaveBeenCalled();
    expect(result).toEqual({ inserted: 0, shouldUnarchive: false });
  });

  it("inserts an INBOX row keyed by disco ID when no row has it", async () => {
    notification([makeSuggestion({
      action: "Replace",
      replies: [{ author: "B", time: "2026-03-20T15:30:00Z" }, { author: "C", time: "2026-03-20T15:45:00Z" }],
    })]);

    const result = await mergeSuggestionsFromGmail("d1", "gdoc1", email);

    const data = mockComment.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      docId: "d1",
      googleCommentId: "AAAB0abc",
      type: "SUGGESTION",
      suggestionType: "EDIT",
      resolved: false,
      status: "INBOX",
      replyCount: 2,
      replySlotCount: 2,
      driveCreatedAt: new Date("2026-03-20T15:00:00Z"),
      driveModifiedAt: new Date("2026-03-20T15:45:00Z"),
    });
    // No content hash any more — matching is by disco ID only.
    expect(data.suggestionContentHash).toBeUndefined();
    expect(result).toEqual({ inserted: 1, shouldUnarchive: true });
  });

  it("keeps a doco.-format discussionId", async () => {
    notification([makeSuggestion({ discussionId: "doco.hai_-X4keJDt22nkwRsYyw" })]);
    await mergeSuggestionsFromGmail("d1", "gdoc1", email);
    expect(mockComment.create.mock.calls[0][0].data.googleCommentId).toBe("doco.hai_-X4keJDt22nkwRsYyw");
  });

  it("skips a suggestion whose discussionId is missing or malformed", async () => {
    notification([makeSuggestion({ discussionId: "" }), makeSuggestion({ discussionId: "not-a-disco-id" })]);

    const result = await mergeSuggestionsFromGmail("d1", "gdoc1", email);

    expect(mockComment.findFirst).not.toHaveBeenCalled();
    expect(mockComment.create).not.toHaveBeenCalled();
    expect(result).toEqual({ inserted: 0, shouldUnarchive: false });
  });

  it("maps Add and Delete actions", async () => {
    notification([makeSuggestion({ discussionId: "AAAB0a", action: "Add" }), makeSuggestion({ discussionId: "AAAB0d", action: "Delete" })]);
    await mergeSuggestionsFromGmail("d1", "gdoc1", email);
    expect(mockComment.create.mock.calls.map((c) => c[0].data.suggestionType)).toEqual(["INSERT", "DELETE"]);
  });
});

describe("mergeSuggestionsFromGmail insert race", () => {
  it("skips a row a concurrent sync inserted between the check and the insert", async () => {
    const { Prisma } = await import("@prisma/client");
    notification([makeSuggestion()]);
    mockComment.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "5" }),
    );

    const result = await mergeSuggestionsFromGmail("doc1", "gdoc1", email);

    expect(result).toEqual({ inserted: 0, shouldUnarchive: false });
  });
});
