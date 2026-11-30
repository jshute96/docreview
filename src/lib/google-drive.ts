import { drive as createDrive, type drive_v3 } from "@googleapis/drive";
import { docs as createDocs, type docs_v1 } from "@googleapis/docs";
import { OAuth2Client } from "google-auth-library";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { DocRole, SuggestionType } from "@prisma/client";
import { OFFLINE_MODE, OfflineModeError } from "@/lib/offline";
import { logError, logWarning, logInfo } from "@/lib/log";
import { withProgressLogging } from "./promise-utils";
import { formatDate } from "./utils";
import { GoogleMimeType, SUPPORTED_MIME_TYPES } from "@/lib/mime-types";
import { parseSuggestionThread, SUGGESTION_THREAD_FIELDS, type SuggestionThreadData } from "@/lib/docs-suggestion-threads";

export { SUPPORTED_MIME_TYPES };

/** Detect expired/revoked OAuth refresh token (Google returns 400 invalid_grant) */
export function isInvalidGrantError(err: unknown): boolean {
  if (err instanceof Error && err.message?.includes("invalid_grant")) return true;
  return isDriveErrorCode(err, 400) && String(err).includes("invalid_grant");
}

/**
 * Return true when `err` looks like a Google API error with the given HTTP code.
 * Googleapis typically sets `err.code` to a number, but sometimes it's the
 * stringified number, and some error paths use `err.status` instead — this
 * helper checks both so callers don't have to repeat the pattern.
 */
export function isDriveErrorCode(err: unknown, code: number): boolean {
  if (!err || typeof err !== "object") return false;
  const codeField = (err as { code?: number | string }).code;
  if (codeField === code || codeField === String(code)) return true;
  const statusField = (err as { status?: number | string }).status;
  return statusField === code || statusField === String(code);
}

/**
 * Extract the numeric HTTP error code from a Google API error, checking
 * `err.code` first and falling back to `err.status`. Returns undefined when
 * neither field parses as a number.
 */
export function getDriveErrorCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  for (const key of ["code", "status"] as const) {
    const v = (err as Record<string, unknown>)[key];
    if (typeof v === "number") return v;
    if (typeof v === "string") {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

const REAUTH_MESSAGE = "Google authorization expired. Please sign out and sign back in.";

/** If err is an invalid_grant error, return a 401 NextResponse; otherwise return null. */
export function invalidGrantResponse(err: unknown): NextResponse | null {
  if (!isInvalidGrantError(err)) return null;
  logWarning("[Auth] Google authorization expired (invalid_grant)");
  return NextResponse.json({ error: REAUTH_MESSAGE }, { status: 401 });
}

const BARE_DOC_ID_RE = /^[a-zA-Z0-9_-]{20,}$/;

export function parseGoogleDocId(url: string): string | null {
  let trimmed = url.trim();
  if (BARE_DOC_ID_RE.test(trimmed)) return trimmed;

  // Unwrap Google redirect URLs (e.g. google.com/url?q=<actual-url>&sa=D&...)
  // Google wraps outbound links in Docs/Sheets through this redirect service.
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.hostname === "google.com" || parsed.hostname.endsWith(".google.com")) &&
      parsed.pathname === "/url" &&
      parsed.searchParams.has("q")
    ) {
      trimmed = parsed.searchParams.get("q")!;
    }
  } catch { /* not a valid URL, continue */ }

  // Try /d/ID pattern
  const dMatch = trimmed.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (dMatch?.[1]) return dMatch[1];

  // Try ?id=ID pattern (for drive.google.com/open?id=ID)
  try {
    const parsedUrl = new URL(trimmed);
    const idParam = parsedUrl.searchParams.get("id");
    if (idParam && BARE_DOC_ID_RE.test(idParam)) {
      return idParam;
    }
  } catch {
    // Not a valid full URL, skip searchParam check
  }

  return null;
}

/** Build a Drive URL for a file, preferring webViewLink when available. */
export function driveUrlFor(fileId: string, webViewLink?: string | null): string {
  return webViewLink ?? `https://docs.google.com/document/d/${fileId}/edit`;
}

export async function getDriveClient(userId: string) {
  if (OFFLINE_MODE) throw new OfflineModeError("getDriveClient");

  const account = await prisma.account.findFirst({
    where: { userId, provider: "google" },
  });

  if (!account?.access_token) {
    throw new Error("No Google account found for user");
  }

  const oauth2Client = new OAuth2Client(
    process.env.AUTH_GOOGLE_ID,
    process.env.AUTH_GOOGLE_SECRET
  );

  oauth2Client.setCredentials({
    access_token: account.access_token,
    refresh_token: account.refresh_token ?? undefined,
    expiry_date: account.expires_at ? account.expires_at * 1000 : undefined,
  });

  // Persist refreshed tokens back to DB
  oauth2Client.on("tokens", async (tokens) => {
    try {
      await prisma.account.update({
        where: { id: account.id },
        data: {
          access_token: tokens.access_token ?? account.access_token,
          refresh_token: tokens.refresh_token ?? account.refresh_token,
          expires_at: tokens.expiry_date
            ? Math.floor(tokens.expiry_date / 1000)
            : account.expires_at,
        },
      });
    } catch (err) {
      logError("[Auth] Failed to persist refreshed tokens:", err);
    }
  });

  return oauth2Client;
}

export function createDriveService(auth: Awaited<ReturnType<typeof getDriveClient>>) {
  return createDrive({ version: "v3", auth });
}

export interface DriveDoc {
  googleDocId: string;
  title: string;
  driveUrl: string;
  mimeType: string;
  role: DocRole;
  lastModifiedInDrive: Date | null;
  createdTimeInDrive: Date | null;
}

// Returns the subset of googleDocIds that are deleted (trashed, permanently deleted)
// and the subset that are permission-denied (403).
// Runs all files.get calls in parallel rather than sequentially.
export async function findDeletedOrDeniedDocIds(
  userId: string,
  googleDocIds: string[]
): Promise<{ trashedIds: Set<string>; deletedIds: Set<string>; permissionDeniedIds: Set<string> }> {
  if (googleDocIds.length === 0) return { trashedIds: new Set(), deletedIds: new Set(), permissionDeniedIds: new Set() };

  const auth = await getDriveClient(userId);
  const drive = createDrive({ version: "v3", auth });

  const results = await Promise.all(
    googleDocIds.map(async (id) => {
      const t0 = Date.now();
      try {
        const res = await drive.files.get({ fileId: id, fields: "trashed", supportsAllDrives: true });
        const trashed = res.data.trashed === true;
        logInfo(`[Drive] files.get ${id} → ${trashed ? "trashed" : "ok"} (${Date.now() - t0}ms)`);
        return { id, status: trashed ? "trashed" as const : "ok" as const };
      } catch (err: unknown) {
        if (isDriveErrorCode(err, 404)) {
          logWarning(`[Drive] files.get ${id} → not found (${Date.now() - t0}ms)`);
          return { id, status: "deleted" as const };
        }
        if (isDriveErrorCode(err, 403)) {
          logWarning(`[Drive] files.get ${id} → permission denied (${Date.now() - t0}ms)`);
          return { id, status: "denied" as const };
        }
        logError(`[Drive] files.get ${id} → transient error (skipping, ${Date.now() - t0}ms):`, err);
        return { id, status: "ok" as const };
      }
    })
  );

  return {
    trashedIds: new Set(results.filter((r) => r.status === "trashed").map((r) => r.id)),
    deletedIds: new Set(results.filter((r) => r.status === "deleted").map((r) => r.id)),
    permissionDeniedIds: new Set(results.filter((r) => r.status === "denied").map((r) => r.id)),
  };
}

