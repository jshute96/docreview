"use client";

import { useState, useRef, useEffect, useMemo } from "react";
import { toast } from "sonner";
import { CommentStatus, CommentType, SuggestionType, type Comment } from "@prisma/client";
import type { CommentThread, ThreadMap, SuggestionContent } from "@/lib/google-drive";
import { Button } from "@/components/ui/button";
import { CommentThreadPanel, type DirtyKind } from "@/components/comment-thread-panel";
import { highlightText } from "@/lib/highlight";
import { deletedContentWarning } from "@/lib/deleted-content-warning";
import { FriendlyDate } from "@/components/friendly-date";
import { StarButton } from "@/components/star-button";
import { Badge } from "@/components/badge";
import { broadcastChange } from "@/lib/cross-tab";
import { apiFetch, generateContextId, isAuthError, THREAD_LOAD_MESSAGES } from "@/lib/api-fetch";
import { navigateToComment, supportsCommentNavigation, getCommentFromDoc } from "@/lib/bridge-to-extension";
import { docTarget } from "@/lib/tab-targets";
import {
  isThreadRead,
  liveThreadReplies,
  replyDeletedFlags,
  slotBoundaryFor,
  totalMessageCount,
  unreadMessageCount,
} from "@/lib/read-state";

interface CommentRowProps {
  comment: Comment;
  docId: string;
  driveUrl: string;
  content?: string;
  suggestionContent?: SuggestionContent;
  initialThread?: CommentThread;
  onUpdate: (updated: Comment) => void;
  /** Called when the comment no longer exists (its thread was deleted in Drive). */
  onDelete?: (commentId: string) => void;
  onThreadUpdate?: (googleCommentId: string, thread: CommentThread) => void;
  isExiting?: boolean;
  searchFilter?: string;
  documentText?: string;
  expandSignal?: number;
  expandUnreadSignal?: number;
  collapseSignal?: number;
  isSelected?: boolean;
  onSelectInDoc?: () => void;
  /** Suggestion routes return fresh display content alongside the thread. */
  onSuggestionContentUpdate?: (content: Record<string, SuggestionContent>) => void;
  userName?: string;
  emptyMessage?: string;
  /** Whether the user can edit the doc, from Drive's `canEdit` capability;
   *  undefined when not known yet. Gates Accept/Reject on suggestions. */
  canEdit?: boolean;
  /** Set when no thread on this doc can be changed from docreview (Markdown
   *  files): the panel has no reply box or write actions and shows this text. */
  readOnlyReason?: string;
  /** Whether to ask the browser extension for the thread's deleted state and
   *  tab after loading it (Sheets and Slides; see threadStateFromExtension). */
  threadStateFromExtension?: boolean;
}

function splitContent(raw: string): { author: string | null; text: string } {
  const sep = raw.indexOf(": ");
  if (sep === -1) return { author: null, text: raw };
  return { author: raw.slice(0, sep), text: raw.slice(sep + 2) };
}

