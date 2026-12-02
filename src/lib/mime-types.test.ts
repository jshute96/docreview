import { describe, it, expect } from "vitest";
import { normalizeMimeType, SUPPORTED_MIME_TYPES, commentsFromDocsApi, GoogleMimeType } from "./mime-types";

describe("Markdown MIME type alias", () => {
  it("records text/x-markdown as text/markdown, and leaves other types as they are", () => {
    expect(normalizeMimeType("text/x-markdown")).toBe(GoogleMimeType.Markdown);
    expect(normalizeMimeType(GoogleMimeType.Markdown)).toBe(GoogleMimeType.Markdown);
    expect(normalizeMimeType(GoogleMimeType.Doc)).toBe(GoogleMimeType.Doc);
    expect(normalizeMimeType("text/plain")).toBe("text/plain");
    expect(normalizeMimeType(null)).toBeNull();
  });

  it("accepts the alias as a supported type, and reads its comments from the Docs API", () => {
    expect(SUPPORTED_MIME_TYPES.has("text/x-markdown")).toBe(true);
    expect(SUPPORTED_MIME_TYPES.has("text/plain")).toBe(false);
    expect(commentsFromDocsApi("text/x-markdown")).toBe(true);
    expect(commentsFromDocsApi(GoogleMimeType.Doc)).toBe(false);
  });
});
