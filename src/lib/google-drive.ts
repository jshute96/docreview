import { drive as createDrive, type drive_v3 } from "@googleapis/drive";
import { docs as createDocs, type docs_v1 } from "@googleapis/docs";
import { OAuth2Client } from "google-auth-library";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { DocRole } from "@prisma/client";
import { OFFLINE_MODE, OfflineModeError } from "@/lib/offline";
import { logError, logWarning, logInfo } from "@/lib/log";
import { withProgressLogging } from "./promise-utils";
import { GoogleMimeType, SUPPORTED_MIME_TYPES, normalizeMimeType } from "@/lib/mime-types";
import { collectSuggestionIds, parseSuggestionThread, SUGGESTION_THREAD_FIELDS, type SuggestionThreadData } from "@/lib/docs-suggestion-threads";
import { computeMentionedMeUnreplied } from "@/lib/mentions";
import { listDocsApiComments, docsCommentsToRaw, COMMENT_THREAD_FIELDS } from "@/lib/docs-api-comments";

export { SUPPORTED_MIME_TYPES };
// Lives in mentions.ts so the suggestion-thread parser can share it without
// importing this module; re-exported for existing callers.
export { computeMentionedMeUnreplied };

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
 * Whether a Google API error is a rate-limit or quota refusal. Google sends
 * some of these as 403 (reasons `rateLimitExceeded`, `userRateLimitExceeded`,
 * `quotaExceeded`), so a 403 alone doesn't mean access was denied.
 */
export function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    errors?: Array<{ reason?: string }>;
    response?: { data?: { error?: { status?: string; errors?: Array<{ reason?: string }> } } };
  };
  const reasons = [...(e.errors ?? []), ...(e.response?.data?.error?.errors ?? [])].map((x) => x?.reason ?? "");
  if (reasons.some((r) => /ratelimit|quota/i.test(r))) return true;
  return e.response?.data?.error?.status === "RESOURCE_EXHAUSTED";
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

/** Build a Drive URL for a file, preferring webViewLink when available.
 *  Markdown files get a generic drive.google.com/file/d/.../view webViewLink
 *  from Drive, which opens the Drive file preview instead of the Docs editor
 *  (and doesn't support ?disco= comment links), so use the Docs editor URL for
 *  those. Other non-native files (PDFs, images) keep their preview link, since
 *  the Docs editor can't open them. */
export function driveUrlFor(fileId: string, webViewLink?: string | null, mimeType?: string | null): string {
  if (webViewLink && !(normalizeMimeType(mimeType) === GoogleMimeType.Markdown && webViewLink.includes("//drive.google.com/file/"))) {
    return webViewLink;
  }
  return `https://docs.google.com/document/d/${fileId}/edit`;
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
  /** Read the threads from the Docs API's `comments[]` instead of Drive's
   *  `comments.list`. Set for Markdown files (see {@link commentsFromDocsApi}). */
  fromDocsApi?: boolean;
}

/** Result of fetchCommentData — fields are present based on the options passed. */
export interface CommentDataResult {
  comments?: DriveComment[];
  threads?: CommentThread[];
  /** Set on the threads-only path when Drive refused comment access, so the
   *  caller can tell "no comments" apart from "comments not visible". */
  permissionDenied?: boolean;
}

/** `files.get` capability fields: `canComment` for {@link commentsAreHidden},
 *  and `canEdit`, which the client uses to disable Accept/Reject on suggestions. */
export const COMMENT_VISIBILITY_FIELDS = "capabilities(canComment,canEdit)";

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
 * Parse raw comments (from Drive, or converted from the Docs API) into the
 * outputs that `options` asks for, as {@link fetchCommentData} returns them.
 */
