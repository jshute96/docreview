"use client";

import { useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import type { CommentThread } from "@/lib/google-drive";
import { Button } from "@/components/ui/button";
import { HamburgerButton } from "@/components/hamburger-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
} from "@/components/ui/alert-dialog";
import { highlightText, highlightHtml } from "@/lib/highlight";
import { sanitizeHtml } from "@/lib/sanitize-html";
import { deletedContentWarning } from "@/lib/deleted-content-warning";
import { cn } from "@/lib/utils";
import { foldEnd as foldThread } from "@/lib/thread-fold";
import { inferredResolvedPosition } from "@/lib/resolve-marker";
import { Badge } from "@/components/badge";
import { TEXTAREA_CLASSES } from "@/lib/textarea-styles";
import { FriendlyDate } from "@/components/friendly-date";

/** Render comment/reply text with search highlighting, preferring htmlContent. */
function CommentContent({ htmlContent, content, searchFilter, className }: {
  htmlContent?: string;
  content: string;
  searchFilter: string;
  className: string;
}) {
  if (htmlContent) {
    const highlighted = highlightHtml(htmlContent, searchFilter);
    if (highlighted != null)
      return <p className={`${className} [&_a]:text-blue-600 [&_a]:underline`} dangerouslySetInnerHTML={{ __html: sanitizeHtml(highlighted) }} />;
    // Search matched plain text but not HTML text segments — fall back
    const plainHighlighted = highlightText(content, searchFilter);
    if (plainHighlighted !== content)
      return <p className={className}>{plainHighlighted}</p>;
    // No match anywhere — show formatted HTML
    return <p className={`${className} [&_a]:text-blue-600 [&_a]:underline`} dangerouslySetInnerHTML={{ __html: sanitizeHtml(htmlContent) }} />;
  }
  return content ? <p className={className}>{highlightText(content, searchFilter)}</p> : null;
}