export interface DriveComment {
  id: string;
  resolved: boolean;
  isThreadAuthor: boolean;
  isReplyAuthor: boolean;
  iResolvedIt: boolean;
  isRead: boolean;
  assignedToMe: boolean;
  mentionedMe: boolean;
  mentionedMeUnreplied: boolean;
  driveCreatedAt: Date | null;
  driveModifiedAt: Date | null;
  /** Live replies only. The thread's display total is this + 1. */
  replyCount: number;
  /** Every reply slot Drive returned, tombstones included. Monotonic. */
  replySlotCount: number;
  /** Per-slot tombstone flags, so read tracking can convert between slot and
   *  render positions. Its length is `replySlotCount`. */
  replyDeleted: boolean[];
  /** The three flag arrays below are *slot*-indexed, so `.slice(replySlotCount)`
   *  picks out exactly the replies added since the last sync. A tombstone
   *  contributes false to all three: Drive strips a deleted reply's author and
   *  mentions, and a message that no longer exists shouldn't ping anyone. */
  replyAuthorMeFlags: boolean[];
  replyMentionedMeFlags: boolean[];
  replyAssignedToMeFlags: boolean[];
}

// Derives ownership/participation flags from a Drive comment's author and replies.
export function deriveCommentFlags(
  author: { me?: boolean | null } | undefined | null,
  replies: { action?: string | null; author?: { me?: boolean | null } | null }[]
): { isThreadAuthor: boolean; isReplyAuthor: boolean; iResolvedIt: boolean; isRead: boolean } {
  const isThreadAuthor = author?.me === true;
  const isReplyAuthor = replies.some(
    (r) => r.author?.me === true
  );
  const lastResolveReply = [...replies]
    .reverse()
    .find((r) => r.action === "resolve");
  const iResolvedIt = lastResolveReply?.author?.me === true;
  const isRead = replies.length > 0
    ? replies[replies.length - 1].author?.me === true
    : author?.me === true;
  return { isThreadAuthor, isReplyAuthor, iResolvedIt, isRead };
}

/**
 * Compute mentionedMeUnreplied from per-reply mention and authorship flags.
 * Shared by parseDriveComment (Drive API data) and computeMentionFlags
 * (extension DOM data) — keep them in sync.
 *
 * Logic: find the last reply that @mentions the user. If no reply after that
 * is authored by the user, the mention is "unreplied". If only the top-level
 * comment mentions the user (no reply mentions), unreplied means the user
 * has never replied at all.
 */
export function computeMentionedMeUnreplied(
  topLevelMentioned: boolean,
  replyMentionedFlags: boolean[],
  replyAuthorMeFlags: boolean[],
): boolean {
  const anyReplyMention = replyMentionedFlags.some(Boolean);
  if (!topLevelMentioned && !anyReplyMention) return false;

  let lastMentionIdx = -1;
  for (let i = replyMentionedFlags.length - 1; i >= 0; i--) {
    if (replyMentionedFlags[i]) { lastMentionIdx = i; break; }
  }
  if (lastMentionIdx === -1 && topLevelMentioned) {
    // Only the top-level comment mentions the user
    return !replyAuthorMeFlags.some(Boolean);
  }
  if (lastMentionIdx >= 0) {
    const hasMyReplyAfter = replyAuthorMeFlags.slice(lastMentionIdx + 1).some(Boolean);
    return !hasMyReplyAfter;
  }
  return false;
}

// Raw Drive API comment shape — loose type covering the superset of fields
// that fetchCommentData may request.  Used only by the parsing helpers below.
export type RawDriveComment = {
  id?: string | null;
  resolved?: boolean | null;
  deleted?: boolean | null;
  content?: string | null;
  htmlContent?: string | null;
  quotedFileContent?: { mimeType?: string | null; value?: string | null } | null;
  createdTime?: string | null;
  modifiedTime?: string | null;
  author?: { me?: boolean | null; displayName?: string | null } | null;
  assigneeEmailAddress?: string | null;
  mentionedEmailAddresses?: string[] | null;
  replies?: Array<{
    id?: string | null;
    deleted?: boolean | null;
    content?: string | null;
    htmlContent?: string | null;
    createdTime?: string | null;
    action?: string | null;
    author?: { me?: boolean | null; displayName?: string | null } | null;
    assigneeEmailAddress?: string | null;
    mentionedEmailAddresses?: string[] | null;
  }> | null;
};

/** Replies that still exist. A deleted reply keeps its slot in the Drive
 *  response with `deleted: true` and its content stripped; Google Docs hides
 *  those, so Docreview does too — and they must not count toward replyCount. */
export function liveReplies(c: RawDriveComment): NonNullable<RawDriveComment["replies"]> {
  return (c.replies ?? []).filter((r) => r.deleted !== true);
}

// Parses a raw Drive comment into a DriveComment (sync metadata).
//
// Two views of the replies are needed and they answer different questions.
// `slots` (tombstones included) carries positions: it's monotonic, so counting
// and slicing against it can't be fooled by a delete. `replies` (live only)
// carries meaning: who wrote what, who acted last, who the thread is assigned
// to — none of which survives on a tombstone.
function parseDriveComment(c: RawDriveComment, emailLower?: string): DriveComment {
  const slots = c.replies ?? [];
  const replies = liveReplies(c);
  const flags = deriveCommentFlags(c.author, replies);

  // Determine current assignee from the initial assignment (top-level field)
  // plus the most recent reassignment reply. Note: the Drive API only populates
  // assigneeEmailAddress when the assignee is the authenticated user, so we
  // can't detect when a comment is reassigned away from us — the new assignee's
  // email is hidden. In practice this means assignedToMe can only detect "was
  // ever assigned to me", not "is currently assigned to me".
  let assigneeEmail = c.assigneeEmailAddress?.toLowerCase();
  for (let i = replies.length - 1; i >= 0; i--) {
    if (replies[i].assigneeEmailAddress) {
      assigneeEmail = replies[i].assigneeEmailAddress!.toLowerCase();
      break;
    }
  }
  const assignedToMe = emailLower ? assigneeEmail === emailLower : false;
  const mentionedMe = emailLower
    ? (c.mentionedEmailAddresses ?? []).some((e) => e.toLowerCase() === emailLower)
    : false;
  // Slot-indexed: a tombstone has no author, mentions or assignee, so it
  // contributes false to each. See DriveComment.
  const replyAuthorMeFlags = slots.map((r) => r.author?.me === true);
  const replyMentionedMeFlags = slots.map((r) =>
    emailLower
      ? (r.mentionedEmailAddresses ?? []).some(
            (e) => e.toLowerCase() === emailLower
          )
      : false
  );
  const replyAssignedToMeFlags = slots.map((r) =>
    emailLower
      ? r.assigneeEmailAddress?.toLowerCase() === emailLower
      : false
  );

  const mentionedMeUnreplied = computeMentionedMeUnreplied(
    mentionedMe, replyMentionedMeFlags, replyAuthorMeFlags,
  );

  const effectiveMentionedMe = assignedToMe ? false : mentionedMe;
  const effectiveReplyMentionedMeFlags = assignedToMe
    ? replyMentionedMeFlags.map(() => false)
    : replyMentionedMeFlags;

  return {
    id: c.id!,
    resolved: c.resolved === true,
    ...flags,
    assignedToMe,
    mentionedMe: effectiveMentionedMe,
    mentionedMeUnreplied: assignedToMe ? false : mentionedMeUnreplied,
    driveCreatedAt: c.createdTime ? new Date(c.createdTime) : null,
    driveModifiedAt: c.modifiedTime ? new Date(c.modifiedTime) : null,
    replyCount: replies.length,
    replySlotCount: slots.length,
    replyDeleted: slots.map((r) => r.deleted === true),
    replyAuthorMeFlags,
    replyMentionedMeFlags: effectiveReplyMentionedMeFlags,
    replyAssignedToMeFlags,
  };
}