export function commentDataFromRaw(raws: RawDriveComment[], options: FetchCommentDataOptions): CommentDataResult {
  const emailLower = options.userEmail?.toLowerCase();
  const comments: DriveComment[] = [];
  const threads: CommentThread[] = [];
  for (const raw of raws) {
    if (options.sync) comments.push(parseDriveComment(raw, emailLower));
    if (options.threads) {
      const thread = parseCommentThread(raw);
      if (thread) threads.push(thread);
    }
  }
  return {
    ...(options.sync ? { comments } : {}),
    ...(options.threads ? { threads } : {}),
  };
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

  const raws: RawDriveComment[] = [];
  let pageToken: string | undefined;

  // Label for logging — indicates which outputs were requested
  const mode = sync && threads ? "unified" : sync ? "sync" : "threads";

  try {
    if (options.fromDocsApi) {
      // listDocsApiComments logs the read.
      const raws = await listDocsApiComments(auth, googleDocId, emailLower, mode);
      return commentDataFromRaw(raws, options);
    }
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
        raws.push(c as RawDriveComment);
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

  const result = commentDataFromRaw(raws, options);
  const parts: string[] = [];
  if (result.comments) parts.push(`${result.comments.length} comments`);
  if (result.threads) parts.push(`${result.threads.length} threads`);
  logInfo(`[Drive] comments.list ${googleDocId} (${mode}) → ${parts.join(", ")} (${Date.now() - t0}ms)`);
  return result;
}

/** A suggestion's display content, parsed from Google's `summaryText` (see
 *  `parseSuggestionSummary`). Text is as Google shows it: whitespace collapsed,
 *  long text truncated with "…". */
export interface SuggestionContent {
  insertedText: string;
  deletedText: string;
  /** Google's summary for non-text suggestions (e.g. "Format: bold, font"). */
  description?: string;
}

/**
 * Why there's no suggestion thread list, when it isn't because the doc has none.
 * The parallel of `permissionDenied` on {@link CommentDataResult}: an empty
 * array alone can't be told apart from "we weren't allowed to look".
 *  - `denied` — Drive refused the document or its suggestions. Won't change on
 *    a retry, so callers should stop asking rather than treat it as an outage.
 *  - `error` — the call failed for some other reason (transient).
 */
export type SuggestionsUnavailable = "denied" | "error";

/**
 * The suggestion threads from a documents.get call, or why there are none.
 * Exactly one of the two fields is set.
 */
export type SuggestionThreadsRead =
  | {
      /** Every suggestion thread in the doc, open and closed, from the Docs API's
       *  `suggestions[]` (see docs-suggestion-threads.ts). The list is
       *  authoritative, even when empty: callers may conclude that every
       *  suggestion they know about that isn't in it no longer exists. */
      suggestionThreads: SuggestionThreadData[];
      suggestionsUnavailable?: undefined;
    }
  | {
      suggestionThreads?: undefined;
      /** Why the suggestion threads couldn't be read. */
      suggestionsUnavailable: SuggestionsUnavailable;
    };

/** Result of fetchDocData — always returns all fields from a single documents.get call. */
export type DocDataResult = SuggestionThreadsRead & {
  /** Full document text (with suggestion text inlined). Null on permission error. */
  documentText: string | null;
  /** Suggestion content keyed by suggestion ID — for UI display, from each
   *  thread's `summaryText`. */
  suggestionContent: Record<string, SuggestionContent>;
  /** Anchor state of each comment thread, keyed by comment (disco) ID, from the
   *  Docs API's `comments[]` and each tab's `commentAnchors`. Absent when
   *  comments couldn't be read. Comments with no anchor have no entry. */
  commentAnchors?: Record<string, CommentAnchorInfo>;
  /** Every comment thread as a raw Drive comment, when the `commentThreads`
   *  option asked for them (Markdown files, whose comments only the Docs API
   *  has). Absent when comments couldn't be read. */
  commentThreads?: RawDriveComment[];
};

/** Where a comment's anchor is, as the Docs API reports it. */
export interface CommentAnchorInfo {
  /** True when no tab has the comment's anchor any more: the commented text
   *  was deleted, so Google Docs no longer shows the comment in the margin. */
  originalContentDeleted: boolean;
  /** Title of the tab holding the anchor. Set only in docs with more than one tab. */
  tabName?: string;
  /** The text the anchor covers in the document now (plain text). The quoted
   *  text of a comment is a snapshot from when it was created; this follows
   *  later edits. Absent when the anchor is gone or covers no text (an
   *  image, for example). */
  currentText?: string;
}

/**
 * Fetches document data via the Docs API — a single documents.get call that
 * returns document text, every suggestion thread (for DB sync and the thread
 * panel) and their display content. Single entry point for all documents.get
 * calls that read a doc.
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
  /** `commentThreads`: also read every comment thread, so a caller that needs
   *  both (the refresh route, for Markdown files) makes one call. */
  options?: { commentThreads?: boolean },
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
  // startIndex places each run in its tab's text, so that the current text of a
  // comment anchor can be cut out of the body (see textInRanges).
  //
  // With `suggestions`, the mask also names every other place a suggestion ID
  // can be, so that each open suggestion is found in the document unless its
  // text was deleted (see parseSuggestionThread). Paragraph elements other than
  // text runs are small, so they are read whole.
  const otherElements = "autoText,columnBreak,dateElement,dropdown,equation,footnoteReference,horizontalRule,inlineObjectElement,pageBreak,person,richLink";
  const suggestedIds = "suggestedInsertionIds,suggestedDeletionIds";
  const paraFields = (tr: string, suggestions: boolean) => suggestions
    ? `paragraph(elements(startIndex,${tr},${otherElements}),suggestedBulletChanges,suggestedParagraphStyleChanges,suggestedPositionedObjectIds)`
    : `paragraph(elements(startIndex,${tr}))`;
  // Build nested content fields: paragraph + table(tableRows/tableCells/content(...)) + tableOfContents(content(...))
  // Each level of nesting includes paragraph, table, and tableOfContents.
  function contentFields(tr: string, depth: number, suggestions: boolean): string {
    const parts = [paraFields(tr, suggestions)];
    if (suggestions) parts.push(`sectionBreak(${suggestedIds})`);
    if (depth > 0) {
      const inner = contentFields(tr, depth - 1, suggestions);
      parts.push(suggestions
        ? `table(${suggestedIds},tableRows(${suggestedIds},suggestedTableRowStyleChanges,tableCells(${suggestedIds},suggestedTableCellStyleChanges,content(${inner}))))`
        : `table(tableRows(tableCells(content(${inner}))))`);
      parts.push(suggestions
        ? `tableOfContents(${suggestedIds},content(${inner}))`
        : `tableOfContents(content(${inner}))`);
    } else if (suggestions) {
      // Past the depth the text walk reads, take tables whole: a suggestion
      // in a deeper table would otherwise go unseen and be flagged as deleted.
      parts.push("table", "tableOfContents");
    }
    return parts.join(",");
  }
  // The rest of a tab that can hold suggestions, read whole: headers, footers,
  // footnotes, images and lists are small next to the body.
  const tabSuggestionFields =
    "headers,footers,footnotes,inlineObjects,positionedObjects,lists,dropdownDefinitions,suggestedDocumentStyleChanges,suggestedNamedStylesChanges";
  // A field mask only returns what it names, so child tabs must be listed
  // explicitly. Docs allows three levels of tabs, so two levels of childTabs
  // cover every tab. Without them, text and comment anchors in child tabs
  // would be missing.
  function tabFields(perTab: string, depth: number): string {
    return depth > 0 ? `${perTab},childTabs(${tabFields(perTab, depth - 1)})` : perTab;
  }
  // tabProperties(title) names the tab each suggestion and comment lives in.
  // commentAnchors lists the anchors still in the tab's text (see commentAnchorInfo).
  const tabsFields =
    `tabs(${tabFields(`tabProperties(title),documentTab(body(content(${contentFields(textRunFields, 2, true)})),commentAnchors,${tabSuggestionFields})`, 2)})`;
  const tabsFieldsNoSuggestions =
    `tabs(${tabFields(`documentTab(body(content(${contentFields(textRunFieldsNoSuggestions, 2, false)})))`, 2)})`;

  let res;
  let suggestionsUnavailable: SuggestionsUnavailable | undefined;
  // One request reads the body (with suggestions inline, for the text diff) and
  // every suggestion thread (commentsViewMode=INCLUDED).
  try {
    res = await withProgressLogging(
      docs.documents.get({
        documentId: googleDocId,
        includeTabsContent: true,
        suggestionsViewMode: "SUGGESTIONS_INLINE",
        commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED",
        fields: `${tabsFields},${SUGGESTION_THREAD_FIELDS},${options?.commentThreads ? COMMENT_THREAD_FIELDS : "comments(commentId,anchorId)"}`,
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
    if (isDriveErrorCode(err, 403) && !isRateLimitError(err)) {
      // The user can read the doc but not its comments — and in Google Docs,
      // seeing suggestions goes with seeing comments, so there is nothing to
      // sync. The document text is still worth having: retry without any
      // suggestion or comment fields. Flag the result so callers don't read the
      // empty suggestion list as authoritative.
      logWarning(`[Docs] Suggestions not visible on ${googleDocId} (code 403), reading text only.`);
      suggestionsUnavailable = "denied";
      try {
        res = await withProgressLogging(
          docs.documents.get({
            documentId: googleDocId,
            includeTabsContent: true,
            fields: tabsFieldsNoSuggestions,
          }),
          `[Docs] documents.get ${googleDocId} (text only)`
        );
      } catch (innerErr) {
        if (isInvalidGrantError(innerErr)) throw innerErr;
        // Only another refusal settles it. Anything else (a 500, a network
        // error, a rate limit) may clear, so the caller should retry later.
        const innerRefused =
          (isDriveErrorCode(innerErr, 403) && !isRateLimitError(innerErr)) || isDriveErrorCode(innerErr, 404);
        logWarning(`[Docs] documents.get ${googleDocId} failed even without suggestions (${Date.now() - t0}ms): ${(innerErr as { message?: string }).message ?? innerErr}`);
        return { documentText: null, suggestionContent: {}, suggestionsUnavailable: innerRefused ? "denied" : "error" };
      }
    } else {
      // A 404 (deleted, or access revoked — Drive returns 404 for both) won't
      // clear on a retry; anything else might, so the two get different
      // `suggestionsUnavailable` values. The message regex widens the *log
      // level* choice only — it's too loose to decide whether a caller should
      // stop retrying.
      const refused = isDriveErrorCode(err, 404);
      if (refused || /permission|forbidden|not found/i.test(message)) {
        logWarning(`[Docs] documents.get ${googleDocId} unavailable (${Date.now() - t0}ms): ${message || err}`);
      } else {
        logError(`[Docs] documents.get ${googleDocId} failed (${Date.now() - t0}ms):`, err);
      }
      return {
        documentText: null,
        suggestionContent: {},
        suggestionsUnavailable: refused ? "denied" : "error",
      };
    }
  }

  // Collect all structural elements from all tabs (including nested child tabs).
  // With includeTabsContent: true, document.body is empty — content is in tabs[].
  const allContent: docs_v1.Schema$StructuralElement[] = [];
  // The title ("" when it has none) of the first tab holding each suggestion
  // ID, from anywhere in the tab: body, headers, footers, footnotes, images.
  // A suggestion missing here has lost its text (see parseSuggestionThread).
  const suggestionTabs = new Map<string, string>();
  // The tab title for each comment anchor still in the text ("" when the tab
  // has no title), so comments can be checked for deleted anchors.
  const anchorTabs = new Map<string, string>();
  // The text each of those anchors covers now.
  const anchorTexts = new Map<string, string>();
  let tabCount = 0;
  function collectTabContent(tabs: docs_v1.Schema$Tab[] | undefined): void {
    for (const tab of tabs ?? []) {
      tabCount++;
      const tabTitle = tab.tabProperties?.title ?? undefined;
      for (const el of tab.documentTab?.body?.content ?? []) allContent.push(el);
      collectSuggestionIds(tab.documentTab, (id) => {
        if (!suggestionTabs.has(id)) suggestionTabs.set(id, tabTitle ?? "");
      });
      const anchors = Object.entries(tab.documentTab?.commentAnchors ?? {});
      const runs = anchors.length > 0 ? tabTextRuns(tab.documentTab?.body?.content ?? []) : [];
      for (const [anchorId, anchor] of anchors) {
        anchorTabs.set(anchorId, tabTitle ?? "");
        // An anchor that covers no text (an image, a chip, or text that is
        // only a pending suggestion) gets no current text, so the quoted text
        // from when the comment was created is shown.
        const text = textInRanges(runs, anchor.ranges ?? []);
        if (text) anchorTexts.set(anchorId, text);
      }
      if (tab.childTabs) collectTabContent(tab.childTabs);
    }
  }
  collectTabContent(res.data.tabs);
  // Only worth labelling when there's more than one tab, counting child tabs
  // (one top-level tab with children is still a multi-tab doc).
  const multiTab = tabCount > 1;

  const textParts: string[] = [];

  // The body is read for the document text (comment anchor matching).
  // Suggestion text and type come from the threads' `summaryText`, not from
  // assembling the inline runs: Google's summary handles overlapping and
  // multi-fragment suggestions, person chips and formatting changes, which run
  // assembly got wrong or missed.
  // Recursively traverse structural elements — paragraphs contain text runs,
  // tables and tableOfContents contain nested structural elements.
  function traverseElements(elements: docs_v1.Schema$StructuralElement[]): void {
    for (const el of elements) {
      if (el.paragraph) {
        for (const pe of el.paragraph.elements ?? []) {
          if (pe.textRun?.content) textParts.push(pe.textRun.content);
        }
      } else if (el.table) {
        for (const row of el.table.tableRows ?? []) {
          for (const cell of row.tableCells ?? []) {
            traverseElements(cell.content ?? []);
          }
        }
      } else if (el.tableOfContents) {
        traverseElements(el.tableOfContents.content ?? []);
      }
    }
  }
  traverseElements(allContent);

  const documentText = textParts.join("");

  // Suggestion threads (open and closed), with display content from each
  // thread's summary.
  const suggestionContent: Record<string, SuggestionContent> = {};
  let suggestionThreads: SuggestionThreadData[] | undefined;
  if (!suggestionsUnavailable) {
    const emailLower = userEmail?.toLowerCase();
    suggestionThreads = [];
    for (const raw of res.data.suggestions ?? []) {
      const tabTitle = raw.suggestionId ? suggestionTabs.get(raw.suggestionId) : undefined;
      const parsed = parseSuggestionThread(raw, emailLower, {
        inDocument: tabTitle !== undefined,
        // Only worth labelling in a doc with more than one tab.
        ...(multiTab && tabTitle ? { tabName: tabTitle } : {}),
      });
      if (!parsed) continue;
      suggestionThreads.push(parsed);
      suggestionContent[parsed.sync.suggestionId] = parsed.summaryContent;
    }
  }

  // Comment anchors come from the same read as the suggestion threads, so they
  // are missing exactly when the suggestions are.
  const commentAnchors = suggestionsUnavailable
    ? undefined
    : commentAnchorInfo(res.data.comments ?? [], anchorTabs, multiTab, anchorTexts);
  const commentThreads = options?.commentThreads && !suggestionsUnavailable
    ? docsCommentsToRaw(res.data.comments, userEmail?.toLowerCase())
    : undefined;
  const orphanCount = commentAnchors ? Object.values(commentAnchors).filter((a) => a.originalContentDeleted).length : 0;

  logInfo(`[Docs] documents.get ${googleDocId} (${documentText.length} chars${suggestionThreads ? `, ${suggestionThreads.length} suggestion threads` : ", no suggestion threads"}${commentAnchors ? `, ${Object.keys(commentAnchors).length} comment anchors (${orphanCount} deleted)` : ""}${commentThreads ? `, ${commentThreads.length} comment threads` : ""}) (${Date.now() - t0}ms)${suggestionsUnavailable ? ` (suggestions ${suggestionsUnavailable})` : ""}`);
  return {
    documentText, suggestionContent,
    ...(suggestionsUnavailable ? { suggestionsUnavailable } : { suggestionThreads: suggestionThreads ?? [] }),
    ...(commentAnchors ? { commentAnchors } : {}),
    ...(commentThreads ? { commentThreads } : {}),
  };
}

/** A run of text in a tab's body, with the index of its first character. */
export interface TabTextRun { start: number; text: string }

/**
 * The text runs of a tab's body in reading order, including those inside
 * tables and tables of contents. Suggested insertions are left out: that text
 * is not in the document until the suggestion is accepted. Text that a
 * suggestion would delete is still in the document, so it stays.
 */
export function tabTextRuns(content: docs_v1.Schema$StructuralElement[]): TabTextRun[] {
  const runs: TabTextRun[] = [];
  const walk = (elements: docs_v1.Schema$StructuralElement[]): void => {
    for (const el of elements) {
      for (const pe of el.paragraph?.elements ?? []) {
        const run = pe.textRun;
        if (!run?.content || run.suggestedInsertionIds?.length) continue;
        runs.push({ start: pe.startIndex ?? 0, text: run.content });
      }
      for (const row of el.table?.tableRows ?? []) {
        for (const cell of row.tableCells ?? []) walk(cell.content ?? []);
      }
      if (el.tableOfContents) walk(el.tableOfContents.content ?? []);
    }
  };
  walk(content);
  return runs;
}

/** Longest anchor text kept. A comment on a whole long document would otherwise repeat its text. */
const MAX_ANCHOR_TEXT = 1000;

/**
 * The text of `runs` that lies inside `ranges` (document indexes, which count
 * UTF-16 code units like JavaScript strings do), trimmed. An anchor has more
 * than one range when its text is split up; the parts are joined with a line
 * break. Images and other elements that aren't text add nothing, which matches
 * the quoted text Google gives for a new comment.
 */
export function textInRanges(runs: TabTextRun[], ranges: docs_v1.Schema$Range[]): string {
  const parts = ranges.map((range) => {
    const from = range.startIndex ?? 0;
    const to = range.endIndex ?? 0;
    let text = "";
    for (const run of runs) {
      const end = run.start + run.text.length;
      if (end <= from || run.start >= to) continue;
      text += run.text.slice(Math.max(from - run.start, 0), to - run.start);
    }
    return text;
  });
  const text = parts.filter((p) => p.trim()).join("\n").trim();
  if (text.length <= MAX_ANCHOR_TEXT) return text;
  // Don't cut between the two halves of a character outside the basic plane (an emoji, for example).
  const lastKept = text.charCodeAt(MAX_ANCHOR_TEXT - 1);
  const cut = lastKept >= 0xd800 && lastKept <= 0xdbff ? MAX_ANCHOR_TEXT - 1 : MAX_ANCHOR_TEXT;
  return `${text.slice(0, cut)}…`;
}

/**
 * Anchor state for each comment in a Docs API `comments[]` list, keyed by
 * comment ID (the same ID Drive's comments API and the editor's `?disco=` links
 * use). `anchorTabs` maps each anchor still present in some tab's
 * `commentAnchors` to that tab's title.
 *
 * Deleting all of a comment's text removes its anchor from every tab, while the
 * comment itself stays listed (open or resolved). That is the same state the
 * Docs editor shows as "Original content deleted". Comments with no `anchorId`
 * were never anchored to text, so they get no entry rather than a verdict.
 */
export function commentAnchorInfo(
  comments: Pick<docs_v1.Schema$CommentThread, "commentId" | "anchorId">[],
  anchorTabs: ReadonlyMap<string, string>,
  multiTab: boolean,
  anchorTexts?: ReadonlyMap<string, string>,
): Record<string, CommentAnchorInfo> {
  const result: Record<string, CommentAnchorInfo> = {};
  for (const c of comments) {
    if (!c.commentId || !c.anchorId) continue;
    const tabTitle = anchorTabs.get(c.anchorId);
    result[c.commentId] = {
      originalContentDeleted: tabTitle === undefined,
      ...(multiTab && tabTitle ? { tabName: tabTitle } : {}),
      ...(tabTitle !== undefined && anchorTexts?.has(c.anchorId) ? { currentText: anchorTexts.get(c.anchorId) } : {}),
    };
  }
  return result;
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
  /** The text the comment's anchor covers in the document now, from the Docs
   *  API (comments on Docs only; see CommentAnchorInfo.currentText). */
  currentQuotedText?: string;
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
  /** Find the thread in the Docs API's `comments[]` (see {@link commentsFromDocsApi}).
   *  The Docs API reads one thread only as part of the whole list. */
  options?: { fromDocsApi?: boolean },
): Promise<ThreadDetailResult | null> {
  const drive = createDrive({ version: "v3", auth });
  const t0 = Date.now();
  const emailLower = userEmail?.toLowerCase();

  if (options?.fromDocsApi) {
    const raw = (await listDocsApiComments(auth, googleDocId, emailLower, `comment=${commentId}`)).find((c) => c.id === commentId);
    const thread = raw ? parseCommentThread(raw) : null;
    return raw && thread ? { comment: parseDriveComment(raw, emailLower), thread } : null;
  }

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
      driveUrl: driveUrlFor(file.id, file.webViewLink, file.mimeType),
      mimeType: normalizeMimeType(file.mimeType),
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
          driveUrl: driveUrlFor(id, file.webViewLink, file.mimeType),
          mimeType: normalizeMimeType(file.mimeType) ?? "",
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
    `(${[...SUPPORTED_MIME_TYPES].map((m) => `mimeType='${m}'`).join(" or ")})`,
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
        driveUrl: driveUrlFor(file.id, file.webViewLink, file.mimeType),
        mimeType: normalizeMimeType(file.mimeType) ?? "",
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
