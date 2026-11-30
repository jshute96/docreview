import { describe, it, expect, vi } from "vitest";

const { documentsGet } = vi.hoisted(() => ({ documentsGet: vi.fn() }));
vi.mock("@googleapis/docs", () => ({
  docs: vi.fn(() => ({ documents: { get: documentsGet } })),
}));

import { findSuggestionReplyIndex } from "./docs-suggestion-threads";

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
