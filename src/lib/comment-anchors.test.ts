import { describe, it, expect } from "vitest";
import type { CommentThread } from "@/lib/google-drive";
import { applyCommentAnchor, withAnchorFields } from "./comment-anchors";

function thread(extra: Partial<CommentThread> = {}): CommentThread {
  return { id: "c1", author: "A", fromMe: false, content: "x", createdTime: "2026-01-01T00:00:00Z", resolved: false, replies: [], ...extra };
}

describe("applyCommentAnchor", () => {
  it("returns the thread unchanged without an anchor", () => {
    const t = thread();
    expect(applyCommentAnchor(t, undefined)).toBe(t);
  });

  it("lets the Docs API's deleted state win over the extension's", () => {
    const t = thread({ originalContentDeleted: false });
    expect(applyCommentAnchor(t, { originalContentDeleted: true }).originalContentDeleted).toBe(true);
  });

  it("keeps the thread's tab name when the API names none", () => {
    const t = thread({ tabName: "Tab 1" });
    expect(applyCommentAnchor(t, { originalContentDeleted: false }).tabName).toBe("Tab 1");
    expect(applyCommentAnchor(t, { originalContentDeleted: false, tabName: "Notes" }).tabName).toBe("Notes");
  });

  it("carries the anchor's current text, and none when the anchor is gone", () => {
    const t = thread();
    expect(applyCommentAnchor(t, { originalContentDeleted: false, currentText: "now" }).currentQuotedText).toBe("now");
    expect(applyCommentAnchor(t, { originalContentDeleted: true, currentText: "stale" }).currentQuotedText).toBeUndefined();
  });

  it("returns the same object when nothing changes", () => {
    const t = thread({ originalContentDeleted: false, tabName: "Notes" });
    expect(applyCommentAnchor(t, { originalContentDeleted: false, tabName: "Notes" })).toBe(t);
  });
});

describe("withAnchorFields", () => {
  it("restores fields an incoming entry lacks", () => {
    const prev = { c1: thread({ originalContentDeleted: true, tabName: "Tab 1" }) };
    const result = withAnchorFields(prev, { c1: thread({ content: "new" }) });
    expect(result.c1).toMatchObject({ content: "new", originalContentDeleted: true, tabName: "Tab 1" });
  });

  it("keeps incoming values and returns only incoming entries", () => {
    const prev = { c1: thread({ originalContentDeleted: true }), c2: thread({ id: "c2" }) };
    const result = withAnchorFields(prev, { c1: thread({ originalContentDeleted: false }) });
    expect(Object.keys(result)).toEqual(["c1"]);
    expect(result.c1.originalContentDeleted).toBe(false);
  });
});
