import { describe, it, expect, vi } from "vitest";

const { documentsGet } = vi.hoisted(() => ({ documentsGet: vi.fn() }));
vi.mock("@googleapis/docs", () => ({
  docs: vi.fn(() => ({ documents: { get: documentsGet } })),
}));

import { collectSuggestionIds, findSuggestionReplyIndex, parseSuggestionSummary, parseSuggestionThread } from "./docs-suggestion-threads";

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

describe("collectSuggestionIds", () => {
  it("finds IDs in lists, single fields and maps keyed by ID, on any element", () => {
    const tab = {
      body: { content: [
        { paragraph: {
          elements: [
            { textRun: { content: "a", suggestedInsertionIds: ["suggest.ins"], suggestedTextStyleChanges: { "suggest.bold": { textStyle: {} } } } },
            { inlineObjectElement: { inlineObjectId: "kix.img", suggestedDeletionIds: ["suggest.img"] } },
          ],
          suggestedParagraphStyleChanges: { "suggest.heading": {} },
        } },
        { table: { tableRows: [{ tableCells: [{ content: [{ paragraph: { elements: [{ person: { suggestedInsertionIds: ["suggest.chip"] } }] } }] }] }] } },
      ] },
      headers: { "kix.h": { content: [{ paragraph: { elements: [{ textRun: { content: "h", suggestedInsertionIds: ["suggest.header"] } }] } }] } },
      lists: { "kix.list": { suggestedInsertionId: "suggest.list" } },
      // Comment anchors aren't suggestions.
      commentAnchors: { "kix.anchor": { ranges: [] } },
    };
    const ids: string[] = [];
    collectSuggestionIds(tab, (id) => ids.push(id));
    expect(ids.sort()).toEqual([
      "suggest.bold", "suggest.chip", "suggest.header", "suggest.heading", "suggest.img", "suggest.ins", "suggest.list",
    ]);
  });
});

describe("parseSuggestionThread location", () => {
  const thread = (status: string) => ({
    suggestionId: "suggest.a", status, summaryText: "Add: “x”",
    headPost: { postId: "AAABdisco", createTime: "2026-01-01T00:00:00Z" },
  });

  it("marks an open suggestion missing from the document as having lost its text", () => {
    expect(parseSuggestionThread(thread("OPEN"), undefined, { inDocument: false })?.thread.originalContentDeleted).toBe(true);
    expect(parseSuggestionThread(thread("OPEN"), undefined, { inDocument: true })?.thread.originalContentDeleted).toBe(false);
  });

  it("doesn't mark a closed suggestion, which is out of the document by design", () => {
    expect(parseSuggestionThread(thread("ACCEPTED"), undefined, { inDocument: false })?.thread.originalContentDeleted).toBe(false);
  });

  it("names the tab when given one, and says nothing without a location", () => {
    expect(parseSuggestionThread(thread("OPEN"), undefined, { inDocument: true, tabName: "Notes" })?.thread.tabName).toBe("Notes");
    const bare = parseSuggestionThread(thread("OPEN"), undefined)?.thread;
    expect(bare?.originalContentDeleted).toBeUndefined();
    expect(bare?.tabName).toBeUndefined();
  });
});
