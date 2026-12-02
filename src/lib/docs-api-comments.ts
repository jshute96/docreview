// Comment threads from the Docs API, for Markdown files.
//
// Markdown files (`text/markdown`) open in the Docs editor, but the comments
// made there are kept apart from Drive's comments API: `comments.list` doesn't
// return them, and `comments.get` gives 404 for their IDs. The Docs API's
// `documents.get` (with `commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED`) does
// return them, in a top-level `comments[]` list with each thread's head post,
// replies, status and quoted text.
//
// This module reads that list and converts each thread to the raw Drive
// comment shape, so sync and the thread panel parse it with the same code as
// Drive comments. Writes aren't possible: `documents.batchUpdate` rejects every
// request on a Markdown file, so docreview shows these threads read-only.
//
// Unlike Drive, the Docs API leaves deleted comments and replies out instead of
// returning tombstones. Read positions are counted in reply slots, so deleting
// a reply on a Markdown file can shift them (see src/lib/read-state.ts).
//
// See docs/comment-tracking.md ("Markdown files").

import { docs as createDocs, type docs_v1 } from "@googleapis/docs";
import type { OAuth2Client } from "google-auth-library";
import type { RawDriveComment } from "@/lib/google-drive";
import { postMentionsEmail } from "@/lib/mentions";
import { logInfo } from "@/lib/log";
import { withProgressLogging } from "@/lib/promise-utils";

const POST_FIELDS = "postId,author(displayName,me),content,contentHtml,createTime,updateTime,deleted,assigneeEmail,commentAction";

/** `fields` mask for `documents.get` selecting the comment threads, with each
 *  thread's `anchorId` for the anchor state (`commentAnchorInfo`). */
export const COMMENT_THREAD_FIELDS =
  `comments(commentId,anchorId,status,plainTextQuote,headPost(${POST_FIELDS}),replies(${POST_FIELDS}))`;

/** Docs API `commentAction` values, as Drive's reply `action`. */
const ACTION_OF: Record<string, string | undefined> = {
  RESOLVE: "resolve",
  REOPEN: "reopen",
};

/** Drive lists the mentioned addresses on each post. The Docs API has them
 *  only as `mailto:` links in the post's HTML, so check for the user's own. */
function mentions(p: docs_v1.Schema$Post, emailLower: string | undefined): string[] {
  return emailLower && postMentionsEmail(p.contentHtml, p.content, emailLower) ? [emailLower] : [];
}

/**
 * Convert one Docs API comment thread to the raw Drive comment shape. Returns
 * null for a thread with no ID or head post, or whose head post is deleted
 * (deleting the head post deletes the thread, as on Drive).
 *
 * - `resolved` comes from the thread's `status`.
 * - `modifiedTime` is the latest create or update time of any post, the way
 *   Drive's comment `modifiedTime` moves with each reply.
 * - `plainTextQuote` is HTML-escaped (`There&#39;s`), like Drive's
 *   `quotedFileContent` value, so it is passed on as `text/html`.
 */
export function docsCommentToRaw(t: docs_v1.Schema$CommentThread, emailLower?: string): RawDriveComment | null {
  const head = t.headPost;
  if (!t.commentId || !head || head.deleted === true) return null;
  const replies = (t.replies ?? []).filter((r) => r.deleted !== true);
  const times = [head, ...replies]
    .flatMap((p) => [p.createTime, p.updateTime])
    .filter((s): s is string => !!s && !isNaN(Date.parse(s)));
  const modifiedTime = times.length > 0
    ? new Date(Math.max(...times.map((s) => Date.parse(s)))).toISOString()
    : head.createTime;
  return {
    id: t.commentId,
    resolved: t.status === "RESOLVED",
    content: head.content ?? "",
    htmlContent: head.contentHtml,
    ...(t.plainTextQuote ? { quotedFileContent: { mimeType: "text/html", value: t.plainTextQuote } } : {}),
    createdTime: head.createTime,
    modifiedTime,
    author: head.author,
    assigneeEmailAddress: head.assigneeEmail,
    mentionedEmailAddresses: mentions(head, emailLower),
    replies: replies.map((r) => ({
      id: r.postId,
      content: r.content ?? "",
      htmlContent: r.contentHtml,
      createdTime: r.createTime,
      action: ACTION_OF[r.commentAction ?? ""] ?? null,
      author: r.author,
      assigneeEmailAddress: r.assigneeEmail,
      mentionedEmailAddresses: mentions(r, emailLower),
    })),
  };
}

/**
 * Read every comment thread of a doc from the Docs API, open and resolved, as
 * raw Drive comments. Errors are thrown as they come (403, 404 and the rest),
 * for the caller to handle like a failed `comments.list`. `label` says in the
 * log what the read is for.
 */
export async function listDocsApiComments(
  auth: OAuth2Client,
  googleDocId: string,
  emailLower: string | undefined,
  label: string,
): Promise<RawDriveComment[]> {
  const docs = createDocs({ version: "v1", auth });
  const t0 = Date.now();
  const res = await withProgressLogging(
    docs.documents.get({
      documentId: googleDocId,
      // The comment list needs COMMENTS_VIEW_MODE_INCLUDED, which in turn is
      // refused unless suggestions are shown inline and tab content is asked
      // for. The field mask leaves the tab content out of the response.
      includeTabsContent: true,
      suggestionsViewMode: "SUGGESTIONS_INLINE",
      commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED",
      fields: COMMENT_THREAD_FIELDS,
    }),
    `[Docs] documents.get ${googleDocId} (comments, ${label})`,
  );
  const raws = docsCommentsToRaw(res.data.comments, emailLower);
  logInfo(`[Docs] documents.get ${googleDocId} (comments, ${label}) → ${raws.length} threads (${Date.now() - t0}ms)`);
  return raws;
}

/** Convert a Docs API `comments[]` list, leaving out threads that can't be shown. */
export function docsCommentsToRaw(
  comments: docs_v1.Schema$CommentThread[] | undefined,
  emailLower: string | undefined,
): RawDriveComment[] {
  return (comments ?? [])
    .map((t) => docsCommentToRaw(t, emailLower))
    .filter((c): c is RawDriveComment => c !== null);
}