// Parses a raw Drive comment into a CommentThread (UI display).
// Returns null if the comment has no content (deleted/empty comment).
//
// Deleted replies are kept in `replies`, flagged rather than dropped: they hold
// the slot positions the stored read boundary is counted against. They carry no
// author or content and are never drawn — the client filters them out at the
// point it converts the boundary into a render position.
function parseCommentThread(c: RawDriveComment): CommentThread | null {
  if (c.content == null || c.deleted === true) return null;
  const replies = c.replies ?? [];

  const threadReplies: ThreadReply[] = replies.map((r) => ({
    id: r.id ?? "",
    author: r.author?.displayName ?? "Unknown",
    fromMe: r.author?.me === true,
    content: r.content ?? "",
    ...(r.htmlContent ? { htmlContent: r.htmlContent } : {}),
    createdTime: r.createdTime ?? "",
    ...(r.action === "resolve" || r.action === "reopen" ? { action: r.action } : {}),
    ...(r.deleted === true ? { deleted: true } : {}),
  }));

  return {
    id: c.id!,
    author: c.author?.displayName ?? "Unknown",
    fromMe: c.author?.me === true,
    content: c.content,
    ...(c.htmlContent ? { htmlContent: c.htmlContent } : {}),
    createdTime: c.createdTime ?? "",
    ...(c.modifiedTime ? { modifiedTime: c.modifiedTime } : {}),
    resolved: c.resolved === true,
    replies: threadReplies,
    quotedFileContent: extractQuotedFileContent(c.quotedFileContent, c.id),
  };
}

/** Options for fetchCommentData — at least one of sync/threads must be true. */
export interface FetchCommentDataOptions {
  /** Return DriveComment[] for DB sync (requires sync-specific fields: assignee, mentions). */
  sync?: boolean;
  /** Return CommentThread[] for UI display (requires content, displayName, quotedFileContent). */
  threads?: boolean;
  /** User email — needed when sync is true, for assignee/mention detection. */
  userEmail?: string;
}

/** Result of fetchCommentData — fields are present based on the options passed. */
export interface CommentDataResult {
  comments?: DriveComment[];
  threads?: CommentThread[];
  /** Set on the threads-only path when Drive refused comment access, so the
   *  caller can tell "no comments" apart from "comments not visible". */
  permissionDenied?: boolean;
}

/** `files.get` fields needed by {@link commentsAreHidden}. */
export const COMMENT_VISIBILITY_FIELDS = "capabilities(canComment)";

/**
 * Whether Drive is withholding this doc's comments from the user, as opposed to
 * the doc genuinely having none. Two shapes of the same condition:
 *  - `comments.list` returns 403 (reported as `permissionDenied`), or
 *  - the call succeeds but returns nothing while `capabilities.canComment` is
 *    false. View-only access hides comments instead of refusing the call, so an
 *    empty list on its own can't be told apart from a doc with no comments.
 *
 * The second rule is deliberately conservative: it also catches a view-only doc
 * that simply has no comments, and anything else that clears the capability. For
 * a user who can't comment, "click Refresh to sync" is wrong advice either way.
 *
 * A non-empty result means we can see comments, whatever the capability says.
 * Undefined `threadCount` means threads weren't requested — nothing to judge.
 */
export function commentsAreHidden(opts: {
  permissionDenied?: boolean;
  canComment?: boolean | null;
  threadCount: number | undefined;
}): boolean {
  if (opts.permissionDenied) return true;
  return opts.canComment === false && opts.threadCount === 0;
}

// Builds the per-comment Drive API fields string based on which outputs are
// needed. Used by both comments.list (via buildCommentListFields) and comments.get.
// sync-only: lean metadata fields. threads-only: content/display fields.
// Both: superset of all fields.
function buildCommentFields(options: FetchCommentDataOptions): string {
  const { sync, threads } = options;
  // Author fields
  const authorFields = threads ? "me, displayName" : "me";
  // Reply fields. `id` is needed to edit/delete a specific reply; `deleted` to
  // tell a tombstone from a live reply — both comments.list and comments.get
  // omit tombstones entirely unless includeDeleted is set, which we do set.
  const replyParts = ["id", "deleted", "action", `author(${authorFields})`];
  if (threads) replyParts.push("content", "htmlContent", "createdTime");
  if (sync) replyParts.push("assigneeEmailAddress", "mentionedEmailAddresses");
  // Comment fields
  const commentParts = [
    "id", "resolved", "deleted", "createdTime", "modifiedTime",
    `author(${authorFields})`,
    `replies(${replyParts.join(", ")})`,
  ];
  if (threads) commentParts.push("content", "htmlContent", "quotedFileContent(mimeType, value)");
  if (sync) commentParts.push("assigneeEmailAddress", "mentionedEmailAddresses");

  return commentParts.join(", ");
}

// Wraps per-comment fields for comments.list (adds pagination token).
function buildCommentListFields(options: FetchCommentDataOptions): string {
  return `nextPageToken, comments(${buildCommentFields(options)})`;
}

/**
 * Fetches comment data from the Drive API with only the fields needed by the
 * requested outputs. Single entry point for all comments.list calls —
 * field string is built dynamically based on which outputs are needed.
 */
