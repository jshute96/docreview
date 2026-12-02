import { describe, it, expect } from "vitest";
import { docsCommentToRaw } from "./docs-api-comments";

// Shaped like the Docs API's comments[] for a Markdown file, as read on 2026-12-01.
const resolvedThread = {
  commentId: "AAACIWy6YQY",
  anchorId: "kix.jx7up11cv2d",
  status: "RESOLVED",
  plainTextQuote: "There&#39;s an optional",
  headPost: {
    postId: "AAACIWy6YQY",
    content: "comment that got resolved",
    contentHtml: "comment that got resolved",
    author: { displayName: "Owner", me: true },
    createTime: "2026-10-09T03:01:13.722Z",
    updateTime: "2026-10-09T03:01:19.690Z",
    commentAction: "NO_COMMENT_ACTION_CHANGE",
  },
  replies: [
    {
      postId: "AAACIWy6YQc",
      content: "with a reply first",
      contentHtml: "with a reply first",
      author: { displayName: "Reviewer" },
      createTime: "2026-10-09T03:01:17.770Z",
      updateTime: "2026-10-09T03:01:17.770Z",
      commentAction: "NO_COMMENT_ACTION_CHANGE",
    },
    {
      postId: "AAACIWy6YQg",
      author: { displayName: "Reviewer" },
      createTime: "2026-10-09T03:01:19.690Z",
      updateTime: "2026-10-09T03:01:19.690Z",
      commentAction: "RESOLVE",
    },
  ],
};

describe("docsCommentToRaw", () => {
  it("maps a thread with replies and a resolve to the Drive comment shape", () => {
    const raw = docsCommentToRaw(resolvedThread)!;
    expect(raw).toMatchObject({
      id: "AAACIWy6YQY",
      resolved: true,
      content: "comment that got resolved",
      createdTime: "2026-10-09T03:01:13.722Z",
      modifiedTime: "2026-10-09T03:01:19.690Z",
      author: { displayName: "Owner", me: true },
      quotedFileContent: { mimeType: "text/html", value: "There&#39;s an optional" },
    });
    expect(raw.replies!.map((r) => [r.id, r.action, r.content])).toEqual([
      ["AAACIWy6YQc", null, "with a reply first"],
      ["AAACIWy6YQg", "resolve", ""],
    ]);
  });

  it("reports an open thread as not resolved, and REOPEN as a reopen reply", () => {
    const raw = docsCommentToRaw({
      ...resolvedThread,
      status: "OPEN",
      replies: [{ ...resolvedThread.replies[1], commentAction: "REOPEN" }],
    })!;
    expect(raw.resolved).toBe(false);
    expect(raw.replies![0].action).toBe("reopen");
  });

  it("finds mentions of the user in the post HTML, and keeps the assignee", () => {
    const raw = docsCommentToRaw({
      commentId: "c1",
      status: "OPEN",
      headPost: {
        postId: "c1",
        content: "Can I assign to @me@example.com",
        contentHtml: 'Can I assign to @<a href="mailto:me@example.com">me@example.com</a>',
        assigneeEmail: "me@example.com",
        createTime: "2026-10-09T03:18:58.406Z",
      },
      replies: [{ postId: "r1", content: "plain", contentHtml: "plain", createTime: "2026-10-09T03:19:00.000Z" }],
    }, "me@example.com")!;
    expect(raw.mentionedEmailAddresses).toEqual(["me@example.com"]);
    expect(raw.assigneeEmailAddress).toBe("me@example.com");
    expect(raw.replies![0].mentionedEmailAddresses).toEqual([]);
    expect(raw.modifiedTime).toBe("2026-10-09T03:19:00.000Z");
  });

  it("leaves out deleted replies, and threads with no head post or a deleted one", () => {
    const raw = docsCommentToRaw({
      ...resolvedThread,
      replies: [{ ...resolvedThread.replies[0], deleted: true }],
    })!;
    expect(raw.replies).toEqual([]);
    expect(docsCommentToRaw({ commentId: "c2" })).toBeNull();
    expect(docsCommentToRaw({ ...resolvedThread, headPost: { ...resolvedThread.headPost, deleted: true } })).toBeNull();
  });
});
