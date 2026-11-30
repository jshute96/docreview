import { describe, it, expect } from "vitest";
import { suggestionLabelToType } from "./suggestion-labels";

describe("suggestionLabelToType", () => {
  it("maps Add to INSERT", () => {
    expect(suggestionLabelToType("Add")).toBe("INSERT");
  });

  it("maps Delete to DELETE", () => {
    expect(suggestionLabelToType("Delete")).toBe("DELETE");
  });

  it("maps Replace to EDIT", () => {
    expect(suggestionLabelToType("Replace")).toBe("EDIT");
  });

  it("falls back to OTHER for unknown actions", () => {
    expect(suggestionLabelToType("Unknown")).toBe("OTHER");
  });
});
