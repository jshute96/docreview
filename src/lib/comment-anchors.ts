import type { CommentAnchorInfo, CommentThread, ThreadMap } from "@/lib/google-drive";

/**
 * A comment thread with the Docs API's anchor state laid over it.
 *
 * Two sources report whether a thread's anchored text was deleted and which tab
 * it's in: the Docs API (`commentAnchors` from /content and /refresh, comments
 * on Docs only) and the browser extension (comments and suggestions in an open
 * doc tab, merged into the thread map). For comments the API wins, so the result
 * doesn't depend on which answer arrived last. The API names a tab only in
 * multi-tab docs, so without one the thread keeps its own (the extension's).
 * The API also gives the text the anchor covers now (`currentQuotedText`).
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
 * extension, so a reload of the Drive threads must not wipe them.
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