/** Hamburger menu shown on entries the user wrote, offering Edit and Delete. */
function EntryMenu({ label, onEdit, onDelete }: {
  label: string;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <HamburgerButton
          size="mini"
          title={`Edit or delete this ${label}`}
          // The enclosing thread box selects the comment in the Google Doc tab
          // when clicked; opening the menu shouldn't also trigger that.
          onClick={(e) => e.stopPropagation()}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {onEdit && (
          <DropdownMenuItem onSelect={onEdit} title={`Edit the text of this ${label}`}>
            Edit
          </DropdownMenuItem>
        )}
        {onDelete && (
          <DropdownMenuItem onSelect={onDelete} title={`Delete this ${label}`}>
            Delete
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** In-place editor replacing an entry's text while it is being edited. The
 *  caller keeps it open until the save round-trips, so the reader never sees
 *  stale text presented as saved. */
function EntryEditor({ value, onChange, onSave, onCancel, saving, error }: {
  value: string;
  onChange: (v: string) => void;
  onSave: () => void;
  onCancel: () => void;
  saving: boolean;
  error: string | null;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Open at the height of the text being edited — the entry was fully visible
  // before the click, so the box should be about the same size — then grow with
  // it as the user types. Scroll position is saved and restored because setting
  // height to "auto" briefly collapses the box and shifts the page.
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const scrollParent = document.scrollingElement ?? document.documentElement;
    const scrollTop = scrollParent.scrollTop;
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
    scrollParent.scrollTop = scrollTop;
  }, [value]);

  return (
    // Swallows clicks so interacting with the editor doesn't also select the
    // comment in the Google Doc tab.
    <div className="mt-1" onClick={(e) => e.stopPropagation()}>
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={1}
        disabled={saving}
        autoFocus
        className={`${TEXTAREA_CLASSES} w-full`}
        style={{ overflow: "hidden" }}
      />
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          className="h-7 px-3 text-xs"
          title="Save this edit"
          disabled={saving || value.trim().length === 0}
          onClick={onSave}
        >
          Save
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-7 px-3 text-xs"
          title="Discard this edit"
          disabled={saving}
          onClick={onCancel}
        >
          Cancel
        </Button>
        {saving && <span className="text-xs text-zinc-500">Saving...</span>}
        {!saving && error && <span className="text-xs text-red-600">{error}</span>}
      </div>
    </div>
  );
}

/** Which control is holding unsaved text. */
export type DirtyKind = "reply" | "edit";

interface CommentThreadPanelProps {
  threads: CommentThread[];
  loading: boolean;
  resolved?: boolean;
  commentUrl?: string;
  openLabel?: string;
  openTitle?: string;
  openTarget?: string;
  onOpenClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  refreshDisabled?: boolean;
  refreshTitle?: string;
  onReply?: (content: string) => Promise<void>;
  onResolve?: (content: string) => Promise<void>;
  onReopen?: (content: string) => Promise<void>;
  onReplyAndArchive?: (content: string) => Promise<void>;
  /** Suggestions only: accept / reject it, posting the reply box text first
   *  if there is any. Shown in place of Resolve/Reopen. */
  onAccept?: (content: string) => Promise<void>;
  onReject?: (content: string) => Promise<void>;
  /** When set, Accept / Reject are shown disabled with this tooltip, because
   *  the user doesn't have permission to do them. */
  acceptDisabledReason?: string;
  rejectDisabledReason?: string;
  /** Edit an entry the user wrote. `replyId` is null for the thread's first
   *  comment. Must not resolve until the new content has been read back, and
   *  must reject with a user-readable message on failure. Omit to hide the
   *  edit/delete menu entirely (e.g. for suggestions). */
  onEditEntry?: (threadId: string, replyId: string | null, content: string) => Promise<void>;
  /** Delete an entry the user wrote. `replyId` null deletes the whole thread. */
  onDeleteEntry?: (threadId: string, replyId: string | null) => Promise<void>;
  onArchive?: () => void;
  isArchived?: boolean;
  onToggleRead?: () => void;
  isRead?: boolean;
  /** How many messages of the first thread (head comment + replies, in order)
   *  the user has read. Messages from this index on are marked unread. */
  readMessageCount: number;
  /** Sets the read point of the first thread to an absolute message count
   *  (0 = nothing read). Omit to hide the per-message read-point controls. */
  onSetReadCount?: (count: number) => void;
  /** Disables the read-point controls while a write or its preceding sync is in
   *  flight, so a second click can't race the first. */
  readPointDisabled?: boolean;
  /** When false, a long run of already-read messages in the middle of an unread
   *  thread is replaced by an "N hidden" line. The parent owns this so it can
   *  reset it each time the row is expanded. */
  showReadMessages?: boolean;
  /** Reveals the hidden read messages. Omit to never hide any. */
  onShowReadMessages?: () => void;
  /** Bumped by the parent each time the row is expanded. What gets folded is
   *  decided once per open, so a reply or a read-point change while the thread
   *  is on screen never folds messages away under the reader. */
  expandId?: number;
  onMute?: () => void;
  isMuted?: boolean;
  /** Reports unsaved work. `kind` says which control holds it, so the parent can
   *  tell the user what to clear. */
  onDirtyChange?: (dirty: boolean, kind?: DirtyKind) => void;
  searchFilter?: string;
  documentText?: string;
  isSelected?: boolean;
  onSelectInDoc?: () => void;
  /** Content rendered above the first thread entry (e.g., suggestion summary). */
  headerContent?: React.ReactNode;
  /** Content rendered below threads, above buttons (e.g., hint for synthesized suggestion threads). */
  footerContent?: React.ReactNode;
  /** Message shown when threads is empty. Defaults to "Comment thread not
   *  available." — a thread-level statement, since a doc-level one ("no
   *  comments on this document") can't be true for a row that exists. */
  emptyMessage?: string;
  /** Whether this is a suggestion (vs a comment). Used for display labels. */
  isSuggestion?: boolean;
  /** Ref to the buttons row, used by CommentRow for auto-scroll positioning
   *  when this comment is selected from the Google Doc tab. */
  buttonsRowRef?: React.RefObject<HTMLDivElement | null>;
}

// Unread messages get a blue rail on their left edge. The rail's 2px plus its
// padding replace the same amount of existing margin/padding so text stays
// aligned with read messages. Green ("by me") is a background and the rail is
// a border, so the two can coexist on one message.
/** Blue left rail marking an unread message. Its 2px border plus 8px padding
 *  is offset by an equal negative margin, so railed and unrailed text line up.
 *  The rail goes on an inner element so the green "by me" background keeps its
 *  own edge, and the two cues can show on the same message. */
const railClass = (unread: boolean) =>
  unread ? "border-l-2 border-blue-400 -ml-[10px] pl-2" : "";

/** Moves the read/unread boundary to this message. The message itself is always
 *  included: on an unread message everything from here up becomes read, on a
 *  read message everything from here down becomes unread. Hidden until the
 *  message is hovered, so it stays out of the way of the text.
 *
 *  Wears the same Mark read/unread wording as the whole-thread button in the
 *  footer, since it does the same thing to a narrower range. Blue ties it to
 *  the rest of the unread marking; the outline box matches the `HamburgerButton`
 *  it can sit next to on the same author line, a step taller to fit the text.
 *
 *  The label alone repeats on every message, so the accessible name carries the
 *  position too — otherwise a screen reader announces N identical buttons. */
function ReadPointButton({ unread, disabled, position, total, onClick }: {
  unread: boolean;
  disabled?: boolean;
  /** 1-based position of this message in the thread. */
  position: number;
  /** How many messages the panel is showing for the thread. */
  total: number;
  onClick: () => void;
}) {
  const label = unread ? "Mark read" : "Mark unread";
  return (
    // The reveal lives on this wrapper, not on the button: `Button` carries
    // `disabled:opacity-50`, which outranks an `opacity-0` on the same element,
    // so while a write is in flight every hidden control in the thread would
    // fade halfway in. Hiding the wrapper keeps them out of sight whatever
    // state the button is in.
    //
    // focus-within, not focus: a mouse click focuses the button, and plain
    // `focus:` would leave it showing on a message the pointer has since left,
    // so two would be visible at once. Keyboard focus still reveals it.
    <span className="inline-flex opacity-0 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100">
      <Button
        type="button"
        variant="outline"
        size="sm"
        title={unread
          ? "Mark this message and everything above it read"
          : "Mark this message and everything below it unread"}
        aria-label={unread
          ? `${label} through message ${position} of ${total}`
          : `${label} from message ${position} of ${total}`}
        disabled={disabled}
        // Sits inline after the date rather than out at the right edge, so it
        // stays next to the message it acts on even on a wide panel.
        className="h-5 px-1.5 text-xs font-normal text-blue-600"
        // The enclosing thread box selects the comment in the Google Doc tab when
        // clicked; moving the read point shouldn't also trigger that.
        onClick={(e) => { e.stopPropagation(); onClick(); }}
      >
        {label}
      </Button>
    </span>
  );
}

export function CommentThreadPanel({
  threads,
  loading,
  resolved,
  commentUrl,
  openLabel,
  openTitle,
  openTarget,
  onOpenClick,
  onRefresh,
  refreshing,
  refreshDisabled,
  refreshTitle,
  onReply,
  onResolve,
  onReopen,
  onReplyAndArchive,
  onAccept,
  onReject,
  acceptDisabledReason,
  rejectDisabledReason,
  onEditEntry,
  onDeleteEntry,
  onArchive,
  isArchived,
  onToggleRead,
  isRead,
  readMessageCount,
  onSetReadCount,
  readPointDisabled,
  showReadMessages,
  onShowReadMessages,
  expandId,
  onMute,
  isMuted,
  onDirtyChange,
  searchFilter,
  documentText,
  isSelected,
  onSelectInDoc,
  headerContent,
  footerContent,
  emptyMessage,
  isSuggestion,
  buttonsRowRef,
}: CommentThreadPanelProps) {
  const [replyText, setReplyText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  // Which entry is being edited, keyed by thread + reply (null replyId = the
  // thread's first comment). Only one entry is editable at a time.
  const [editing, setEditing] = useState<{ threadId: string; replyId: string | null } | null>(null);

  // Read markers apply to the first thread only — that's the one the stored
  // count belongs to. Message index 0 is the head comment, reply i is i + 1.
  const isUnread = (threadIndex: number, messageIndex: number) =>
    threadIndex === 0 && messageIndex >= readMessageCount;
  const authorWeight = (unread: boolean) => (unread ? "font-bold" : "font-medium");
  /** The read-point control for one message, on the first thread only. Clicking
   *  an unread message reads through it (count = index + 1); clicking a read one
   *  makes it the first unread message (count = index). Both ends are offered:
   *  the head comment sets the thread fully unread, the last message fully read. */
  const readPointButton = (threadIndex: number, messageIndex: number, thread: CommentThread) => {
    if (threadIndex !== 0 || !onSetReadCount) return null;
    const unread = isUnread(threadIndex, messageIndex);
    return (
      <ReadPointButton
        unread={unread}
        disabled={readPointDisabled}
        position={messageIndex + 1}
        total={thread.replies.length + 1}
        onClick={() => onSetReadCount(unread ? messageIndex + 1 : messageIndex)}
      />
    );
  };
  /** Width in pixels available to a reply's text, measured off the panel: its
   *  own padding (p-4, both sides) plus the replies' ml-8 indent.
   *
   *  A callback ref rather than an effect, because the panel can mount into its
   *  loading branch and swap to the real one later — an effect with an empty
   *  dep array would bail on the null ref and never measure that row again. */
  const [replyTextWidth, setReplyTextWidth] = useState(0);
  const widthObserver = useRef<ResizeObserver | null>(null);
  const panelRef = useCallback((el: HTMLDivElement | null) => {
    widthObserver.current?.disconnect();
    widthObserver.current = null;
    if (!el) return;
    const measure = () => setReplyTextWidth(Math.max(0, el.clientWidth - 32 - 32));
    // Runs before paint, so the fold is decided on the panel's first frame and
    // nothing flashes into view and then away again.
    measure();
    widthObserver.current = new ResizeObserver(measure);
    widthObserver.current.observe(el);
  }, []);
  useEffect(() => () => widthObserver.current?.disconnect(), []);

  /** The last message index folded away in the first thread, 0 for none.
   *  Decided once per open (see `expandId`); after that it can only be dropped,
   *  so nothing on screen disappears under the reader. */
  const [foldEnd, setFoldEnd] = useState(0);
  // -1 is "not decided yet": it can't collide with a real `expandId`, and it
  // keeps the check honest when the prop is omitted.
  const decidedFor = useRef<number | undefined>(-1);
  // Intentionally runs on every render; `decidedFor` makes it a no-op once the
  // fold has been decided.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (decidedFor.current === expandId) return;
    const thread = threads[0];
    // Wait for the thread and the width measurement before deciding, so a
    // still-loading panel doesn't settle on "nothing to fold".
    if (loading || !thread || !replyTextWidth) return;
    decidedFor.current = expandId;
    setFoldEnd(foldThread(
      readMessageCount,
      thread.replies.length + 1,
      thread.replies[0]?.content ?? "",
      replyTextWidth,
    ));
  }); // no dep array: re-checks each render until the thread and width are there

  /** Drops the fold as soon as any of it has to come back on screen: a "Mark
   *  unread" inside the run, a deleted reply, or a search that has to show
   *  every match. Showing the whole run is easier to follow than watching
   *  "5 hidden" quietly become "2 hidden", and either way nothing that was on
   *  screen disappears — the fold only ever goes away, never grows. */
  useLayoutEffect(() => {
    if (!foldEnd) return;
    const stillFoldable = !searchFilter
      && readMessageCount - 2 >= foldEnd
      && (threads[0]?.replies.length ?? 0) >= foldEnd;
    if (!stillFoldable) setFoldEnd(0);
  }, [foldEnd, searchFilter, readMessageCount, threads]);

  /** Empty marker rendered at the fold boundary — directly above the first
   *  message the fold leaves on screen. Revealing the run inserts content above
   *  it and nothing below it, so holding this marker still is exactly what
   *  "expand upwards" means. */
  const foldBoundaryRef = useRef<HTMLDivElement | null>(null);
  /** The marker's viewport position, captured just before a reveal that should
   *  leave the reader's view alone; null when no such reveal is pending.
   *  Measuring a position rather than the document height keeps the correction
   *  right even when something else changed the page height in the same frame
   *  (the row's own open animation, a refresh landing) or when the browser's
   *  own scroll anchoring already absorbed part of the shift. */
  const revealAnchorTop = useRef<number | null>(null);
  // Fires on the render that draws the recovered messages — the reveal is the
  // only thing that flips `showReadMessages` — and before paint, so the reader
  // never sees the jump.
  useLayoutEffect(() => {
    const before = revealAnchorTop.current;
    revealAnchorTop.current = null;
    if (before === null) return;
    const after = foldBoundaryRef.current?.getBoundingClientRect().top;
    if (after === undefined) return;
    window.scrollBy(0, after - before);
  }, [showReadMessages]);

  const hiddenRead = (!foldEnd || showReadMessages || !onShowReadMessages)
    ? null
    : { start: 1, end: foldEnd };

  const isHidden = (threadIndex: number, messageIndex: number) =>
    threadIndex === 0 && hiddenRead !== null
    && messageIndex >= hiddenRead.start && messageIndex <= hiddenRead.end;

  /** The "N hidden" rule standing in for the folded read messages, drawn once
   *  at the top of the run. Grey, to read as skipped rather than new, and
   *  always visible rather than hover-revealed like the read-point buttons —
   *  it's the only way to reach content that isn't on screen. */
  const hiddenDivider = (threadIndex: number, messageIndex: number) => {
    if (!hiddenRead || !isHidden(threadIndex, messageIndex)) return null;
    if (messageIndex !== hiddenRead.start) return null;
    const n = hiddenRead.end - hiddenRead.start + 1;
    return (
      <div className="mt-3 mb-1 flex items-center gap-2">
        {/* Same 1:2 split as the unread rule, so the two labels line up. */}
        <hr className="flex-1 border-zinc-300" />
        <Button
          type="button"
          variant="outline"
          size="sm"
          title={`Show ${n} hidden read message${n === 1 ? "" : "s"}.\nClick to expand above. Shift-click to expand below.`}
          // More padding on the left than the right: the chevron carries its
          // own visual space, the text doesn't.
          className="h-5 pl-2 pr-1 text-xs font-normal text-zinc-500"
          onClick={(e) => {
            e.stopPropagation();
            // Default: hold the view still so the recovered messages extend up
            // the page. Shift-click does the plain thing instead, inserting
            // them where they sit and pushing the unread messages down.
            if (!e.shiftKey) {
              revealAnchorTop.current =
                foldBoundaryRef.current?.getBoundingClientRect().top ?? null;
            }
            onShowReadMessages?.();
          }}
        >
          {/* The glyphs sit above the button's centre line because the font
              reserves descender space this label never uses — invisible on a
              normal-height button, obvious on a 20px one. Nudged down a pixel
              so the text reads as centred; the chevron is already symmetric. */}
          <span className="relative top-[1px]">{n} hidden</span>
          <ChevronDown className="!size-3" />
        </Button>
        <hr className="flex-[2] border-zinc-300" />
      </div>
    );
  };

  /** The "N unread" rule drawn above the first unread message. Returns null
   *  above the head comment, since a divider needs a read part above it to
   *  separate from, and on a fully-read thread, where no index matches.
   *
   *  The count here comes from the live thread, while the table's Unread column
   *  comes from the stored `replyCount`. The two can differ briefly when the
   *  thread has been refreshed from Drive but the row hasn't been re-synced.
   *
   *  In that window the *boundary* can be off too, not just the total: a reply
   *  deleted since the last sync shortens the drawn thread, but `readMessageCount`
   *  still counts the messages that were live when it was written, so the divider
   *  sits one message low per deletion above it. Fetching the thread doesn't write
   *  to the DB, so it settles on the next sync of the row rather than here. */
  const unreadDivider = (threadIndex: number, messageIndex: number, thread: CommentThread) => {
    if (threadIndex !== 0 || messageIndex === 0) return null;
    if (messageIndex !== readMessageCount) return null;
    const n = thread.replies.length + 1 - readMessageCount;
    return (
      <div className="mt-3 mb-1 flex items-center gap-2" title="Messages below this line are unread">
        {/* 1:2 split puts the label a third of the way across, so it stays
            near the text on short comments instead of far out to the right. */}
        <hr className="flex-1 border-blue-300" />
        <span className="text-xs font-medium text-blue-600">{n} unread</span>
        <hr className="flex-[2] border-blue-300" />
      </div>
    );
  };
  const [editText, setEditText] = useState("");
  // The text the editor opened with, so an untouched editor doesn't count as
  // unsaved work.
  const [editOriginal, setEditOriginal] = useState("");
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ threadId: string; replyId: string | null } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const prevDirtyRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const replyContainerRef = useRef<HTMLDivElement>(null);

  // Notify parent when dirty state changes. A changed editor counts as dirty so
  // an in-progress edit gets the same unsaved-work warnings as a typed reply —
  // but merely opening the editor doesn't, any more than an empty reply box does.
  const editDirty = editing !== null && editText.trim() !== editOriginal.trim();
  const isDirty = replyText.trim().length > 0 || editDirty;
  const dirtyKind: DirtyKind = replyText.trim().length > 0 ? "reply" : "edit";
  useEffect(() => {
    if (isDirty !== prevDirtyRef.current) {
      prevDirtyRef.current = isDirty;
      onDirtyChange?.(isDirty, isDirty ? dirtyKind : undefined);
    }
  }, [isDirty, dirtyKind, onDirtyChange]);

  // Warn before closing/navigating away with unsaved reply
  useEffect(() => {
    if (!isDirty) return;
    function handleBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault();
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isDirty]);

  const resizeTextarea = useCallback(() => {
    const textarea = textareaRef.current;
    const measure = measureRef.current;
    const container = replyContainerRef.current;
    if (!textarea || !measure || !container) return;

    // Measure single-line text width via hidden span (read value from DOM, not state)
    measure.textContent = textarea.value || "";
    const textWidth = measure.getBoundingClientRect().width;
    const containerWidth = container.clientWidth;
    const minWidth = containerWidth * 0.25;
    const padding = 26; // horizontal padding + border
    const targetWidth = Math.max(minWidth, Math.min(textWidth + padding, containerWidth));
    textarea.style.width = targetWidth + "px";

    // Auto-grow height: save/restore scroll position to prevent scroll jumps
    const scrollParent = document.scrollingElement ?? document.documentElement;
    const scrollTop = scrollParent.scrollTop;
    textarea.style.height = "auto";
    textarea.style.height = textarea.scrollHeight + "px";
    scrollParent.scrollTop = scrollTop;
  }, []); // stable — reads value from DOM ref, no state deps

  useEffect(() => {
    resizeTextarea();
  }, [replyText, resizeTextarea]);

  // Recalculate on container resize (window resize, layout changes)
  useEffect(() => {
    const container = replyContainerRef.current;
    if (!container) return;
    // Only resize on width changes — resizeTextarea() itself changes height,
    // which would re-trigger the observer in an infinite loop.
    let prevWidth = container.clientWidth;
    const observer = new ResizeObserver(() => {
      const newWidth = container.clientWidth;
      if (newWidth !== prevWidth) {
        prevWidth = newWidth;
        resizeTextarea();
      }
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [resizeTextarea]);

  function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    setReplyText(e.target.value);
  }

  async function handleReply() {
    if (!onReply || replyText.trim().length === 0) return;
    setSubmitting(true);
    try {
      await onReply(replyText.trim());
      setReplyText("");
    } catch {
      // Keep text on failure
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResolve() {
    if (!onResolve) return;
    setSubmitting(true);
    try {
      await onResolve(replyText.trim());
      setReplyText("");
    } catch {
      // Keep text on failure
    } finally {
      setSubmitting(false);
    }
  }

  async function handleReplyAndArchive() {
    if (!onReplyAndArchive || replyText.trim().length === 0) return;
    setSubmitting(true);
    try {
      await onReplyAndArchive(replyText.trim());
      setReplyText("");
    } catch {
      // Keep text on failure
    } finally {
      setSubmitting(false);
    }
  }

  /** Accept/reject: the reply text is optional, like Resolve's. */
  async function handleSuggestionAction(fn: ((content: string) => Promise<void>) | undefined) {
    if (!fn) return;
    setSubmitting(true);
    try {
      await fn(replyText.trim());
      setReplyText("");
    } catch {
      // Keep text on failure
    } finally {
      setSubmitting(false);
    }
  }

  async function handleReopen() {
    if (!onReopen) return;
    setSubmitting(true);
    try {
      await onReopen(replyText.trim());
      setReplyText("");
    } catch {
      // Keep text on failure
    } finally {
      setSubmitting(false);
    }
  }

  function startEdit(threadId: string, replyId: string | null, content: string) {
    setEditing({ threadId, replyId });
    setEditText(content);
    setEditOriginal(content);
    setEditError(null);
  }

  function cancelEdit() {
    setEditing(null);
    setEditText("");
    setEditOriginal("");
    setEditError(null);
  }

  // The entry being edited or deleted can disappear underneath us — another tab
  // or a background refresh replaces `threads`. Without this the editor unmounts
  // but `editing` stays set, leaving the row permanently "unsaved" and
  // un-collapsible, and a stale confirm dialog would delete a missing entry.
  useEffect(() => {
    const stillPresent = (entry: { threadId: string; replyId: string | null }) => {
      const thread = threads.find((t) => t.id === entry.threadId);
      if (!thread) return false;
      return entry.replyId === null || thread.replies.some((r) => r.id === entry.replyId);
    };
    if (editing && !stillPresent(editing)) cancelEdit();
    if (pendingDelete && !deleting && !stillPresent(pendingDelete)) {
      setPendingDelete(null);
      setDeleteError(null);
    }
  }, [threads]); // eslint-disable-line react-hooks/exhaustive-deps

  // Stays in edit mode on failure so the typed text isn't lost, and until
  // success so the entry only re-renders as text once the new content is live.
  async function saveEdit() {
    if (!onEditEntry || !editing || editText.trim().length === 0) return;
    setEditSaving(true);
    setEditError(null);
    try {
      await onEditEntry(editing.threadId, editing.replyId, editText.trim());
      setEditing(null);
      setEditText("");
    } catch (err) {
      setEditError(err instanceof Error ? err.message : "Failed to save — please try again.");
    } finally {
      setEditSaving(false);
    }
  }

  async function confirmDelete() {
    if (!onDeleteEntry || !pendingDelete) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDeleteEntry(pendingDelete.threadId, pendingDelete.replyId);
      setPendingDelete(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Failed to delete — please try again.");
    } finally {
      setDeleting(false);
    }
  }

  const isEditing = (threadId: string, replyId: string | null) =>
    editing?.threadId === threadId && editing?.replyId === replyId;

  /** Entries the user wrote can be edited; replies without a Drive ID (synthesized
   *  from Gmail notifications or the extension) can't be addressed by the API. */
  const canModify = (fromMe: boolean, replyId: string | null) =>
    !!(onEditEntry || onDeleteEntry) && fromMe && replyId !== "";

  const deleteDialog = (
    <AlertDialog
      open={pendingDelete !== null}
      onOpenChange={(open) => {
        if (!open && !deleting) {
          setPendingDelete(null);
          setDeleteError(null);
        }
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {pendingDelete?.replyId ? "Delete this reply?" : "Delete this comment?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {pendingDelete?.replyId
              ? "This reply will be removed from the document. This can't be undone."
              : "This deletes the whole comment thread, including any replies, from the document. This can't be undone."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {deleteError && <p className="text-sm text-red-600">{deleteError}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={deleting}
            onClick={(e) => {
              // Keep the dialog open until the delete round-trips, so errors
              // are shown here rather than vanishing with the dialog.
              e.preventDefault();
              confirmDelete();
            }}
          >
            {deleting ? "Deleting..." : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  const replyBox = (
    <div ref={replyContainerRef} className="mt-3 pt-3 border-t border-zinc-200">
      {onReply && (
        <>
        {/* Hidden span mirrors textarea font to measure single-line text width */}
        <span
          ref={measureRef}
          className="fixed whitespace-pre text-sm"
          style={{ display: "inline-block", visibility: "hidden", left: "-9999px", top: "-9999px" }}
          aria-hidden="true"
        />
        <textarea
          ref={textareaRef}
          value={replyText}
          onChange={handleChange}
          placeholder="Reply..."
          rows={1}
          className={TEXTAREA_CLASSES}
          style={{ width: "25%", overflow: "hidden" }}
        />
        </>
      )}
      {footerContent}
      {/* flex-wrap lets buttons wrap to a second row at narrow widths instead of
         overflowing the container. Don't use whitespace-nowrap or min-w-fit here —
         min-w-fit was tried earlier but it made the box stretch beyond 90% width
         when suggestion text was long. */}
      <div ref={buttonsRowRef} className={`${onReply ? "mt-2 " : ""}flex flex-wrap items-center gap-2`}>
        {onReply && isSuggestion && (
          // Suggestions: there's no resolve/reopen — an open suggestion is
          // accepted or rejected, and a closed one stays closed (you can still
          // reply to it).
          <>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-3 text-xs"
              title="Reply to this suggestion"
              disabled={replyText.trim().length === 0 || submitting}
              onClick={handleReply}
            >
              Reply
            </Button>
            {!resolved && onAccept && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-3 text-xs"
                title={acceptDisabledReason ?? (replyText.trim() ? "Post the reply and accept this suggestion in the document" : "Accept this suggestion in the document")}
                disabled={submitting || !!acceptDisabledReason}
                onClick={() => handleSuggestionAction(onAccept)}
              >
                Accept
              </Button>
            )}
            {!resolved && onReject && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-3 text-xs"
                title={rejectDisabledReason ?? (replyText.trim() ? "Post the reply and reject this suggestion in the document" : "Reject this suggestion in the document")}
                disabled={submitting || !!rejectDisabledReason}
                onClick={() => handleSuggestionAction(onReject)}
              >
                Reject
              </Button>
            )}
            {onReplyAndArchive && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-3 text-xs"
                title="Reply and archive this suggestion"
                disabled={replyText.trim().length === 0 || submitting}
                onClick={handleReplyAndArchive}
              >
                Reply &amp; Archive
              </Button>
            )}
          </>
        )}
        {onReply && !isSuggestion && (resolved ? (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-3 text-xs"
            title="Reopen this resolved comment"
            disabled={replyText.trim().length === 0 || submitting}
            onClick={handleReopen}
          >
            Reopen
          </Button>
        ) : (
          <>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-3 text-xs"
              title="Reply to this comment"
              disabled={replyText.trim().length === 0 || submitting}
              onClick={handleReply}
            >
              Reply
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-3 text-xs"
              title="Mark this comment as resolved"
              disabled={submitting}
              onClick={handleResolve}
            >
              Resolve
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-3 text-xs"
              title="Reply and archive this comment"
              disabled={replyText.trim().length === 0 || submitting}
              onClick={handleReplyAndArchive}
            >
              Reply &amp; Archive
            </Button>
          </>
        ))}
        {onReply && <span className="text-zinc-300 mx-1">|</span>}
        {onArchive && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-3 text-xs"
            title={isArchived ? "Unhide this comment" : "Hide this comment"}
            onClick={onArchive}
          >
            {isArchived ? "Unarchive" : "Archive"}
          </Button>
        )}
        {onToggleRead && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-3 text-xs"
            title={isRead ? "Mark as unread" : "Mark as read"}
            onClick={onToggleRead}
          >
            {isRead ? "Mark unread" : "Mark read"}
          </Button>
        )}
        {onMute && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-3 text-xs"
            title={isMuted ? "Permanently hidden — click to unhide" : "Permanently hide this comment"}
            onClick={onMute}
          >
            {isMuted ? "Unmute" : "Mute"}
          </Button>
        )}
        <span className="text-zinc-300 mx-1">|</span>
        {commentUrl && (
          <Button variant="outline" size="sm" className="h-7 px-3 text-xs" title={openTitle ?? "Open the document at this comment"} asChild>
            <a href={commentUrl} target={openTarget ?? "_blank"} onClick={onOpenClick}>
              {openLabel ?? "Open"}
            </a>
          </Button>
        )}
        {onRefresh && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-3 text-xs"
            title={refreshTitle ?? "Refresh this thread"}
            onClick={onRefresh}
            disabled={refreshing || refreshDisabled}
          >
            <RefreshCw className={`h-3 w-3 mr-1 ${refreshing ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        )}
      </div>
    </div>
  );

  // Flush strip across the top of a resolved thread. Marks the state without
  // fading the text, and pairs with the "Resolved" marker on the resolving
  // reply at the bottom (only one may be scrolled into view). Shown while
  // loading too, so it doesn't pop in and push the thread down. Its 7px
  // corners are the panel's 8px rounded-lg minus the 1px border.
  const resolvedBar = resolved && (
    <div title={`This ${isSuggestion ? "suggestion" : "comment"} has been resolved`} className="-mx-4 -mt-4 mb-3 rounded-t-[7px] bg-zinc-200 px-4 py-1 text-xs font-semibold text-zinc-700">
      Resolved
    </div>
  );

  /** "(Resolved)" marker for a resolved thread with no reply saying who closed
   *  it (see `inferredResolvedPosition`). The parentheses say it's inferred
   *  from the thread's status rather than from a real resolving reply. */
  const inferredResolvedMarker = (
    <Badge
      tone="grayDark"
      title={isSuggestion
        ? "Suggestion accepted or rejected"
        : "This comment thread is marked resolved"}
    >
      (Resolved)
    </Badge>
  );

  // `resolved` belongs to the whole comment, so only the first thread gets the
  // inferred marker (the panel shows one thread in practice).
  const inferredPos = threads.length > 0 ? inferredResolvedPosition(!!resolved, threads[0].replies) : null;
  const inferredAt = (threadIndex: number) => (threadIndex === 0 ? inferredPos : null);

  // Every branch carries `panelRef`: the panel often mounts into the loading
  // branch, and the width has to be measured whichever one is on screen.
  if (loading) {
    return (
      <div ref={panelRef} className="mx-auto w-[90%] my-3 rounded-lg border bg-zinc-50 p-4">
        {resolvedBar}
        <p className="text-sm text-zinc-400">Loading comments...</p>
      </div>
    );
  }

  if (threads.length === 0) {
    return (
      <div ref={panelRef} className="mx-auto w-[90%] my-3 rounded-lg border bg-zinc-50 p-4">
        {resolvedBar}
        {headerContent}
        <p className="text-sm text-zinc-400">{emptyMessage ?? "Comment thread not available."}</p>
        {footerContent}
        {replyBox}
      </div>
    );
  }

  return (
    <div ref={panelRef} className={`mx-auto w-[90%] my-3 rounded-lg border bg-zinc-50 p-4${isSelected ? " ring-2 ring-blue-400" : ""}`}>
      {resolvedBar}
      {headerContent}
      {/* Click anywhere in the thread body to select the comment in the Google Doc. */}
      <div className={`divide-y divide-zinc-200${onSelectInDoc ? " cursor-pointer" : ""}`} onClick={onSelectInDoc}>
        {threads.map((thread, threadIndex) => (
          <div
            key={thread.id}
            className="py-3 first:pt-0 last:pb-0"
          >
            <div className={thread.fromMe ? "bg-green-50 -mx-4 px-4 pt-2 pb-1 mb-2" : ""}>
              {threadIndex === 0 && (() => {
                const typeLabel = isSuggestion ? "suggestion" : "comment";
                // Compute anchor text warning (at most one):
                // 1. Content deleted (Docs API or extension) → definitive orphaned warning
                // 2. Quoted text not found in document + known not deleted → text changed
                // 3. Quoted text not found in document + no anchor data → uncertain warning
                // Cases 2 and 3 don't apply when the current text is shown.
                let anchorWarning = deletedContentWarning(thread, !!isSuggestion, !!resolved);
                let anchorWarningTitle: string | undefined;
                // The Docs API gives the text a comment is on now (comments on
                // Docs only). It is shown in place of the quoted text, which
                // is a snapshot from when the comment was created, and it
                // needs none of the warnings below about a changed quote.
                const currentQuote = (!isSuggestion && !thread.originalContentDeleted && thread.currentQuotedText) || undefined;
                if (currentQuote === undefined && !anchorWarning && !thread.originalContentDeleted && thread.quotedFileContent?.value && documentText !== undefined) {
                  const trimmed = thread.quotedFileContent.value.replace(/\.{3}$|…$/, "");
                  if (!documentText.toLowerCase().includes(trimmed.toLowerCase())) {
                    if (thread.originalContentDeleted === false) {
                      anchorWarning = `This was the original text when the ${typeLabel} was created.`;
                    } else {
                      anchorWarning = `This text no longer exists in the document. This ${typeLabel} might not be visible.`;
                      anchorWarningTitle = `The quoted text is a snapshot from when the ${typeLabel} was created. If the text has been deleted, the ${typeLabel} thread may not be visible when viewing the document.`;
                    }
                  }
                }
                return <>
                  {(currentQuote || thread.quotedFileContent?.value) && (
                    <div className="mb-2">
                      <div className="rounded border-l-2 border-zinc-300 bg-zinc-100 px-3 py-1.5">
                        {!currentQuote && thread.quotedFileContent?.mimeType === "text/html" ? (
                          <p className="text-xs text-zinc-500 whitespace-pre-wrap [&_a]:text-blue-600 [&_a]:underline" dangerouslySetInnerHTML={{ __html: sanitizeHtml(thread.quotedFileContent.value) }} />
                        ) : (
                          <p className="text-xs text-zinc-500 whitespace-pre-wrap">{currentQuote ?? thread.quotedFileContent?.value}</p>
                        )}
                      </div>
                    </div>
                  )}
                  {anchorWarning && (
                    <p className="mb-2 text-xs text-amber-600" title={anchorWarningTitle}>{anchorWarning}</p>
                  )}
                </>;
              })()}
              {/* Rail wraps only the author line and text — not the quoted
                  document snippet above, which isn't a message. */}
              <div className={cn("group/msg", railClass(isUnread(threadIndex, 0)))}>
                <div className="flex items-center gap-2">
                  <span className={`text-sm ${authorWeight(isUnread(threadIndex, 0))} text-zinc-900`}>
                    {thread.author}
                  </span>
                  <FriendlyDate date={thread.createdTime} className="text-xs text-zinc-400" />
                  {inferredAt(threadIndex) === 0 && inferredResolvedMarker}
                  {/* A suggestion's first entry is the suggestion itself — the
                      Docs API can't edit or delete it, only its replies. */}
                  {!isSuggestion && canModify(thread.fromMe, null) && (
                    <EntryMenu
                      label="comment"
                      onEdit={onEditEntry && (() => startEdit(thread.id, null, thread.content))}
                      onDelete={onDeleteEntry && (() => setPendingDelete({ threadId: thread.id, replyId: null }))}
                    />
                  )}
                  {readPointButton(threadIndex, 0, thread)}
                </div>
                {isEditing(thread.id, null) ? (
                  <EntryEditor
                    value={editText}
                    onChange={setEditText}
                    onSave={saveEdit}
                    onCancel={cancelEdit}
                    saving={editSaving}
                    error={editError}
                  />
                ) : (
                  <CommentContent htmlContent={thread.htmlContent} content={thread.content} searchFilter={searchFilter ?? ""} className="mt-1 text-sm text-zinc-700 whitespace-pre-wrap" />
                )}
              </div>
            </div>

            {thread.replies.map((reply, i) => {
              if (isHidden(threadIndex, i + 1)) {
                // Only the first folded message draws the rule; the rest render
                // nothing at all rather than an empty wrapper.
                const divider = hiddenDivider(threadIndex, i + 1);
                return divider && <div key={i}>{divider}</div>;
              }
              const unread = isUnread(threadIndex, i + 1);
              // Rendered whether or not the run is currently folded, so the
              // reveal can measure the same point before and after.
              const isFoldBoundary = threadIndex === 0 && foldEnd > 0 && i === foldEnd;
              return (
                <div key={i}>
                  {isFoldBoundary && <div ref={foldBoundaryRef} />}
                  {unreadDivider(threadIndex, i + 1, thread)}
                  <div className={`mt-2 ml-8 ${reply.fromMe ? "bg-green-50 -mr-4 pr-4 pt-2 pb-1" : ""}`}>
                    <div className={cn("group/msg", railClass(unread))}>
                      <div className="flex items-center gap-2">
                        <span className={`text-sm ${authorWeight(unread)} text-zinc-900`}>
                          {reply.author}
                        </span>
                        <FriendlyDate date={reply.createdTime} className="text-xs text-zinc-400" />
                        {reply.action === "resolve" && (
                          <Badge tone="grayDark" title={`This ${reply.content?.trim() ? "reply " : ""}resolves the comment`}>
                            Resolved
                          </Badge>
                        )}
                        {reply.action === "reopen" && (
                          <Badge tone="green" title={`This ${reply.content?.trim() ? "reply " : ""}reopens the comment`}>
                            Reopened
                          </Badge>
                        )}
                        {reply.action === "accept" && (
                          <Badge tone="green" title="Suggestion accepted">
                            Accepted
                          </Badge>
                        )}
                        {reply.action === "reject" && (
                          <Badge tone="red" title="Suggestion rejected">
                            Rejected
                          </Badge>
                        )}
                        {inferredAt(threadIndex) === i + 1 && inferredResolvedMarker}
                        {/* Resolve/reopen markers carry no text of their own, so
                            there's nothing to edit on them. */}
                        {!reply.action && canModify(reply.fromMe, reply.id) && (
                          <EntryMenu
                            label="reply"
                            onEdit={onEditEntry && (() => startEdit(thread.id, reply.id, reply.content))}
                            onDelete={onDeleteEntry && (() => setPendingDelete({ threadId: thread.id, replyId: reply.id }))}
                          />
                        )}
                        {readPointButton(threadIndex, i + 1, thread)}
                      </div>
                      {isEditing(thread.id, reply.id) ? (
                        <EntryEditor
                          value={editText}
                          onChange={setEditText}
                          onSave={saveEdit}
                          onCancel={cancelEdit}
                          saving={editSaving}
                          error={editError}
                        />
                      ) : (
                        reply.content && <CommentContent htmlContent={reply.htmlContent} content={reply.content} searchFilter={searchFilter ?? ""} className="mt-0.5 text-sm text-zinc-700 whitespace-pre-wrap" />
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {replyBox}
      {deleteDialog}
    </div>
  );
}