export async function fetchCommentData(
  auth: Awaited<ReturnType<typeof getDriveClient>>,
  googleDocId: string,
  options: FetchCommentDataOptions = { threads: true },
): Promise<CommentDataResult> {
  const { sync, threads } = options;
  const drive = createDrive({ version: "v3", auth });
  const t0 = Date.now();
  const emailLower = options.userEmail?.toLowerCase();
  const fields = buildCommentListFields(options);

  const commentsList: DriveComment[] = [];
  const threadsList: CommentThread[] = [];
  let pageToken: string | undefined;

  // Label for logging — indicates which outputs were requested
  const mode = sync && threads ? "unified" : sync ? "sync" : "threads";

  try {
    do {
      const res = await withProgressLogging(
        drive.comments.list({
          fileId: googleDocId,
          fields,
          pageSize: 100,
          // Tombstones for deleted comments and replies. One flag covers both
          // levels. Deleted *threads* are filtered out below; deleted *replies*
          // are what keeps read positions stable (see src/lib/read-state.ts).
          includeDeleted: true,
          ...(pageToken ? { pageToken } : {}),
        }),
        `[Drive] comments.list ${googleDocId} (${mode}${pageToken ? " page" : ""})`
      );

      for (const c of res.data.comments ?? []) {
        if (!c.id) continue;
        // A deleted thread is gone as far as Docreview is concerned: its head
        // comment has no content left, and deleting a head takes every reply
        // with it. Skipping it here keeps `includeDeleted` from resurrecting
        // rows that sync would otherwise delete for being absent.
        if (c.deleted === true) continue;
        const raw = c as RawDriveComment;
        if (sync) commentsList.push(parseDriveComment(raw, emailLower));
        if (threads) {
          const thread = parseCommentThread(raw);
          if (thread) threadsList.push(thread);
        }
      }

      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  } catch (err) {
    // When only fetching threads (UI display), gracefully return empty on
    // permission denied — the user can still see the doc, just not comments.
    // When sync is requested, let the error propagate so syncComments can
    // handle it (e.g. stamping sync time, flagging permissionDenied).
    if (isDriveErrorCode(err, 403) && threads && !sync) {
      logWarning(`[Drive] Permission denied for comments on ${googleDocId}.`);
      return { threads: [], permissionDenied: true };
    }
    throw err;
  }

  const parts: string[] = [];
  if (sync) parts.push(`${commentsList.length} comments`);
  if (threads) parts.push(`${threadsList.length} threads`);
  logInfo(`[Drive] comments.list ${googleDocId} (${mode}) → ${parts.join(", ")} (${Date.now() - t0}ms)`);

  return {
    ...(sync ? { comments: commentsList } : {}),
    ...(threads ? { threads: threadsList } : {}),
  };
}

export interface DriveSuggestion {
  id: string;
  suggestionType: SuggestionType;
  insertedText: string;
  deletedText: string;
  /** Human-readable description for non-text suggestions (e.g. "Format: Bold", "Add link: ..."). */
  description?: string;
}

export interface SuggestionContent {
  insertedText: string;
  deletedText: string;
  /** Human-readable description for non-text suggestions (e.g. "Format: Bold", "Add link: ..."). */
  description?: string;
  /** The text that a non-text suggestion applies to (e.g. the text being reformatted). */
  anchorText?: string;
}

/**
 * Why `suggestions` came back empty when it wasn't because the doc has none.
 * The parallel of `permissionDenied` on {@link CommentDataResult}: an empty
 * array alone can't be told apart from "we weren't allowed to look".
 *  - `denied` — Drive refused the document or its suggestions. Won't change on
 *    a retry, so callers should stop asking rather than treat it as an outage.
 *  - `error` — the call failed for some other reason (transient).
 */
export type SuggestionsUnavailable = "denied" | "error";

/** Result of fetchDocData — always returns all fields from a single documents.get call. */
export interface DocDataResult {
  /** Full document text (with suggestion text inlined). Null on permission error. */
  documentText: string | null;
  /** Suggestion content keyed by suggestion ID — for UI display (diffs). */
  suggestionContent: Record<string, SuggestionContent>;
  /** DriveSuggestion[] — for DB sync (type classification + content hashing). */
  suggestions: DriveSuggestion[];
  /** Set when `suggestions` is empty because we couldn't read them, not because
   *  the doc has none. Absent means the empty list is authoritative — callers
   *  may conclude every suggestion they know about has been closed. */
  suggestionsUnavailable?: SuggestionsUnavailable;
  /** Every suggestion thread in the doc, open and closed, from the Docs API's
   *  `suggestions[]` (see docs-suggestion-threads.ts). Undefined when the
   *  threads couldn't be read — the Docs API refused `commentsViewMode` (403)
   *  and the call was retried without it — so callers fall back to the
   *  body-only `suggestions` list. An empty array is authoritative. */
  suggestionThreads?: SuggestionThreadData[];
}

/**
 * Generate a human-readable description from a Docs API SuggestedTextStyle change.
 * Handles all 11 fields from the TextStyleSuggestionState API object:
 * bold, italic, underline, strikethrough, smallCaps, baselineOffset,
 * fontSize, weightedFontFamily, foregroundColor, backgroundColor, link.
 * Returns null if the change can't be described.
 */
function describeTextStyleChange(change: docs_v1.Schema$SuggestedTextStyle): string | null {
  const state = change.textStyleSuggestionState;
  const style = change.textStyle;
  if (!state || !style) return null;

  const parts: string[] = [];

  // Link changes imply underline/color changes — show just the link.
  if (state.linkSuggested) {
    const url = style.link?.url;
    parts.push(url ? `Add link: ${url}` : "Remove link");
    return parts.join(", ");
  }

  if (state.boldSuggested) parts.push(style.bold ? "Bold" : "Remove bold");
  if (state.italicSuggested) parts.push(style.italic ? "Italic" : "Remove italic");
  if (state.underlineSuggested) parts.push(style.underline ? "Underline" : "Remove underline");
  if (state.strikethroughSuggested) parts.push(style.strikethrough ? "Strikethrough" : "Remove strikethrough");
  if (state.smallCapsSuggested) parts.push(style.smallCaps ? "Small caps" : "Remove small caps");
  if (state.baselineOffsetSuggested) {
    const offset = style.baselineOffset;
    parts.push(offset === "SUPERSCRIPT" ? "Superscript" : offset === "SUBSCRIPT" ? "Subscript" : "Normal baseline");
  }
  if (state.fontSizeSuggested) parts.push("Font size");
  if (state.weightedFontFamilySuggested) parts.push("Font");
  if (state.foregroundColorSuggested) parts.push("Text color");
  if (state.backgroundColorSuggested) parts.push("Highlight");

  return parts.length > 0 ? parts.join(", ") : "Format change";
}

/**
 * Fetches document data via the Docs API — a single documents.get call that
 * returns document text, suggestion content (for UI), and DriveSuggestion[]
 * (for DB sync). Single entry point for all documents.get calls.
 *
 * Uses SUGGESTIONS_INLINE so both pending insertions and deletions are visible
 * alongside the base text. This means documentText includes suggestion text —
 * anchor-text matching may give false results if a suggestion overlaps the
 * anchor region, but the consequence is only a spurious "not found" warning.
 */
export async function fetchDocData(
  auth: Awaited<ReturnType<typeof getDriveClient>>,
  googleDocId: string,
  /** Needed to detect @-mentions of the user in suggestion thread replies. */
  userEmail?: string,
): Promise<DocDataResult> {
  const docs = createDocs({ version: "v1", auth });
  const t0 = Date.now();

  // Use includeTabsContent to get content from ALL tabs, not just the first.
  // When true, document.body is empty and content lives in document.tabs[].
  //
  // The fields spec must explicitly include table and tableOfContents paths
  // so we get text from inside tables and TOCs. The Docs API fields syntax
  // doesn't support recursion, so we nest to a fixed depth (tables inside
  // tables are rare but possible — 2 levels covers practical documents).
  const textRunFields = "textRun(content,suggestedInsertionIds,suggestedDeletionIds,suggestedTextStyleChanges)";
  const textRunFieldsNoSuggestions = "textRun(content)";
  const paraFields = (tr: string) => `paragraph(elements(${tr}))`;
  // Build nested content fields: paragraph + table(tableRows/tableCells/content(...)) + tableOfContents(content(...))
  // Each level of nesting includes paragraph, table, and tableOfContents.
  function contentFields(tr: string, depth: number): string {
    const parts = [paraFields(tr)];
    if (depth > 0) {
      parts.push(`table(tableRows(tableCells(content(${contentFields(tr, depth - 1)}))))`);
      parts.push(`tableOfContents(content(${contentFields(tr, depth - 1)}))`);
    }
    return parts.join(",");
  }
  // tabProperties(title) names the tab each suggestion lives in.
  const tabsFields =
    `tabs(tabProperties(title),documentTab(body(content(${contentFields(textRunFields, 2)}))))`;
  const tabsFieldsNoSuggestions =
    `tabs(documentTab(body(content(${contentFields(textRunFieldsNoSuggestions, 2)}))))`;

  let res;
  let suggestionsUnavailable: SuggestionsUnavailable | undefined;
  // First try with the suggestion threads (commentsViewMode=INCLUDED). The Docs
  // API answers 403 when the user can't view comments; that's no reason to lose
  // the body, so a 403 falls through to the request this function made before
  // threads existed, which has its own handling for "can't see suggestions
  // either". Anything else is handled by that same path's error handling.
  let threadsRequested = false;
  try {
    res = await withProgressLogging(
      docs.documents.get({
        documentId: googleDocId,
        includeTabsContent: true,
        suggestionsViewMode: "SUGGESTIONS_INLINE",
        commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED",
        fields: `${tabsFields},${SUGGESTION_THREAD_FIELDS}`,
      }),
      `[Docs] documents.get ${googleDocId} (with threads)`
    );
    threadsRequested = true;
  } catch (err) {
    if (isInvalidGrantError(err)) {
      logWarning(`[Docs] documents.get ${googleDocId} failed: invalid_grant (${Date.now() - t0}ms)`);
      throw err;
    }
    if (isDriveErrorCode(err, 403)) {
      logWarning(`[Docs] Suggestion threads unavailable for ${googleDocId} (code 403), retrying without them.`);
    } else {
      // Not a refusal: let the legacy request below retry it once and apply
      // its own transient/permanent classification to whatever happens.
      logWarning(`[Docs] documents.get ${googleDocId} (with threads) failed (${Date.now() - t0}ms), retrying without threads: ${(err as { message?: string }).message ?? err}`);
    }
  }
  if (!res) try {
    res = await withProgressLogging(
      docs.documents.get({
        documentId: googleDocId,
        includeTabsContent: true,
        suggestionsViewMode: "SUGGESTIONS_INLINE",
        fields: tabsFields,
      }),
      `[Docs] documents.get ${googleDocId}`
    );
  } catch (err) {
    // An expired OAuth token isn't a property of this doc — surface it so the
    // route returns 401 (reauth prompt) instead of an empty 200. Don't pass
    // the raw error to the logger: gaxios includes the refresh token in it.
    if (isInvalidGrantError(err)) {
      logWarning(`[Docs] documents.get ${googleDocId} failed: invalid_grant (${Date.now() - t0}ms)`);
      throw err;
    }
    const message = (err as { message?: string }).message ?? "";
    // If we have view-only access but no permission for comments/suggestions,
    // Google might fail the entire call. Retry without asking for suggestions.
    if (
      isDriveErrorCode(err, 403) &&
      message.includes("permission to access the document suggestions")
    ) {
      logWarning(
        `[Docs] Permission denied for suggestions on ${googleDocId}, retrying without suggestions.`
      );
      // The retry succeeds and yields real text, but with no suggestion fields
      // requested we learn nothing about suggestions — not even that there are
      // none. Flag it so callers don't read the empty list as authoritative.
      suggestionsUnavailable = "denied";
      try {
        res = await withProgressLogging(
          docs.documents.get({
            documentId: googleDocId,
            includeTabsContent: true,
            fields: tabsFieldsNoSuggestions,
          }),
          `[Docs] documents.get ${googleDocId} (no suggestions)`
        );
      } catch (innerErr) {
        logError(
          `[Docs] documents.get ${googleDocId} failed even without suggestions (${
            Date.now() - t0
          }ms):`,
          innerErr
        );
        return { documentText: null, suggestionContent: {}, suggestions: [], suggestionsUnavailable: "error" };
      }
    } else {
      // Refusals (403/404) won't clear on a retry; anything else might, so the
      // two get different `suggestionsUnavailable` values. The message regex
      // widens the *log level* choice only — it's too loose to decide whether a
      // caller should stop retrying (a transient error whose text happens to
      // say "not found" would be stamped as settled and not looked at again).
      const refused = isDriveErrorCode(err, 403) || isDriveErrorCode(err, 404);
      const isPermission = refused || /permission|forbidden|not found/i.test(message);
      if (isPermission) {
        // Expected whenever the doc was deleted or access was revoked (Drive
        // returns 404 for both) — a warning, not an error.
        logWarning(`[Docs] documents.get ${googleDocId} unavailable (${Date.now() - t0}ms): ${message || err}`);
      } else {
        logError(`[Docs] documents.get ${googleDocId} failed (${Date.now() - t0}ms):`, err);
      }
      return {
        documentText: null,
        suggestionContent: {},
        suggestions: [],
        suggestionsUnavailable: refused ? "denied" : "error",
      };
    }
  }

  // Collect all structural elements from all tabs (including nested child tabs).
  // With includeTabsContent: true, document.body is empty — content is in tabs[].
  // Each element remembers its tab's title so suggestions can be labelled with
  // the tab they're in (shown in the thread panel).
  const allContent: { el: docs_v1.Schema$StructuralElement; tabTitle?: string }[] = [];
  function collectTabContent(tabs: docs_v1.Schema$Tab[] | undefined): void {
    for (const tab of tabs ?? []) {
      const tabTitle = tab.tabProperties?.title ?? undefined;
      for (const el of tab.documentTab?.body?.content ?? []) {
        allContent.push({ el, tabTitle });
      }
      if (tab.childTabs) collectTabContent(tab.childTabs);
    }
  }
  collectTabContent(res.data.tabs);
  // Only worth labelling when there's more than one tab.
  const multiTab = (res.data.tabs?.length ?? 0) > 1;
  const suggestionTab: Record<string, string> = {};

  const textParts: string[] = [];
  // Track insertion/deletion IDs via sets (for type classification) and accumulate
  // text per suggestion ID. A single suggestion may span multiple text runs.
  const insertionIds = new Set<string>();
  const deletionIds = new Set<string>();
  const insertions: Record<string, string> = {};
  const deletions: Record<string, string> = {};
  // Track formatting-only suggestions (suggestedTextStyleChanges without text changes).
  // Maps suggestion ID → array of style-change descriptions from each text run.
  const styleDescriptions: Record<string, string[]> = {};
  // Maps suggestion ID → anchor text (the text the style change applies to).
  // A single style suggestion may span multiple text runs.
  const styleAnchorText: Record<string, string> = {};

  // Recursively traverse structural elements — paragraphs contain text runs,
  // tables and tableOfContents contain nested structural elements.
  function traverseElements(elements: docs_v1.Schema$StructuralElement[], tabTitle: string | undefined): void {
    for (const el of elements) {
      if (el.paragraph) {
        for (const pe of el.paragraph.elements ?? []) {
          const run = pe.textRun;
          if (!run?.content) continue;
          textParts.push(run.content);
          const text = run.content;
          if (multiTab && tabTitle) {
            for (const id of [...(run.suggestedInsertionIds ?? []), ...(run.suggestedDeletionIds ?? []), ...Object.keys(run.suggestedTextStyleChanges ?? {})]) {
              suggestionTab[id] ??= tabTitle;
            }
          }

          for (const id of run.suggestedInsertionIds ?? []) {
            insertionIds.add(id);
            insertions[id] = (insertions[id] ?? "") + text;
          }
          for (const id of run.suggestedDeletionIds ?? []) {
            deletionIds.add(id);
            deletions[id] = (deletions[id] ?? "") + text;
          }
          // Collect formatting suggestions from suggestedTextStyleChanges.
          for (const [id, change] of Object.entries(run.suggestedTextStyleChanges ?? {})) {
            const desc = describeTextStyleChange(change);
            if (desc) {
              styleDescriptions[id] ??= [];
              if (!styleDescriptions[id].includes(desc)) styleDescriptions[id].push(desc);
            }
            // Accumulate anchor text across runs for this suggestion
            styleAnchorText[id] = (styleAnchorText[id] ?? "") + text;
          }
        }
      } else if (el.table) {
        for (const row of el.table.tableRows ?? []) {
          for (const cell of row.tableCells ?? []) {
            traverseElements(cell.content ?? [], tabTitle);
          }
        }
      } else if (el.tableOfContents) {
        traverseElements(el.tableOfContents.content ?? [], tabTitle);
      }
    }
  }
  for (const { el, tabTitle } of allContent) traverseElements([el], tabTitle);

  // Trim trailing newlines from anchor text (same as insertions/deletions)
  for (const id in styleAnchorText) styleAnchorText[id] = styleAnchorText[id].replace(/\n$/, "");

  const documentText = textParts.join("");
  for (const id in insertions) insertions[id] = insertions[id].replace(/\n$/, "");
  for (const id in deletions) deletions[id] = deletions[id].replace(/\n$/, "");

  // Build both output formats from the same parsed data
  const allIds = new Set([...insertionIds, ...deletionIds]);

  const suggestionContent: Record<string, SuggestionContent> = {};
  const suggestions: DriveSuggestion[] = [];
  for (const id of allIds) {
    const hasInsert = insertionIds.has(id);
    const hasDelete = deletionIds.has(id);
    const insertedText = insertions[id] ?? "";
    const deletedText = deletions[id] ?? "";
    const description = styleDescriptions[id]?.join(", ");
    const anchorText = styleAnchorText[id];

    // SUGGESTIONS_INLINE represents formatting changes as delete-old + insert-new with
    // identical text content. Detect this: same text on both sides + has style changes
    // → it's a formatting change (OTHER), not a text edit.
    const isFormattingOnly = hasInsert && hasDelete && insertedText === deletedText && description;
    if (isFormattingOnly) {
      suggestionContent[id] = { insertedText: "", deletedText: "", description, anchorText: insertedText };
      suggestions.push({
        id,
        suggestionType: SuggestionType.OTHER,
        insertedText: "",
        deletedText: "",
        description,
      });
    } else {
      suggestionContent[id] = { insertedText, deletedText, ...(description ? { description } : {}), ...(anchorText ? { anchorText } : {}) };
      suggestions.push({
        id,
        suggestionType: hasInsert && hasDelete ? SuggestionType.EDIT : hasInsert ? SuggestionType.INSERT : SuggestionType.DELETE,
        insertedText,
        deletedText,
        ...(description ? { description } : {}),
      });
    }
  }

  // Add formatting-only suggestions (style changes with no text insertion/deletion)
  for (const id in styleDescriptions) {
    if (allIds.has(id)) continue; // already handled above
    const description = styleDescriptions[id].join(", ");
    const anchorText = styleAnchorText[id];
    suggestionContent[id] = { insertedText: "", deletedText: "", description, ...(anchorText ? { anchorText } : {}) };
    suggestions.push({
      id,
      suggestionType: SuggestionType.OTHER,
      insertedText: "",
      deletedText: "",
      description,
    });
    allIds.add(id);
  }

  // Suggestion threads (open and closed). Closed suggestions have no text left
  // in the body, so their display content comes from Google's summary.
  let suggestionThreads: SuggestionThreadData[] | undefined;
  if (threadsRequested) {
    const emailLower = userEmail?.toLowerCase();
    suggestionThreads = [];
    for (const raw of res.data.suggestions ?? []) {
      const parsed = parseSuggestionThread(raw, emailLower, raw.suggestionId ? suggestionTab[raw.suggestionId] : undefined);
      if (!parsed) continue;
      suggestionThreads.push(parsed);
      suggestionContent[parsed.sync.suggestionId] ??= parsed.summaryContent;
    }
  }

  logInfo(`[Docs] documents.get ${googleDocId} (${documentText.length} chars, ${allIds.size} inline suggestions${suggestionThreads ? `, ${suggestionThreads.length} threads` : ", no threads"}) (${Date.now() - t0}ms)${suggestionsUnavailable ? ` (suggestions ${suggestionsUnavailable})` : ""}`);
  return {
    documentText, suggestionContent, suggestions,
    ...(suggestionsUnavailable ? { suggestionsUnavailable } : {}),
    ...(suggestionThreads ? { suggestionThreads } : {}),
  };
}

// A single reply within a comment thread (not the initial comment).
export interface ThreadReply {
  /** Drive reply ID — needed to edit or delete this reply. Empty string for
   *  replies synthesized from Gmail notifications or the browser extension,
   *  which have no Drive ID; those are not editable. */
  id: string;
  author: string;
  fromMe: boolean;
  content: string;
  htmlContent?: string;
  createdTime: string;
  action?: "resolve" | "reopen" | "accept" | "reject";
  /** A deleted reply. Drive keeps its slot so read positions stay stable, but
   *  strips the author and content, so there is nothing to draw — Google Docs
   *  hides these and so does Docreview. Present only on Drive-sourced threads;
   *  callers rendering a thread must filter these out (see `liveThreadReplies`). */
  deleted?: boolean;
}

// A comment thread on a document: the initial comment plus all replies.
// The top-level author/content/createdTime are the initial comment;
// `replies` contains the subsequent responses.
export interface CommentThread {
  id: string;
  author: string;
  fromMe: boolean;
  content: string;
  htmlContent?: string;
  createdTime: string;
  modifiedTime?: string;
  resolved: boolean;
  replies: ThreadReply[];
  quotedFileContent?: { mimeType: string; value: string } | null;
  originalContentDeleted?: boolean; // true when the anchored text has been deleted (detected by extension)
  tabName?: string;                 // tab name from extension's stream view header (e.g., "Tab 1")
}

/** Map of Google comment/suggestion IDs to their thread data. */
export type ThreadMap = Record<string, CommentThread>;

/** Extract quotedFileContent from a Drive comment, filtering to displayable MIME types.
 *  Note: the Drive API truncates long quoted text (the truncation format is undocumented).
 *  Callers comparing against document text should strip trailing "..." or "…" first. */
function extractQuotedFileContent(
  qfc: { mimeType?: string | null; value?: string | null } | null | undefined,
  commentId: string | null | undefined,
): CommentThread["quotedFileContent"] {
  if (!qfc?.value) return null;
  const mime = qfc.mimeType ?? "text/plain";
  if (mime === "text/plain" || mime === "text/html") return { mimeType: mime, value: qfc.value };
  logInfo(`[Drive] Unexpected quotedFileContent mimeType: ${mime} on comment ${commentId}`);
  return null;
}

/** Result of fetchThreadDetail — full sync metadata + displayable thread. */
export interface ThreadDetailResult {
  comment: DriveComment;
  thread: CommentThread;
}

/**
 * Fetches a single comment thread from Drive by ID, returning both
 * sync metadata (DriveComment) and the displayable thread content.
 * Uses the same fields and parsing as fetchCommentData so the sync
 * logic can use the same code paths for single and batch updates.
 */
export async function fetchThreadDetail(
  auth: Awaited<ReturnType<typeof getDriveClient>>,
  googleDocId: string,
  commentId: string,
  userEmail?: string,
): Promise<ThreadDetailResult | null> {
  const drive = createDrive({ version: "v3", auth });
  const t0 = Date.now();
  const emailLower = userEmail?.toLowerCase();

  // Request the superset of sync + display fields
  const fields = buildCommentFields({ sync: true, threads: true, userEmail });

  const res = await drive.comments.get({
    fileId: googleDocId,
    commentId,
    fields,
    // As in comments.list: the panel needs the tombstone slots to place the
    // stored read boundary, even though it never draws them.
    includeDeleted: true,
  });
  logInfo(`[Drive] comments.get ${googleDocId} comment=${commentId} (${Date.now() - t0}ms)`);

  const c = res.data;
  if (!c.id || c.content == null) return null;

  const raw = c as RawDriveComment;
  const comment = parseDriveComment(raw, emailLower);
  const thread = parseCommentThread(raw);
  if (!thread) return null;

  return { comment, thread };
}


// Creates a reply on a Drive comment thread. Replying to a resolved thread
// reopens it automatically. Pass resolve=true to resolve (with optional content).
export async function replyToComment(
  auth: Awaited<ReturnType<typeof getDriveClient>>,
  googleDocId: string,
  commentId: string,
  content: string,
  resolve?: boolean
): Promise<void> {
  const drive = createDrive({ version: "v3", auth });
  const body: { content?: string; action?: string } = {};
  if (content) body.content = content;
  if (resolve) body.action = "resolve";
  const tag = resolve ? (content ? " (reply+resolve)" : " (resolve)") : "";
  const t0 = Date.now();
  await drive.replies.create({
    fileId: googleDocId,
    commentId,
    fields: "id",
    requestBody: body,
  });
  logInfo(`[Drive] replies.create${tag} ${googleDocId} comment=${commentId} (${Date.now() - t0}ms)`);
}

// Edits the text of a comment. Drive only allows this on comments authored by
// the authenticated user; anything else comes back as a 403.
export async function editComment(
  auth: Awaited<ReturnType<typeof getDriveClient>>,
  googleDocId: string,
  commentId: string,
  content: string
): Promise<void> {
  const drive = createDrive({ version: "v3", auth });
  const t0 = Date.now();
  await drive.comments.update({
    fileId: googleDocId,
    commentId,
    fields: "id",
    requestBody: { content },
  });
  logInfo(`[Drive] comments.update ${googleDocId} comment=${commentId} (${Date.now() - t0}ms)`);
}

// Deletes a comment, which removes the whole thread (replies included).
// Own comments only, same as editComment.
export async function deleteComment(
  auth: Awaited<ReturnType<typeof getDriveClient>>,
  googleDocId: string,
  commentId: string
): Promise<void> {
  const drive = createDrive({ version: "v3", auth });
  const t0 = Date.now();
  await drive.comments.delete({ fileId: googleDocId, commentId });
  logInfo(`[Drive] comments.delete ${googleDocId} comment=${commentId} (${Date.now() - t0}ms)`);
}

// Edits the text of a single reply within a thread. Own replies only.
export async function editReply(
  auth: Awaited<ReturnType<typeof getDriveClient>>,
  googleDocId: string,
  commentId: string,
  replyId: string,
  content: string
): Promise<void> {
  const drive = createDrive({ version: "v3", auth });
  const t0 = Date.now();
  await drive.replies.update({
    fileId: googleDocId,
    commentId,
    replyId,
    fields: "id",
    requestBody: { content },
  });
  logInfo(`[Drive] replies.update ${googleDocId} comment=${commentId} reply=${replyId} (${Date.now() - t0}ms)`);
}

// Deletes a single reply, leaving the rest of the thread intact. Own replies only.
export async function deleteReply(
  auth: Awaited<ReturnType<typeof getDriveClient>>,
  googleDocId: string,
  commentId: string,
  replyId: string
): Promise<void> {
  const drive = createDrive({ version: "v3", auth });
  const t0 = Date.now();
  await drive.replies.delete({ fileId: googleDocId, commentId, replyId });
  logInfo(`[Drive] replies.delete ${googleDocId} comment=${commentId} reply=${replyId} (${Date.now() - t0}ms)`);
}

/**
 * Runs a comment write with the file's viewedByMeTime pinned: reads it before
 * the write and restores it after. Without this, commenting from Docreview
 * marks the doc as viewed in Drive, which would clear its unread state even
 * though the user never opened it.
 */
export async function withViewedTimePinned<T>(
  auth: Awaited<ReturnType<typeof getDriveClient>>,
  googleDocId: string,
  label: string,
  fn: () => Promise<T>,
): Promise<T> {
  const drive = createDrive({ version: "v3", auth });
  const getViewed = async () => {
    const r = await drive.files.get({
      fileId: googleDocId,
      fields: "viewedByMeTime",
      supportsAllDrives: true,
    });
    return r.data.viewedByMeTime ?? null;
  };
  const fmt = (t: string | null) => (t ? formatDate(new Date(t)) : "null");

  const viewedBefore = await getViewed();
  logInfo(`[ViewedPin] Before ${label}: viewedByMeTime=${fmt(viewedBefore)} (doc=${googleDocId})`);

  const result = await fn();

  const viewedAfter = await getViewed();
  logInfo(`[ViewedPin] After ${label}: viewedByMeTime=${fmt(viewedAfter)} (was ${fmt(viewedBefore)})`);

  if (viewedBefore) {
    await drive.files.update({
      fileId: googleDocId,
      requestBody: { viewedByMeTime: viewedBefore },
      fields: "viewedByMeTime",
    });
    const viewedRestored = await getViewed();
    logInfo(`[ViewedPin] Restored viewedByMeTime to ${fmt(viewedBefore)}, verified ${fmt(viewedRestored)}`);
  }

  return result;
}

// Exports a Google Workspace file as plain text via the Drive API.
// Works for Slides (and Sheets) without needing additional OAuth scopes.
// Returns null on error, except invalid_grant (expired OAuth token), which is rethrown.
export async function fetchFileTextViaExport(
  auth: Awaited<ReturnType<typeof getDriveClient>>,
  fileId: string
): Promise<string | null> {
  const drive = createDrive({ version: "v3", auth });
  const t0 = Date.now();

  try {
    const res = await drive.files.export({
      fileId,
      mimeType: "text/plain",
    });
    const text = typeof res.data === "string" ? res.data : String(res.data ?? "");
    logInfo(`[Drive] files.export ${fileId} (plain text, ${text.length} chars) (${Date.now() - t0}ms)`);
    return text;
  } catch (err) {
    // Expired OAuth token: let the route turn it into a 401 (see fetchDocData).
    if (isInvalidGrantError(err)) {
      logWarning(`[Drive] files.export ${fileId} failed: invalid_grant (${Date.now() - t0}ms)`);
      throw err;
    }
    // 403/404 just mean the file is gone or access was revoked — expected, not an error.
    if (isDriveErrorCode(err, 403) || isDriveErrorCode(err, 404)) {
      logWarning(`[Drive] files.export ${fileId} unavailable (code ${getDriveErrorCode(err)}) (${Date.now() - t0}ms)`);
    } else {
      logError(`[Drive] files.export ${fileId} (plain text) failed (${Date.now() - t0}ms):`, err);
    }
    return null;
  }
}

export async function getChangesStartPageToken(userId: string): Promise<string> {
  const auth = await getDriveClient(userId);
  const drive = createDrive({ version: "v3", auth });
  const t0 = Date.now();
  const res = await drive.changes.getStartPageToken({});
  logInfo(`[Drive] changes.getStartPageToken → ${res.data.startPageToken} (${Date.now() - t0}ms)`);
  return res.data.startPageToken!;
}

export interface DriveChangesResult {
  docs: DriveDoc[];
  trashedDocIds: Set<string>;
  removedDocIds: Set<string>;
  newPageToken: string;
  rawChangeCount: number;
  /** Earliest change timestamp from the changes feed (undefined if no changes had a time field). */
  oldestChangeTime?: Date;
}

export async function listChanges(
  userId: string,
  pageToken: string,
  onProgress?: (stats: { count: number; docsCount: number; deletedCount: number }) => void
): Promise<DriveChangesResult> {
  logInfo(`[Drive] listChanges: starting with token ${pageToken}`);
  const auth = await getDriveClient(userId);
  const drive = createDrive({ version: "v3", auth });

  // Collect all changes, deduplicating by fileId (keep last entry per file)
  const changesByFileId = new Map<string, { removed: boolean; file?: { id?: string | null; name?: string | null; mimeType?: string | null; webViewLink?: string | null; modifiedTime?: string | null; createdTime?: string | null; owners?: { me?: boolean | null; displayName?: string | null }[] | null; trashed?: boolean | null } | null }>();
  let currentToken: string | undefined = pageToken;
  let newStartToken: string | undefined;
  let rawChangeCount = 0;
  let oldestChangeTime: Date | undefined;

  do {
    const t0 = Date.now();
    // Annotated explicitly: TS can't infer `res` on its own here, because the
    // call arguments read `currentToken`, which the loop assigns from `res`.
    const res: { data: drive_v3.Schema$ChangeList } = await withProgressLogging(
      drive.changes.list({
        pageToken: currentToken,
        fields: "nextPageToken, newStartPageToken, changes(time, removed, fileId, file(id, name, mimeType, webViewLink, modifiedTime, createdTime, owners(me, displayName), trashed))",
        pageSize: 1000,
        includeRemoved: true,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      }),
      `[Drive] changes.list${currentToken ? " (page)" : ""}`
    );
    const pageChanges = res.data.changes ?? [];
    rawChangeCount += pageChanges.length;
    logInfo(`[Drive] changes.list (page ${currentToken ?? "null"}) → ${pageChanges.length} changes (${Date.now() - t0}ms)`);

    for (const change of pageChanges) {
      if (!change.fileId) continue;
      changesByFileId.set(change.fileId, {
        removed: change.removed === true,
        file: change.file,
      });
      // Track the oldest change time to establish an unarchive cutoff
      if (change.time) {
        const t = new Date(change.time);
        if (!oldestChangeTime || t < oldestChangeTime) oldestChangeTime = t;
      }
    }

    // Report progress based on unique supported files and raw changes found so far
    let docsCount = 0;
    let deletedCount = 0;
    for (const c of changesByFileId.values()) {
      if (c.removed || c.file?.trashed === true) {
        deletedCount++;
      } else if (c.file?.mimeType && SUPPORTED_MIME_TYPES.has(c.file.mimeType)) {
        docsCount++;
      }
    }
    onProgress?.({ count: rawChangeCount, docsCount, deletedCount });

    if (res.data.newStartPageToken) {
      newStartToken = res.data.newStartPageToken;
    }
    currentToken = res.data.nextPageToken ?? undefined;
  } while (currentToken);

  // Use the new start token from the last page, or fall back to the input token if none returned.
  const newPageToken = newStartToken ?? pageToken;

  const docs: DriveDoc[] = [];
  const trashedDocIds = new Set<string>();
  const removedDocIds = new Set<string>();

  for (const [fileId, change] of changesByFileId) {
    if (change.file?.trashed === true) {
      trashedDocIds.add(fileId);
      continue;
    }
    if (change.removed) {
      removedDocIds.add(fileId);
      continue;
    }

    const file = change.file;
    if (!file?.id || !file.name || !file.mimeType) continue;
    if (!SUPPORTED_MIME_TYPES.has(file.mimeType)) continue;

    const isOwner = file.owners?.some((o) => o.me === true) ?? false;
    docs.push({
      googleDocId: file.id,
      title: file.name,
      driveUrl: driveUrlFor(file.id, file.webViewLink),
      mimeType: file.mimeType,
      role: isOwner ? DocRole.AUTHOR : DocRole.REVIEWER,
      lastModifiedInDrive: file.modifiedTime ? new Date(file.modifiedTime) : null,
      createdTimeInDrive: file.createdTime ? new Date(file.createdTime) : null,
    });
  }

  logInfo(`[Drive] changes summary: ${docs.length} changed docs, ${trashedDocIds.size} trashed, ${removedDocIds.size} removed (${changesByFileId.size} total changes), next token: ${newPageToken}`);
  return { docs, trashedDocIds, removedDocIds, newPageToken, rawChangeCount, oldestChangeTime };
}

export interface FetchDocsByIdsResult {
  docs: DriveDoc[];
  /** IDs whose files.get failed transiently (429, 5xx, or no HTTP status —
   *  i.e. a network error). Callers must NOT treat these as deleted/denied —
   *  the doc is simply unknown this time and should be retried. Other 4xx
   *  errors (e.g. 400 for a malformed ID) are permanent: they're logged and
   *  dropped, and appear in neither list, so they can't pin a cursor. */
  transientErrorIds: string[];
}

/** True for Drive errors worth retrying: rate limit, server error, or no HTTP status (network). */
function isTransientDriveError(err: unknown): boolean {
  const code = getDriveErrorCode(err);
  return code === undefined || code === 429 || code >= 500;
}

/** Fetch Drive metadata for specific doc IDs (via individual files.get calls). */
export async function fetchDocsByIds(
  userId: string,
  docIds: string[],
  onProgress?: (count: number) => void
): Promise<FetchDocsByIdsResult> {
  if (docIds.length === 0) return { docs: [], transientErrorIds: [] };

  const auth = await getDriveClient(userId);
  const drive = createDrive({ version: "v3", auth });

  let completedCount = 0;
  onProgress?.(0);

  const transientErrorIds: string[] = [];
  const results = await Promise.all(
    docIds.map(async (id) => {
      const t0 = Date.now();
      try {
        const res = await drive.files.get({
          fileId: id,
          fields: "id, name, mimeType, webViewLink, modifiedTime, createdTime, owners(me, displayName)",
          supportsAllDrives: true,
        });
        const file = res.data;
        const isOwner = file.owners?.some((o) => o.me === true) ?? false;
        logInfo(`[Drive] files.get ${id} (${Date.now() - t0}ms)`);
        return {
          googleDocId: id,
          title: file.name ?? id,
          driveUrl: driveUrlFor(id, file.webViewLink),
          mimeType: file.mimeType ?? "",
          role: isOwner ? DocRole.AUTHOR : DocRole.REVIEWER,
          lastModifiedInDrive: file.modifiedTime ? new Date(file.modifiedTime) : null,
          createdTimeInDrive: file.createdTime ? new Date(file.createdTime) : null,
        };
      } catch (err: unknown) {
        if (isDriveErrorCode(err, 403)) {
          logWarning(`[Drive] files.get ${id} → permission denied (${Date.now() - t0}ms)`);
        } else if (isDriveErrorCode(err, 404)) {
          logWarning(`[Drive] files.get ${id} → not found (${Date.now() - t0}ms)`);
        } else if (isTransientDriveError(err)) {
          logError(`[Drive] files.get ${id} failed transiently (${Date.now() - t0}ms):`, err);
          transientErrorIds.push(id);
        } else {
          // Permanent client error (e.g. 400 for a malformed ID). Not retryable,
          // and not "deleted" either — just drop it.
          logWarning(`[Drive] files.get ${id} → permanent error ${getDriveErrorCode(err)}, skipping (${Date.now() - t0}ms):`, err);
        }
        return null;
      } finally {
        completedCount++;
        onProgress?.(completedCount);
      }
    })
  );

  return { docs: results.filter((d): d is DriveDoc => d !== null), transientErrorIds };
}

export interface ListRecentDocsOptions {
  ownership?: "all" | "owned" | "shared-with-me";
  includeSharedDrives?: boolean;
}

export async function listRecentDocs(
  userId: string,
  since?: Date | null,
  options?: ListRecentDocsOptions,
  onProgress?: (stats: { count: number; docsCount: number; deletedCount: number }) => void
): Promise<DriveDoc[]> {
  const auth = await getDriveClient(userId);
  const drive = createDrive({ version: "v3", auth });

  // since: Date = filter by that date, undefined = 7-day default, null = no time filter
  const cutoff = since === null ? null : (since ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
  const ownership = options?.ownership ?? "all";
  const includeSharedDrives = options?.includeSharedDrives ?? false;

  // Guard against invalid dates (overflow from large daysBack values) — treat as all-time
  const safeCutoff = cutoff && !isNaN(cutoff.getTime()) ? cutoff : null;
  // Build query
  const qParts = [
    `(${Object.values(GoogleMimeType).map((m) => `mimeType='${m}'`).join(" or ")})`,
    "trashed = false",
  ];
  if (safeCutoff) {
    qParts.push(`modifiedTime > '${safeCutoff.toISOString()}'`);
  }
  if (ownership === "owned") qParts.push("'me' in owners");
  if (ownership === "shared-with-me") qParts.push("sharedWithMe");
  const q = qParts.join(" and ");

  logInfo(`[Drive] files.list query: ${q}${includeSharedDrives ? " (including shared drives)" : ""}`);

  const docs: DriveDoc[] = [];
  let pageToken: string | undefined;
  let rawCount = 0;

  do {
    const t0 = Date.now();
    const res = await withProgressLogging(
      drive.files.list({
        q,
        fields:
          "nextPageToken, files(id, name, mimeType, webViewLink, modifiedTime, createdTime, owners(me, displayName))",
        pageSize: 1000,
        pageToken,
        ...(includeSharedDrives
          ? { corpora: "allDrives", includeItemsFromAllDrives: true, supportsAllDrives: true }
          : {}),
      }),
      `[Drive] files.list (recent docs${pageToken ? " page" : ""})`
    );
    const pageFiles = res.data.files ?? [];
    rawCount += pageFiles.length;
    logInfo(`[Drive] files.list (recent docs${pageToken ? ", page " + pageToken : ""}) → ${pageFiles.length} files (${Date.now() - t0}ms)`);

    for (const file of pageFiles) {
      if (!file.id || !file.name) continue;
      const isOwner = file.owners?.some((o) => o.me === true) ?? false;
      docs.push({
        googleDocId: file.id,
        title: file.name,
        driveUrl: driveUrlFor(file.id, file.webViewLink),
        mimeType: file.mimeType ?? "",
        role: isOwner ? DocRole.AUTHOR : DocRole.REVIEWER,
        lastModifiedInDrive: file.modifiedTime ? new Date(file.modifiedTime) : null,
        createdTimeInDrive: file.createdTime ? new Date(file.createdTime) : null,
      });
    }

    onProgress?.({ count: rawCount, docsCount: docs.length, deletedCount: 0 });

    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  return docs;
}
