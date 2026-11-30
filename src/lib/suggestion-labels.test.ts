import { describe, it, expect } from "vitest";
import { gmailActionToSuggestionType } from "./suggestion-labels";

describe("gmailActionToSuggestionType", () => {
  it("maps Add to INSERT", () => {
    expect(gmailActionToSuggestionType("Add")).toBe("INSERT");
  });

  it("maps Delete to DELETE", () => {
    expect(gmailActionToSuggestionType("Delete")).toBe("DELETE");
  });

  it("maps Replace to EDIT", () => {
    expect(gmailActionToSuggestionType("Replace")).toBe("EDIT");
  });

  it("falls back to OTHER for unknown actions", () => {
    expect(gmailActionToSuggestionType("Unknown")).toBe("OTHER");
  });
});
