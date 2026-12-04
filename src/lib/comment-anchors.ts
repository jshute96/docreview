import type { CommentAnchorInfo, CommentThread, ThreadMap } from "@/lib/google-drive";

/**
 * A comment thread with the Docs API's anchor state laid over it.
 *
 * The Docs API reports whether a comment's anchored text was deleted and which
 * tab it's in (`commentAnchors` from /content and /refresh, comments on Docs
 * and Markdown files), and the text the anchor covers now (`currentQuotedText`). It names a
 * tab only in multi-tab docs, so without one the thread keeps its own.
 * (Suggestion threads carry these fields themselves. On Sheets and Slides they
 * come from the browser extension, merged into the thread map.)
 *
 * Returns `thread` itself when nothing changes, so memoized rows keep identity.
 */
export function applyCommentAnchor(thread: CommentThread, anchor: CommentAnchorInfo | undefined): CommentThread {
  if (!anchor) return thread;
  const tabName = anchor.tabName ?? thread.tabName;
  const currentQuotedText = anchor.originalContentDeleted ? undefined : anchor.currentText;
  if (
    thread.originalContentDeleted === anchor.originalContentDeleted &&
    thread.tabName === tabName &&
    thread.currentQuotedText === currentQuotedText
  ) return thread;
  return { ...thread, originalContentDeleted: anchor.originalContentDeleted, tabName, currentQuotedText };
}

/**
 * The `incoming` thread entries, with the anchor fields (`originalContentDeleted`,
 * `tabName`) copied over from `prev` where an incoming entry lacks them. Drive
 * thread data never carries these fields: in the thread map they come from the
 * extension (Sheets, Slides) or a row passing back the Docs API's anchor state,
 * so a reload of the Drive threads must not wipe them.
 */
export function withAnchorFields(prev: ThreadMap, incoming: ThreadMap): ThreadMap {
  const result: ThreadMap = { ...incoming };
  for (const [id, next] of Object.entries(incoming)) {
    const p = prev[id];
    if (!p) continue;
    const restore: Partial<CommentThread> = {};
    if (p.originalContentDeleted !== undefined && next.originalContentDeleted === undefined) restore.originalContentDeleted = p.originalContentDeleted;
    if (p.tabName && !next.tabName) restore.tabName = p.tabName;
    if (Object.keys(restore).length > 0) result[id] = { ...next, ...restore };
  }
  return result;
}
