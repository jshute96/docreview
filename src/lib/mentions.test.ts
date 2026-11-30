import { describe, it, expect } from "vitest";
import { postMentionsEmail } from "./mentions";

describe("postMentionsEmail", () => {
  const html = (addr: string) => `@<a href="mailto:${addr}" target="_blank">${addr}</a> see this`;

  it("matches a mailto mention of the address, case-insensitively", () => {
    expect(postMentionsEmail(html("Me@Example.com"), null, "me@example.com")).toBe(true);
  });

  it("doesn't match an address that merely starts with the user's", () => {
    expect(postMentionsEmail(html("bob@b.com"), "@bob@b.com see this", "bob@b.co")).toBe(false);
  });

  it("falls back to @email in plain text, ignoring trailing punctuation", () => {
    expect(postMentionsEmail(null, "thoughts, @me@example.com?", "me@example.com")).toBe(true);
    expect(postMentionsEmail(null, "mail me@example.com", "me@example.com")).toBe(false);
  });
});