export function CommentRow({ comment, docId, driveUrl, content, suggestionContent, initialThread, onUpdate, onDelete, onThreadUpdate, isExiting, searchFilter, documentText, expandSignal, expandUnreadSignal, collapseSignal, isSelected, onSelectInDoc, onSuggestionContentUpdate, userName, emptyMessage, canEdit, readOnlyReason, threadStateFromExtension }: CommentRowProps) {
  const isSuggestion = comment.type === CommentType.SUGGESTION;
  // A suggestion the Docs API has linked (it has its suggest.xxx ID): replies,
  // edits, accept and reject go through Docreview's routes like a comment's. A
  // row only a Gmail notification has seen so far can still be loaded and
  // refreshed (by disco ID — the refresh links it), but not written to yet.
  const isDocsSuggestion = isSuggestion && !!comment.googleSuggestionId;
  // Whether the user can reply to, resolve or edit this thread from docreview.
  const writable = !readOnlyReason && (!isSuggestion || isDocsSuggestion);
  const currentModifiedMs = comment.driveModifiedAt
    ? new Date(comment.driveModifiedAt).getTime()
    : 0;

  const [loading, setLoading] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [expanded, setExpanded] = useState(false);
  // Whether the panel shows every read message, or folds a long read run away.
  // Reset on each expand, so re-opening a row re-hides them.
  const [showReadMessages, setShowReadMessages] = useState(false);
  // Bumped on each expand. The panel decides what to fold once per open, so a
  // reply or a read-point change while the thread is on screen can't fold
  // messages away under the reader.
  const [expandId, setExpandId] = useState(0);
  const [hasBeenExpanded, setHasBeenExpanded] = useState(false);
  const [threads, setThreadsState] = useState<CommentThread[]>(initialThread ? [initialThread] : []);
  // Mirrors `threads` so an async handler that refreshes mid-flight can read the
  // replies it just fetched instead of the ones captured in its closure. Updated
  // here rather than in an effect, so it's current the moment the setter returns
  // rather than whenever React next re-renders.
  const threadsRef = useRef<CommentThread[]>(threads);
  function setThreads(next: CommentThread[] | ((prev: CommentThread[]) => CommentThread[])) {
    threadsRef.current = typeof next === "function" ? next(threadsRef.current) : next;
    setThreadsState(threadsRef.current);
  }
  const [loadingThreads, setLoadingThreads] = useState(false);
  // Set when the thread fetch failed (expired auth, network, 5xx). Without it
  // the panel would fall through to "Comment thread not available", which is
  // wrong — the comments exist, we just couldn't load them.
  const [threadLoadError, setThreadLoadError] = useState<string | null>(null);
  const [refreshingThread, setRefreshingThread] = useState(false);
  const [hasDirtyReply, setHasDirtyReply] = useState(false);
  // Which control holds the unsaved text, so the blocked-close toast can say
  // what to clear (an unsent reply vs an open edit).
  const [dirtyKind, setDirtyKind] = useState<DirtyKind>("reply");
  // Epoch ms of driveModifiedAt at the time threads were last fetched
  const fetchedModifiedMs = useRef<number | null>(initialThread ? currentModifiedMs : null);

  // Refs for auto-scroll when the comment is selected from the Google Doc tab
  const rowRef = useRef<HTMLTableRowElement>(null);
  const buttonsRowRef = useRef<HTMLDivElement>(null);
  // Suppresses auto-scroll briefly after we initiate a selection from docreview.
  // Without this, clicking a row here sends selectComment to the doc, the doc
  // selects it and echoes commentSelection back, which would scroll the page
  // to the row the user just clicked — jarring since it's already visible.
  const suppressScrollRef = useRef(false);

  // Auto-scroll when this comment becomes selected from the doc. Positions the
  // buttons row (if expanded) or the comment row (if collapsed) at ~80% of
  // viewport height so the user sees the reply area plus as much thread above
  // as possible.
  const prevSelectedRef = useRef(false);
  useEffect(() => {
    const wasSelected = prevSelectedRef.current;
    prevSelectedRef.current = !!isSelected;
    if (!isSelected || wasSelected || suppressScrollRef.current) return;
    requestAnimationFrame(() => {
      const el = (expanded && buttonsRowRef.current) ? buttonsRowRef.current : rowRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const target = window.innerHeight * 0.8;
      const delta = rect.bottom - target;
      // Only scroll if the element bottom isn't already near the target
      if (Math.abs(delta) > 40) {
        window.scrollBy({ top: delta, behavior: "smooth" });
      }
    });
  }, [isSelected, expanded]);

  // Sync threads state when parent re-fetches threadMap (e.g., global refresh)
  useEffect(() => {
    if (!initialThread) return;
    setThreads([initialThread]);
    setThreadLoadError(null);
    const modMs = initialThread.modifiedTime
      ? new Date(initialThread.modifiedTime).getTime()
      : currentModifiedMs;
    fetchedModifiedMs.current = modMs;
  }, [initialThread]); // eslint-disable-line react-hooks/exhaustive-deps

  // Read state is derived from how many of the thread's messages have been read
  // (see src/lib/read-state.ts). These two ask the whole-thread question, for
  // the footer button and the Unread column; the expanded thread's per-message
  // controls work with the raw count instead.
  const isRead = isThreadRead(comment);
  const unreadCount = unreadMessageCount(comment);
  const messageTotal = totalMessageCount(comment.replyCount);
  // A lone message that's been read is worth no ink at all — "/ 1" would be
  // noise on every one-line comment.
  const showMessageTotal = messageTotal > 1 || unreadCount > 0;

  // The thread/suggestion API identifier — googleCommentId for comments, googleSuggestionId
  // for suggestions. Suggestions known only from a Gmail notification have only
  // googleCommentId (disco ID).
  const threadId = (isSuggestion ? (comment.googleSuggestionId ?? comment.googleCommentId) : comment.googleCommentId) ?? "";
  const hasDiscoLink = !!comment.googleCommentId;
  const openLabel = hasDiscoLink ? "Open" : "Open doc";
  const openTitle = hasDiscoLink ? "Open the document at this comment" : "Open the document";

  function commentUrl() {
    const url = new URL(driveUrl);
    // Only add disco= when we have a real Drive comment ID (AAA* or doco.* format).
    // Suggestion IDs (suggest.*) don't work with disco=.
    if (comment.googleCommentId) {
      url.searchParams.set("disco", comment.googleCommentId);
    }
    return url.toString();
  }

  // Extract the Google Doc ID from the Drive URL for tab tracking.
  // The internal docId (Prisma) isn't in the Google Docs URL, but the
  // Google Doc ID (from the /d/XXXXX/ path segment) is.
  const googleDocId = driveUrl.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1] ?? docId;

  // If the extension supports in-page navigation, intercept "Open" clicks
  // to navigate without reloading the Google Docs tab. When there's no disco
  // ID (some suggestions), we still use the extension to reuse the same tab
  // rather than opening a new one.
  function handleOpenClick(e: React.MouseEvent<HTMLAnchorElement>) {
    if (!supportsCommentNavigation()) return;
    e.preventDefault();
    navigateToComment(googleDocId, comment.googleCommentId ?? "", driveUrl, comment.resolved);
  }

  // Preserve the anchor fields (originalContentDeleted, tabName, currentQuotedText) from the previous
  // thread state when replacing it with Drive API data, which doesn't carry them.
  // They come from the Docs API (laid over initialThread by DocDetail), or from
  // the extension on Sheets and Slides.
  function preserveAnchorFields(prev: CommentThread[], next: CommentThread[]): CommentThread[] {
    if (next.length === 0 || !prev[0]) return next;
    const p = prev[0];
    const restore: Partial<CommentThread> = {};
    if (p.originalContentDeleted !== undefined && next[0].originalContentDeleted === undefined) restore.originalContentDeleted = p.originalContentDeleted;
    if (p.tabName && !next[0].tabName) restore.tabName = p.tabName;
    if (p.currentQuotedText !== undefined && next[0].currentQuotedText === undefined) restore.currentQuotedText = p.currentQuotedText;
    if (Object.keys(restore).length > 0) return [{ ...next[0], ...restore }, ...next.slice(1)];
    return next;
  }

  function applyThreadUpdate(data: { threads: ThreadMap; comment: Comment; suggestionContent?: Record<string, SuggestionContent> }) {
    const threadList = Object.values(data.threads);
    if (data.suggestionContent) onSuggestionContentUpdate?.(data.suggestionContent);
    setThreads(prev => preserveAnchorFields(prev, threadList));
    if (onThreadUpdate && threadList.length > 0) {
      onThreadUpdate(threadId, threadList[0]);
    }
    onUpdate(data.comment);
    fetchedModifiedMs.current = data.comment.driveModifiedAt
      ? new Date(data.comment.driveModifiedAt).getTime()
      : 0;
  }

  // TODO: consider AbortController to cancel in-flight requests on unmount
  async function fetchThread() {
    setLoadingThreads(true);
    try {
      const res = await apiFetch(`/api/docs/${docId}/threads?commentId=${threadId}`);
      if (!res.ok) throw new Error("Failed");
      const data = await res.json();
      const threadList: CommentThread[] = Object.values(data.threads);
      // The GET route answers 200 with an empty map for Drive 403/404 (see
      // threads/route.ts). Those are answers, not failures — say what Drive
      // told us rather than leaving the panel with the generic empty message.
      if (threadList.length === 0) {
        setThreadLoadError(data.forbidden ? THREAD_LOAD_MESSAGES.forbidden : isSuggestion ? THREAD_LOAD_MESSAGES.suggestionDeleted : THREAD_LOAD_MESSAGES.deleted);
      } else {
        setThreadLoadError(null);
      }
      setThreads(prev => preserveAnchorFields(prev, threadList));
      if (onThreadUpdate && threadList.length > 0) {
        onThreadUpdate(threadId, threadList[0]);
      }
      if (data.suggestionContent) onSuggestionContentUpdate?.(data.suggestionContent);
      fetchedModifiedMs.current = currentModifiedMs;
      // On a Sheet or Slides file, check the extension for fields Drive API doesn't provide
      if (threadStateFromExtension && comment.googleCommentId) {
        mergeCommentInfo(await getCommentFromDoc(googleDocId, comment.googleCommentId));
      }
    } catch (err) {
      if (isAuthError(err)) {
        setThreadLoadError(THREAD_LOAD_MESSAGES.authExpired);
      } else {
        setThreadLoadError(THREAD_LOAD_MESSAGES.failed);
        toast.error("Failed to load comment thread");
      }
    } finally {
      setLoadingThreads(false);
    }
  }

  /** Syncs a suggestion row that has no suggestion ID yet (POST), which links
   *  it if the doc's suggestion threads are readable. Quiet where a plain read
   *  would be: a doc whose suggestions can't be read just says so in the panel. */
  async function linkSuggestionThread() {
    setLoadingThreads(true);
    const contextId = generateContextId();
    try {
      const res = await apiFetch(`/api/docs/${docId}/threads?commentId=${threadId}`, { method: "POST", contextId });
      if (res.status === 403) {
        setThreadLoadError(THREAD_LOAD_MESSAGES.forbidden);
        return;
      }
      if (!res.ok) throw new Error("Failed");
      const data = await res.json();
      applyThreadUpdate(data);
      setThreadLoadError(Object.keys(data.threads).length === 0 ? THREAD_LOAD_MESSAGES.suggestionDeleted : null);
      broadcastChange({ type: "comments", docId, googleCommentId: threadId, commentType: comment.type }, contextId);
    } catch (err) {
      if (isAuthError(err)) {
        setThreadLoadError(THREAD_LOAD_MESSAGES.authExpired);
      } else {
        setThreadLoadError(THREAD_LOAD_MESSAGES.failed);
        toast.error("Failed to load suggestion thread");
      }
    } finally {
      setLoadingThreads(false);
    }
  }

  // Merge extension comment info (originalContentDeleted, tabName) into thread state.
  function mergeCommentInfo(ci: Awaited<ReturnType<typeof getCommentFromDoc>>) {
    if (!ci) return;
    setThreads(prev => {
      if (!prev[0]) return prev;
      const orphaned = ci.originalContentDeleted; // false = checked & not deleted, true = deleted
      const tabName = ci.tabName || undefined;
      if (prev[0].originalContentDeleted === orphaned &&
          prev[0].tabName === tabName) return prev;
      return [{ ...prev[0], originalContentDeleted: orphaned, tabName }, ...prev.slice(1)];
    });
  }

  /** Returns whether the sync actually landed, so a caller that syncs as a
   *  precondition can skip its own follow-up complaint — this one already
   *  toasted the failure. */
  async function refreshThread(): Promise<boolean> {
    setRefreshingThread(true);
    const contextId = generateContextId();
    try {
      const res = await apiFetch(
        `/api/docs/${docId}/threads?commentId=${threadId}`,
        { method: "POST", contextId }
      );
      if (isSuggestion && res.status === 403) {
        // The doc's suggestion threads can't be read: say so in the panel.
        setThreadLoadError(THREAD_LOAD_MESSAGES.forbidden);
        return false;
      }
      if (!res.ok) throw new Error("Failed");
      const data = await res.json();
      applyThreadUpdate(data);
      // A suggestion missing from the doc's thread list was withdrawn; say so
      // rather than leaving a "click Refresh to load it" footer that can't clear.
      setThreadLoadError(isSuggestion && Object.keys(data.threads).length === 0 ? THREAD_LOAD_MESSAGES.suggestionDeleted : null);
      broadcastChange({ type: "comments", docId, googleCommentId: threadId, commentType: comment.type }, contextId);
      // After Drive thread refresh, check the extension for fields it provides
      // on a Sheet or Slides file (originalContentDeleted, tabName — Drive API doesn't have these)
      if (threadStateFromExtension && comment.googleCommentId) {
        mergeCommentInfo(await getCommentFromDoc(googleDocId, comment.googleCommentId));
      }
      return true;
    } catch (err) {
      if (!isAuthError(err)) toast.error("Failed to refresh comment");
      return false;
    } finally {
      setRefreshingThread(false);
    }
  }

  // Cheap background check: ask Drive for modifiedTime only, full refresh if changed.
  // Only called for comments (not suggestions) — threadId is always a googleCommentId here.
  async function backgroundCheck() {
    const contextId = generateContextId();
    try {
      const res = await apiFetch(
        `/api/docs/${docId}/threads?commentId=${threadId}&checkOnly=true`,
        { contextId }
      );
      if (!res.ok) return;
      const data = await res.json();
      const driveMs = data.modifiedTime ? new Date(data.modifiedTime).getTime() : 0;
      if (driveMs !== fetchedModifiedMs.current) {
        // Drive has newer data — do a full silent refresh
        const refreshRes = await apiFetch(
          `/api/docs/${docId}/threads?commentId=${threadId}`,
          { method: "POST", contextId }
        );
        if (!refreshRes.ok) return;
        applyThreadUpdate(await refreshRes.json());
        broadcastChange({ type: "comments", docId, googleCommentId: threadId, commentType: comment.type }, contextId);
      }
    } catch {
      // Silent — background check
    }
  }

  // Auto-refetch when driveModifiedAt changes while expanded (e.g., after page Refresh)
  useEffect(() => {
    if (!expanded || isSuggestion) return;
    if (fetchedModifiedMs.current === null) return; // initial fetch handled by handleRowClick
    if (fetchedModifiedMs.current === currentModifiedMs) return;
    fetchThread();
  }, [expanded, currentModifiedMs]); // eslint-disable-line react-hooks/exhaustive-deps

  // Expand All — just set UI state; thread data is already pre-fetched.
  // "All" means all the way: read messages are shown too, not folded away.
  useEffect(() => {
    if (!expandSignal) return;
    // Unfolds a thread that was already open too — "all the way" has to mean
    // the same thing whether or not the row was expanded already.
    setShowReadMessages(true);
    if (expanded) return;
    setHasBeenExpanded(true);
    setExpandId((n) => n + 1);
    setExpanded(true);
  }, [expandSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  // Expand All Unread — only expand if this comment is unread
  useEffect(() => {
    if (!expandUnreadSignal || expanded || isRead) return;
    setHasBeenExpanded(true);
    setShowReadMessages(false);
    setExpandId((n) => n + 1);
    setExpanded(true);
  }, [expandUnreadSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!collapseSignal || !expanded || hasDirtyReply) return;
    setExpanded(false);
  }, [collapseSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  // Wrap onSelectInDoc to suppress the auto-scroll that would fire when the
  // doc echoes the selection back. Used by both handleRowClick and the thread
  // panel's click handler.
  function doSelectInDoc() {
    if (!onSelectInDoc) return;
    suppressScrollRef.current = true;
    setTimeout(() => { suppressScrollRef.current = false; }, 2000);
    onSelectInDoc();
  }

  function handleRowClick() {
    doSelectInDoc();
    if (!expanded) {
      if (!isSuggestion) {
        if (fetchedModifiedMs.current === null || fetchedModifiedMs.current !== currentModifiedMs) {
          // First open, or stale from a page Refresh — full fetch
          fetchThread();
        } else {
          // Re-open with locally-fresh data — background check against Drive
          backgroundCheck();
        }
      } else if (!isDocsSuggestion) {
        // Known only by disco ID (a Gmail notification inserted it): sync it
        // rather than just reading it, so the row is linked to its suggestion
        // and gets Reply/Accept/Reject.
        void linkSuggestionThread();
      } else if (threads.length === 0 || !threads[0].createdTime) {
        // Suggestion threads normally arrive with the page's /content fetch;
        // fetch this one if that hadn't brought it (a row created since).
        fetchThread();
      }
      setHasBeenExpanded(true);
      setShowReadMessages(false);
      setExpandId((n) => n + 1);
      setExpanded(true);
    } else {
      if (hasDirtyReply) {
        toast.error(dirtyKind === "edit"
          ? "Save or cancel your edit before closing"
          : "Clear or send the reply before closing");
        return;
      }
      setExpanded(false);
    }
  }

  async function postReply(
    body: Record<string, unknown>,
    errorMsg: string,
    successMsg: string,
  ) {
    const contextId = generateContextId();
    const res = await apiFetch(`/api/docs/${docId}/threads/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      contextId,
    });
    if (!res.ok) {
      // The route explains Drive's own refusals (no permission, comment gone,
      // reply posted but not re-readable); fall back to the generic message.
      const data = await res.json().catch(() => ({}));
      toast.error(data.error || errorMsg);
      throw new Error("Failed");
    }
    applyThreadUpdate(await res.json());
    broadcastChange({ type: "comments", docId, googleCommentId: threadId, commentType: comment.type }, contextId);
    toast.success(successMsg);
  }

  async function handleReply(content: string) {
    await postReply(
      { commentId: threadId, content },
      "Failed to post reply",
      "Reply posted",
    );
  }

  async function handleResolve(content: string) {
    await postReply(
      { commentId: threadId, content: content || undefined, resolve: true },
      "Failed to resolve comment",
      content ? "Replied and resolved" : "Comment resolved",
    );
  }

  async function handleReopen(content: string) {
    await postReply(
      { commentId: threadId, content: content || "" },
      "Failed to reopen comment",
      content ? "Replied and reopened" : "Comment reopened",
    );
  }

  async function handleReplyAndArchive(content: string) {
    await postReply(
      { commentId: threadId, content },
      "Failed to post reply",
      "Reply posted",
    );
    await updateStatus(CommentStatus.ARCHIVED);
  }

  async function handleAccept(content: string) {
    await postReply(
      { commentId: threadId, content: content || undefined, suggestionAction: "accept" },
      "Failed to accept suggestion",
      content ? "Replied and accepted" : "Suggestion accepted",
    );
  }

  async function handleReject(content: string) {
    await postReply(
      { commentId: threadId, content: content || undefined, suggestionAction: "reject" },
      "Failed to reject suggestion",
      content ? "Replied and rejected" : "Suggestion rejected",
    );
  }

  /** Normalizes a failed edit/delete response into an Error the thread panel
   *  can show inline next to the Save/Delete buttons. */
  async function editErrorFrom(res: Response, fallback: string): Promise<Error> {
    const data = await res.json().catch(() => ({}));
    return new Error(data.error || fallback);
  }

  /** Runs an edit/delete and normalizes its failure into the message the thread
   *  panel shows inline. An expired token already raised its own reauth toast in
   *  apiFetch, so that case carries an empty message and shows nothing inline
   *  rather than a second, vaguer copy of it. */
  async function entryWrite(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      if (isAuthError(err)) throw new Error("");
      throw err instanceof Error ? err : new Error("");
    }
  }

  function handleDirtyChange(dirty: boolean, kind?: DirtyKind) {
    if (kind) setDirtyKind(kind);
    setHasDirtyReply(dirty);
  }

  // Edit is offered only on entries the user wrote; Drive enforces the same
  // rule server-side, so a 403 here means the UI and Drive disagree.
  async function handleEditEntry(entryThreadId: string, replyId: string | null, content: string) {
    const contextId = generateContextId();
    const res = await apiFetch(`/api/docs/${docId}/threads/edit`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commentId: entryThreadId, replyId: replyId ?? undefined, content }),
      contextId,
    });
    if (!res.ok) throw await editErrorFrom(res, "Failed to save the edit");
    applyThreadUpdate(await res.json());
    broadcastChange({ type: "comments", docId, googleCommentId: threadId, commentType: comment.type }, contextId);
    toast.success(replyId ? "Reply updated" : "Comment updated");
  }

  async function handleDeleteEntry(entryThreadId: string, replyId: string | null) {
    const contextId = generateContextId();
    const res = await apiFetch(`/api/docs/${docId}/threads/edit`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commentId: entryThreadId, replyId: replyId ?? undefined }),
      contextId,
    });
    if (!res.ok) throw await editErrorFrom(res, "Failed to delete");
    const data = await res.json();
    broadcastChange({ type: "comments", docId, googleCommentId: threadId, commentType: comment.type }, contextId);

    // Deleting the first comment removes the whole thread, so the row goes with
    // it. Deleting a reply leaves the thread, which comes back re-synced.
    if (data.comment) {
      applyThreadUpdate(data);
      toast.success("Reply deleted");
    } else {
      toast.success(replyId ? "Reply deleted" : "Comment deleted");
      onDelete?.(comment.commentId);
    }
  }

  async function updateStatus(status: CommentStatus) {
    setLoading(true);
    const contextId = generateContextId();
    try {
      const res = await apiFetch(`/api/docs/${docId}/comments/${comment.commentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
        contextId,
      });
      if (!res.ok) throw new Error("Failed");
      const updated: Comment = await res.json();
      onUpdate(updated);
      broadcastChange({ type: "comments", docId, googleCommentId: threadId, commentType: comment.type }, contextId);
      toast.success(`Comment ${status.toLowerCase()}`);
    } catch (err) {
      if (!isAuthError(err)) toast.error("Failed to update comment");
    } finally {
      setLoading(false);
    }
  }

  /** Shared PATCH for the read-state controls. The footer button sends the
   *  whole-thread boolean; the per-message controls in the expanded thread send
   *  an absolute slot boundary plus its render-space twin, which the server
   *  clamps to the thread's known size. */
  async function patchRead(
    body: { isRead: boolean } | { readSlotCount: number; readMessageCount: number },
  ): Promise<Comment | null> {
    setLoading(true);
    const contextId = generateContextId();
    try {
      const res = await apiFetch(`/api/docs/${docId}/comments/${comment.commentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        contextId,
      });
      if (!res.ok) throw new Error("Failed");
      const updated: Comment = await res.json();
      onUpdate(updated);
      broadcastChange({ type: "comments", docId, googleCommentId: threadId, commentType: comment.type }, contextId);
      return updated;
    } catch (err) {
      if (!isAuthError(err)) toast.error("Failed to update comment");
      return null;
    } finally {
      setLoading(false);
    }
  }

  const toggleRead = () => patchRead({ isRead: !isRead });

  /** Moves the read point to an absolute message count from the expanded thread.
   *
   *  The panel counts messages from the thread it fetched, and the expand-time
   *  thread GET doesn't write to the DB, so a reply posted since the last sync
   *  shows in the panel while `replyCount` still lags. Syncing that thread first
   *  brings the stored size up to date, so the server's clamp caps against the
   *  real thread rather than a stale count — and the DB never ends up holding a
   *  read count larger than the thread it belongs to.
   *
   *  A suggestion syncs through the Docs API, a comment through Drive. Either can
   *  come back still short — the sync may fail, and a Gmail-only suggestion's
   *  stored `replyCount` comes from the notification (`suggestion-merge.ts`)
   *  and can exceed the messages the panel renders. Then the clamp moves the point somewhere
   *  other than where it was asked to go, so say so rather than leaving the user
   *  looking at rails that didn't move. A failed sync has already complained on
   *  its own, so don't pile a second toast on top of it. */
  async function setReadCount(count: number) {
    let synced = true;
    if (count > totalMessageCount(comment.replyCount)) {
      synced = await refreshThread();
    }
    // The flags read back after any refresh above. A sync can only append slots,
    // never renumber existing ones, so the click-time flags would map `count` to
    // the same boundary — but marking the *last* message read has to reach the
    // end of the thread the refresh just grew.
    const latestReplies = threadsRef.current[0]?.replies;
    const flags = latestReplies ? replyDeletedFlags(latestReplies) : slotFlags;
    const boundary = slotBoundaryFor(flags, count);
    // Both spaces, since the server can't convert between them without the flags.
    const updated = await patchRead({ readSlotCount: boundary, readMessageCount: count });
    // Neutral wording: this fires in the mark-unread direction too, where a
    // clamp leaves *more* unread than the click asked for.
    if (synced && updated && updated.readSlotCount !== boundary) {
      toast.warning("Read point set as far as the synced messages — refresh the thread to include the rest");
    }
  }

  async function toggleStar() {
    const contextId = generateContextId();
    try {
      const res = await apiFetch(`/api/docs/${docId}/comments/${comment.commentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isStarred: !comment.isStarred }),
        contextId,
      });
      if (!res.ok) throw new Error("Failed");
      const updated: Comment = await res.json();
      onUpdate(updated);
      broadcastChange({ type: "comments", docId, googleCommentId: threadId, commentType: comment.type }, contextId);
    } catch (err) {
      if (!isAuthError(err)) toast.error("Failed to update star");
    }
  }

  const isArchived = comment.status === CommentStatus.ARCHIVED;
  const isMuted = comment.status === CommentStatus.MUTED;

  const sameAsCreated =
    comment.driveCreatedAt &&
    comment.driveModifiedAt &&
    new Date(comment.driveCreatedAt).getTime() === new Date(comment.driveModifiedAt).getTime();

  const hasContentRow = isSuggestion || !!content;
  const cellPy = hasContentRow ? "pt-1.5 pb-0" : "py-1.5";
  const { author, text } = content ? splitContent(content) : { author: null, text: "" };
  const isAssignedHighlight = comment.status === CommentStatus.INBOX && comment.assignedToMe && !comment.resolved;
  const isMentionedHighlight = !isAssignedHighlight && comment.status === CommentStatus.INBOX && comment.mentionedMeUnreplied && !isRead && !comment.resolved;
  const rowBg = isSelected
    ? (hovered ? "bg-blue-200" : "bg-blue-100")
    : isAssignedHighlight
    ? (hovered ? "bg-red-200" : "bg-red-100")
    : isMentionedHighlight
    ? (hovered ? "bg-amber-200" : "bg-amber-100")
    : hovered ? (isRead ? "bg-green-100" : "bg-zinc-50") : (isRead ? "bg-green-50" : "");
  const rowCls = isExiting ? "pointer-events-none" : "transition-colors";
  const cellWrap = `grid${isExiting ? " transition-[grid-template-rows] duration-200 ease-out" : ""}`;
  const cellWrapStyle = { gridTemplateRows: isExiting ? "0fr" : "1fr" };
  const cell = (cls: string, children: React.ReactNode) => (
    <td>
      <div className={cellWrap} style={cellWrapStyle}>
        <div className={`overflow-hidden min-h-0 ${cls}`}>{children}</div>
      </div>
    </td>
  );

  const hoverHandlers = {
    onMouseEnter: () => setHovered(true),
    onMouseLeave: () => setHovered(false),
  };

  const suggestionLabel =
    comment.suggestionType === SuggestionType.INSERT
      ? "suggested add"
      : comment.suggestionType === SuggestionType.DELETE
      ? "suggested delete"
      : comment.suggestionType === SuggestionType.OTHER
      ? "suggested format change"
      : "suggested edit";
  const SuggestionLabel = suggestionLabel.charAt(0).toUpperCase() + suggestionLabel.slice(1);

  // For non-text suggestions (formatting, links, etc.), show Google's summary
  // (e.g. "Format: bold, font") instead of a text diff.
  const hasTextContent = suggestionContent && (suggestionContent.insertedText || suggestionContent.deletedText);
  const suggestionDescription = suggestionContent?.description;

  // Plain-text suggestion summary — used as the thread entry content (expanded view)
  // and as the base for the collapsed row summary. Single source of truth.
  const suggestionContentText = !isSuggestion ? "" :
    !hasTextContent && suggestionDescription
      ? suggestionDescription
      : !suggestionContent && comment.resolved
        ? `Resolved ${suggestionLabel}`
        : !hasTextContent
          ? SuggestionLabel
          : comment.suggestionType === SuggestionType.EDIT
            ? `${SuggestionLabel}: ${suggestionContent!.deletedText} → ${suggestionContent!.insertedText}`
            : comment.suggestionType === SuggestionType.DELETE
              ? `${SuggestionLabel}: ${suggestionContent!.deletedText}`
              : `${SuggestionLabel}: ${suggestionContent!.insertedText}`;

  // Collapsed row summary — rich styling for text-change suggestions, plain for non-text.
  const suggestionSummary = isSuggestion ? (
    hasTextContent && suggestionContent ? (
      <span>
        <span className="text-zinc-500">{SuggestionLabel}: </span>
        {(comment.suggestionType === SuggestionType.EDIT || comment.suggestionType === SuggestionType.DELETE) && (
          <span className="line-through text-red-400">{highlightText(suggestionContent.deletedText, searchFilter ?? "")}</span>
        )}
        {comment.suggestionType === SuggestionType.EDIT && (
          <span className="text-zinc-400"> → </span>
        )}
        {(comment.suggestionType === SuggestionType.EDIT || comment.suggestionType === SuggestionType.INSERT) && (
          <span className="text-zinc-600">{highlightText(suggestionContent.insertedText, searchFilter ?? "")}</span>
        )}
      </span>
    ) : (
      <span>
        <span className="text-zinc-500">{highlightText(suggestionContentText, searchFilter ?? "")}</span>
      </span>
    )
  ) : null;

  // For suggestions, enrich the first thread entry to render like a comment:
  // set its content to the suggestion description. There's no quoted anchor
  // text: Google's summary doesn't include it, and for text changes the old/new
  // text already says it. If no thread exists, synthesize a minimal one from DB data.
  const defaultAuthor = comment.isThreadAuthor && userName ? userName : "Unknown author";
  const isSynthesizedThread = isSuggestion && threads.length === 0;
  const suggestionThreads = useMemo(() => {
    if (!isSuggestion) return threads;
    const quotedFileContent = null;

    if (threads.length > 0) {
      const first = threads[0];
      return [{
        ...first,
        author: first.author || defaultAuthor,
        content: suggestionContentText || first.content,
        quotedFileContent,
      }, ...threads.slice(1)];
    }
    // No thread — synthesize one so the panel renders the suggestion like a comment
    return [{
      id: comment.googleCommentId ?? comment.googleSuggestionId ?? comment.commentId,
      author: defaultAuthor,
      fromMe: comment.isThreadAuthor,
      content: suggestionContentText,
      createdTime: comment.driveCreatedAt ? new Date(comment.driveCreatedAt).toISOString() : "",
      resolved: comment.resolved,
      replies: [],
      quotedFileContent,
    }];
  }, [isSuggestion, threads, suggestionContentText, defaultAuthor, comment.googleCommentId, comment.googleSuggestionId, comment.commentId, comment.isThreadAuthor, comment.driveCreatedAt, comment.resolved]);

  // The panel draws live messages only and counts positions from what it draws;
  // the stored boundary is counted in slot space, where deleted replies still
  // hold their place. Convert on the way in and back on the way out — this is
  // the only place in the client either conversion happens, which is what keeps
  // the panel free of index arithmetic. Suggestions have no tombstones, so both
  // conversions are the identity there.
  const sourceThreads = isSuggestion ? suggestionThreads : threads;
  // "Deleted" badge: the extension reported the anchored text is gone from the doc.
  const deletedWarning = deletedContentWarning(sourceThreads[0], isSuggestion, comment.resolved);
  const slotFlags = useMemo(
    () => replyDeletedFlags(sourceThreads[0]?.replies ?? []),
    [sourceThreads],
  );
  const panelThreads = useMemo(
    () => sourceThreads.map((t) => ({ ...t, replies: liveThreadReplies(t.replies) })),
    [sourceThreads],
  );
  // The stored render-space count is already what the panel needs, so nothing
  // converts on the way in — only the write path below converts, back to slots.
  const panelReadCount = comment.readMessageCount;

  return (
    <tbody className="bg-white">
    <tr
      ref={rowRef}
      className={`${rowBg} ${rowCls}${hasContentRow || expanded || isExiting ? "" : " border-b border-zinc-100"}`}
      onClick={handleRowClick}
      {...hoverHandlers}
    >
      {cell(`${cellPy} pl-4 pr-4 text-sm text-zinc-500 whitespace-nowrap`,
        <FriendlyDate date={comment.driveCreatedAt} />
      )}
      {cell(`${cellPy} pr-4 text-sm text-zinc-500 whitespace-nowrap`,
        sameAsCreated ? "—" : <FriendlyDate date={comment.driveModifiedAt} />
      )}
      {/* "unread / total", laid out as a fixed-width grid rather than three
          table columns: the fixed tracks keep the count, slash and total lined
          up down the table without the column widths having to cooperate, and
          it stays one cell so the rest of the row spaces out normally.
          The total counts the head comment, so it's one more than the replies.
          A thread with nothing to say shows nothing: no count when everything
          is read, and no "/ 1" on a lone message that's been read. */}
      {cell(`${cellPy} pr-4 text-sm tabular-nums`,
        showMessageTotal || unreadCount > 0 ? (
          <span className="grid w-fit grid-cols-[minmax(2ch,auto)_1ch_minmax(2ch,auto)] gap-x-1">
            <span className="text-right font-medium text-blue-600">
              {unreadCount > 0 ? unreadCount : ""}
            </span>
            <span className="text-center text-zinc-300">{showMessageTotal ? "/" : ""}</span>
            <span className="text-right text-zinc-500">
              {showMessageTotal ? messageTotal : ""}
            </span>
          </span>
        ) : ""
      )}
      {cell(`${cellPy} flex`,
        // stopPropagation + self-stretch: non-clickable buffer around star/badges
        // so near-miss clicks don't accidentally expand/collapse the row
        <div className="flex items-center gap-1 self-stretch pl-0 pr-1" onClick={(e) => e.stopPropagation()}>
          <StarButton starred={comment.isStarred} onToggle={toggleStar} />
          {comment.isThreadAuthor && (
            <Badge tone="blue" title="You started this thread">
              Mine
            </Badge>
          )}
          {comment.isReplyAuthor && !comment.isThreadAuthor && (
            <Badge tone="violet" title="You replied in this thread">
              Replied
            </Badge>
          )}
          {comment.assignedToMe && (
            <Badge tone="amber" strong title="Comment assigned to you">
              Assigned
            </Badge>
          )}
          {comment.mentionedMe && (
            <Badge tone="orange" title="You were @mentioned in this thread">
              @Mentioned
            </Badge>
          )}
          {comment.resolved && (
            <Badge tone="grayDark" title={`This ${isSuggestion ? "suggestion" : "comment"} has been resolved`}>
              Resolved
            </Badge>
          )}
          {deletedWarning && (
            <Badge tone="red" title={deletedWarning}>
              Deleted
            </Badge>
          )}
        </div>
      )}
      {cell(`${cellPy} flex`,
        // stopPropagation + self-stretch: non-clickable buffer around buttons
        // so near-miss clicks don't accidentally expand/collapse the row
        <div className="flex items-center gap-1 self-stretch pl-1 pr-1" onClick={(e) => e.stopPropagation()}>
          <Button
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
            title={openTitle}
            asChild
          >
            <a href={commentUrl()} target={docTarget(googleDocId)} onClick={handleOpenClick}>
              {openLabel}
            </a>
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
            title={isArchived ? "Unhide this comment" : "Hide this comment"}
            onClick={() => updateStatus(isArchived ? CommentStatus.INBOX : CommentStatus.ARCHIVED)}
            disabled={loading}
          >
            {isArchived ? "Unarchive" : "Archive"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
            title={isRead ? "Mark as unread" : "Mark as read"}
            onClick={toggleRead}
            disabled={loading}
          >
            {isRead ? "Mark unread" : "Mark read"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
            title={isMuted ? "Permanently hidden — click to unhide" : "Permanently hide this comment"}
            onClick={() => updateStatus(isMuted ? CommentStatus.INBOX : CommentStatus.MUTED)}
            disabled={loading}
          >
            {isMuted ? "Unmute" : "Mute"}
          </Button>
        </div>
      )}
    </tr>
    {hasContentRow && !expanded && !isExiting && (
      <tr
        className={`${rowBg}${expanded || isExiting ? "" : " border-b border-zinc-100"} ${rowCls}`}
        onClick={handleRowClick}
        {...hoverHandlers}
      >
        <td colSpan={5} className="max-w-0 overflow-hidden">
          <div className={cellWrap} style={cellWrapStyle}>
            <div className="overflow-hidden min-h-0 pt-0.5 pb-2 pl-4 pr-4">
          {isSuggestion ? (
            <p className="truncate text-sm text-zinc-400">{suggestionSummary}</p>
          ) : (
            <p className="truncate text-sm text-zinc-400">
              <span>
                {author && <span className="text-zinc-600">{highlightText(author, searchFilter ?? "")}: </span>}
                {highlightText(text, searchFilter ?? "")}
              </span>
            </p>
          )}
            </div>
          </div>
        </td>
      </tr>
    )}
    {hasBeenExpanded && (
      <tr className={`${expanded && !isExiting ? "border-b border-zinc-100" : ""}${isExiting ? " pointer-events-none" : ""}`}>
        {/* max-w-0 + overflow-hidden: prevents the thread panel's intrinsic
            width (textarea, buttons) from leaking into the table's auto-layout
            column-width calculation. Without this, expanding a thread or
            typing in the reply box shifts the header row's columns. */}
        <td colSpan={5} className="max-w-0 overflow-hidden p-0">
          <div
            className="grid transition-[grid-template-rows] duration-200 ease-out"
            style={{ gridTemplateRows: expanded && !isExiting ? "1fr" : "0fr" }}
          >
            <div className={`min-h-0${expanded && !isExiting ? "" : " overflow-hidden"}`}>
              <CommentThreadPanel
                  threads={panelThreads}
                  loading={loadingThreads}
                  resolved={comment.resolved}
                  emptyMessage={threadLoadError ?? emptyMessage}
                  commentUrl={commentUrl()}
                  openLabel={openLabel}
                  openTitle={openTitle}
                  openTarget={docTarget(googleDocId)}
                  onOpenClick={handleOpenClick}
                  onRefresh={refreshThread}
                  refreshing={refreshingThread}
                  onReply={writable ? handleReply : undefined}
                  onResolve={writable && !isSuggestion ? handleResolve : undefined}
                  onReopen={writable && !isSuggestion ? handleReopen : undefined}
                  onAccept={isDocsSuggestion ? handleAccept : undefined}
                  onReject={isDocsSuggestion ? handleReject : undefined}
                  // Accepting needs edit access. Rejecting needs edit access or
                  // authorship of the suggestion. Unknown access leaves both on,
                  // and the server's 403 message covers the rest.
                  acceptDisabledReason={canEdit === false ? "Accepting a suggestion needs edit access to the document" : undefined}
                  rejectDisabledReason={canEdit === false && !comment.isThreadAuthor ? "Only editors and the suggestion's author can reject it" : undefined}
                  onReplyAndArchive={writable ? handleReplyAndArchive : undefined}
                  onEditEntry={writable ? (t, r, c) => entryWrite(() => handleEditEntry(t, r, c)) : undefined}
                  onDeleteEntry={writable ? (t, r) => entryWrite(() => handleDeleteEntry(t, r)) : undefined}
                  onArchive={() => updateStatus(isArchived ? CommentStatus.INBOX : CommentStatus.ARCHIVED)}
                  isArchived={isArchived}
                  onToggleRead={toggleRead}
                  isRead={isRead}
                  readMessageCount={panelReadCount}
                  onSetReadCount={setReadCount}
                  // The pre-sync is the slow part, and it sets refreshingThread
                  // rather than loading — without it a second click during the
                  // sync would race the first.
                  readPointDisabled={loading || refreshingThread}
                  showReadMessages={showReadMessages}
                  onShowReadMessages={() => setShowReadMessages(true)}
                  expandId={expandId}
                  onMute={() => updateStatus(isMuted ? CommentStatus.INBOX : CommentStatus.MUTED)}
                  isMuted={isMuted}
                  onDirtyChange={writable ? handleDirtyChange : undefined}
                  searchFilter={searchFilter}
                  documentText={isSuggestion ? undefined : documentText}
                  isSelected={isSelected}
                  onSelectInDoc={onSelectInDoc ? doSelectInDoc : undefined}
                  isSuggestion={isSuggestion}
                  buttonsRowRef={buttonsRowRef}
                  headerContent={isSuggestion ? (
                    /* Debug line: suggestion IDs, where the two ID formats matter. */
                    <p className="mb-1 text-xs text-zinc-300 font-mono">
                      {comment.googleSuggestionId && <span>suggest: {comment.googleSuggestionId} </span>}
                      {comment.googleCommentId && <span>disco: {comment.googleCommentId} </span>}
                      {!comment.googleSuggestionId && !comment.googleCommentId && <span>(no IDs) </span>}
                    </p>
                  ) : undefined}
                  footerContent={isSynthesizedThread ? (
                    <p className="mt-0 mb-3 text-xs text-zinc-400 italic">{
                      // A load that answered (withdrawn, not visible, failed) says
                      // why; otherwise the thread just hasn't been fetched yet.
                      threadLoadError ?? "Suggestion thread not loaded yet. Click Refresh to load it."
                    }</p>
                  ) : readOnlyReason ? (
                    <p className="mt-0 mb-3 text-xs text-zinc-400 italic">{readOnlyReason}</p>
                  ) : undefined}
                />
            </div>
          </div>
        </td>
      </tr>
    )}
    </tbody>
  );
}
