import { describe, it, expect, vi } from "vitest";

const { documentsGet } = vi.hoisted(() => ({ documentsGet: vi.fn() }));
vi.mock("@googleapis/docs", () => ({
  docs: vi.fn(() => ({ documents: { get: documentsGet } })),
}));

import { findSuggestionReplyIndex, parseSuggestionSummary } from "./docs-suggestion-threads";

const auth = {} as Parameters<typeof findSuggestionReplyIndex>[0];

describe("findSuggestionReplyIndex", () => {
  it("sends the view modes the Docs API requires with COMMENTS_VIEW_MODE_INCLUDED", async () => {
    documentsGet.mockResolvedValue({ data: { suggestions: [] } });

    await findSuggestionReplyIndex(auth, "doc1", "suggest.a", "doco.r1");

    // Without SUGGESTIONS_INLINE and tab content the request is a 400.
    expect(documentsGet.mock.calls[0][0]).toMatchObject({
      documentId: "doc1",
      commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED",
      suggestionsViewMode: "SUGGESTIONS_INLINE",
      includeTabsContent: true,
    });
  });

  it("returns the reply's position in its suggestion's thread, or null", async () => {
    documentsGet.mockResolvedValue({ data: { suggestions: [
      { suggestionId: "suggest.b", replies: [{ postId: "doco.r1" }] },
      { suggestionId: "suggest.a", replies: [{ postId: "doco.r0" }, { postId: "doco.r1" }] },
    ] } });

    expect(await findSuggestionReplyIndex(auth, "doc1", "suggest.a", "doco.r1")).toBe(1);
    expect(await findSuggestionReplyIndex(auth, "doc1", "suggest.a", "doco.gone")).toBeNull();
    expect(await findSuggestionReplyIndex(auth, "doc1", "suggest.none", "doco.r1")).toBeNull();
  });
});

describe("parseSuggestionSummary", () => {
  // Summaries as the Docs API returned them for a real doc.
  it("parses add, delete and replace", () => {
    expect(parseSuggestionSummary("Add: “Sugest suggset Wej kweg”"))
      .toEqual({ type: "INSERT", content: { insertedText: "Sugest suggset Wej kweg", deletedText: "" } });
    expect(parseSuggestionSummary("Replace: “t” with “sb”"))
      .toEqual({ type: "EDIT", content: { deletedText: "t", insertedText: "sb" } });
    // An insertion later deleted within the same suggestion: Google reports the
    // net effect, where assembling the inline runs read it as an edit.
    expect(parseSuggestionSummary("Delete: “xabcxxx”"))
      .toEqual({ type: "DELETE", content: { insertedText: "", deletedText: "xabcxxx" } });
  });

  it("keeps Google's truncation of long text", () => {
    const summary = "Add: “suggestion with some line1 line2 line3 line4 newlines in it, and a google.com link, and an Jeff Shut…”";
    expect(parseSuggestionSummary(summary).content.insertedText).toMatch(/Jeff Shut…$/);
  });

  it("treats a non-text summary as OTHER with the summary as its description", () => {
    expect(parseSuggestionSummary("Format: bold, font"))
      .toEqual({ type: "OTHER", content: { insertedText: "", deletedText: "", description: "Format: bold, font" } });
  });
});
