import { describe, it, expect } from "vitest";
import { CommentStatus, DocRole } from "@prisma/client";
import { computeSuggestionStatusUpdate, strongerUserStatus, suggestionShouldUnarchive, type SuggestionThreadState } from "./suggestion-status";

/** A thread that was just closed by one accept/reject post. */
function closed(overrides: Partial<SuggestionThreadState>): SuggestionThreadState {
  return {
    resolved: true, isThreadAuthor: false, isReplyAuthor: false, mentionedMe: false,
    liveReplyCount: 1, replyMentionedMeFlags: [false], replyAuthorMeFlags: [false],
    iResolvedIt: false, ...overrides,
  };
}
const inbox = { status: CommentStatus.INBOX };
const doc = { role: DocRole.AUTHOR };

describe("computeSuggestionStatusUpdate — closing", () => {
  // Like resolving a comment yourself: your own action, nothing left to see.
  for (const action of ["accept", "reject"] as const) {
    for (const isThreadAuthor of [true, false]) {
      it(`archives when I ${action} ${isThreadAuthor ? "my own" : "someone else's"} suggestion`, () => {
        const s = closed({ isThreadAuthor, iResolvedIt: true, lastResolveAction: action, replyAuthorMeFlags: [true] });
        const target = computeSuggestionStatusUpdate(doc, inbox, 0, s);
        expect(target).toBe(CommentStatus.ARCHIVED);
        expect(suggestionShouldUnarchive({
          previousStatus: CommentStatus.INBOX, targetStatus: target!, hasNewReplies: true,
          wasResolved: false, isResolved: true, iResolvedIt: true, isRead: true,
        })).toBe(false);
      });
    }
  }

  it("keeps my suggestion in the Inbox when someone else rejects it", () => {
    const s = closed({ isThreadAuthor: true, lastResolveAction: "reject" });
    expect(computeSuggestionStatusUpdate(doc, inbox, 0, s) ?? CommentStatus.INBOX).toBe(CommentStatus.INBOX);
  });

  it("archives my suggestion when someone else accepts it without discussion", () => {
    const s = closed({ isThreadAuthor: true, lastResolveAction: "accept" });
    expect(computeSuggestionStatusUpdate(doc, inbox, 0, s)).toBe(CommentStatus.ARCHIVED);
  });

  it("leaves a muted suggestion muted even when I close it", () => {
    const s = closed({ iResolvedIt: true, lastResolveAction: "reject", replyAuthorMeFlags: [true] });
    expect(computeSuggestionStatusUpdate(doc, { status: CommentStatus.MUTED }, 0, s)).toBeUndefined();
  });
});

describe("strongerUserStatus", () => {
  it("prefers Muted over Archived over Inbox, in either order", () => {
    const { INBOX, ARCHIVED, MUTED } = CommentStatus;
    expect(strongerUserStatus(INBOX, ARCHIVED)).toBe(ARCHIVED);
    expect(strongerUserStatus(ARCHIVED, INBOX)).toBe(ARCHIVED);
    expect(strongerUserStatus(ARCHIVED, MUTED)).toBe(MUTED);
    expect(strongerUserStatus(MUTED, INBOX)).toBe(MUTED);
    expect(strongerUserStatus(INBOX, INBOX)).toBe(INBOX);
  });
});
