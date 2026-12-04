// Suggestion threads from the Docs API.
//
// `documents.get` with `commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED` returns a
// doc-wide `suggestions[]` list: one SuggestionThread per suggestion, open *and*
// closed (accepted/rejected), each with its head post and replies. This is the
// first API that exposes suggestions the way Drive exposes comments, and it is
// what lets suggestion rows carry the same metadata as comment rows:
//
//   - `headPost.postId` is the disco ID (`AAAB…` / `doco.…`) — the same ID
//     Gmail notifications and the extension use, and what `?disco=` links take.
//   - `status` says whether the suggestion is open, accepted or rejected, so
//     closure no longer has to be inferred from absence in the document body.
//   - posts carry real timestamps, authorship (`author.me`) and content/HTML
//     (@-mentions are `mailto:` links). The reference lists a `deleted` flag,
//     but a deleted reply is dropped from the list rather than returned with it.
//
// The write side goes through `documents.batchUpdate`: acceptSuggestion,
// rejectSuggestion, addCommentReply, updateCommentPost and deleteCommentReply.
// They all accept the `drive` OAuth scope the app already requests.
//
// See docs/suggestions.md for how sync uses these.

import { docs as createDocs, type docs_v1 } from "@googleapis/docs";
import { SuggestionType } from "@prisma/client";
import type { OAuth2Client } from "google-auth-library";
import type { CommentThread, DriveComment, SuggestionContent, ThreadReply } from "@/lib/google-drive";
import { computeMentionedMeUnreplied, postMentionsEmail } from "@/lib/mentions";
import { suggestionLabelToType } from "@/lib/suggestion-labels";
import { logInfo } from "@/lib/log";
import type { SuggestionAction } from "@/lib/suggestion-status";

/** `fields` fragment for `documents.get` selecting the suggestion threads. */
const POST_FIELDS = "postId,author(displayName,me),content,contentHtml,createTime,updateTime,suggestionAction";
export const SUGGESTION_THREAD_FIELDS =
  `suggestions(suggestionId,status,summaryText,headPost(${POST_FIELDS}),replies(${POST_FIELDS}))`;

/** The Docs API caps post content at 2048 UTF-8 code units. */
export const MAX_POST_CONTENT_BYTES = 2048;

/** Sync metadata for one suggestion thread. Shaped like a DriveComment (with
 *  `id` = the disco ID) so suggestion sync can share the comment helpers for
 *  read tracking and status, plus the suggestion's own identity. */
export interface SuggestionThreadSync extends DriveComment {
  /** `suggest.xxx` — the ID inline in the document body. */
  suggestionId: string;
  /** Suggestion type from Google's summary label (Add/Delete/Replace/other).
   *  Authoritative for closed suggestions, which have no text left in the body. */
  summaryType: SuggestionType;
  /** The last accept/reject post's action, if the thread has one. */
  lastResolveAction?: SuggestionAction;
  /** Slot-indexed: the post is an accept/reject (it carries a suggestionAction). */
  replyActionFlags: boolean[];
}

/** One parsed suggestion thread: sync metadata plus display data. */
export interface SuggestionThreadData {
  sync: SuggestionThreadSync;
  /** Display thread for the panel, keyed (`id`) by suggestionId so it lines up
   *  with the row's lookup key and the reply/edit routes' ID lookup. */
  thread: CommentThread;
  /** Old/new text parsed from Google's summary — used for display when the
   *  body has no text for this suggestion (it was accepted or rejected). */
  summaryContent: SuggestionContent;
}

const ACTION_OF: Record<string, ThreadReply["action"] | undefined> = {
  ACCEPT: "accept",
  REJECT: "reject",
};

/** Whether a post @-mentions the user. Docs renders mentions as `mailto:`
 *  links in `contentHtml`; the plain `content` has them as `@email`. */
function postMentions(p: docs_v1.Schema$Post, emailLower: string | undefined): boolean {
  if (!emailLower) return false;
  return postMentionsEmail(p.contentHtml, p.content, emailLower);
}

function toDate(s: string | null | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Parse Google's suggestion summary (`Add: “x”`, `Delete: “x”`,
 * `Replace: “a” with “b”`, or a non-text label such as `Format: bold`) into
 * the type and old/new text. Anything that doesn't match a text form becomes
 * OTHER with the summary as its description.
 */
export function parseSuggestionSummary(summary: string | null | undefined): { type: SuggestionType; content: SuggestionContent } {
  const text = (summary ?? "").trim();
  const replace = text.match(/^Replace:\s*“([\s\S]*)” with “([\s\S]*)”$/);
  if (replace) {
    return { type: SuggestionType.EDIT, content: { deletedText: replace[1], insertedText: replace[2] } };
  }
  const addOrDelete = text.match(/^(Add|Delete):\s*“([\s\S]*)”$/);
  if (addOrDelete) {
    const type = suggestionLabelToType(addOrDelete[1]);
    return type === SuggestionType.INSERT
      ? { type, content: { insertedText: addOrDelete[2], deletedText: "" } }
      : { type, content: { insertedText: "", deletedText: addOrDelete[2] } };
  }
  return {
    type: SuggestionType.OTHER,
    content: { insertedText: "", deletedText: "", ...(text ? { description: text } : {}) },
  };
}

/**
 * Parse one SuggestionThread. Returns null for a thread without the two IDs
 * everything keys on (suggestionId and the head post's disco ID).
 *
 * Reply semantics match comments: every post after the head is a reply slot,
 * including the accept/reject post (it is the suggestion's "resolve"). Unlike
 * Drive comments, a deleted reply is dropped rather than kept as a tombstone,
 * so later replies move down (see `countsAfterReplyRemoved` in read-state.ts)
 * and every slot is a live reply.
 *
 * `location` says where the suggestion is in the document, from
 * `collectSuggestionIds`: whether any tab's content carries its ID, and the
 * tab's title (pass it only in docs with more than one tab).
 */
export function parseSuggestionThread(
  t: docs_v1.Schema$SuggestionThread,
  emailLower: string | undefined,
  location?: { inDocument: boolean; tabName?: string },
): SuggestionThreadData | null {
  const head = t.headPost;
  if (!t.suggestionId || !head?.postId) return null;
  const slots = t.replies ?? [];

  const resolved = t.status === "ACCEPTED" || t.status === "REJECTED";
  const isThreadAuthor = head.author?.me === true;
  const isReplyAuthor = slots.some((r) => r.author?.me === true);
  const lastAction = [...slots].reverse().find((r) => ACTION_OF[r.suggestionAction ?? ""]);
  const iResolvedIt = resolved && lastAction?.author?.me === true;
  const isRead = slots.length > 0 ? slots[slots.length - 1].author?.me === true : isThreadAuthor;

  // Slot-indexed, like DriveComment.
  const replyAuthorMeFlags = slots.map((r) => r.author?.me === true);
  const replyMentionedMeFlags = slots.map((r) => postMentions(r, emailLower));
  // The head post of a suggestion has no text (the suggestion *is* the body),
  // so it can't mention anyone.
  const mentionedMeUnreplied = computeMentionedMeUnreplied(false, replyMentionedMeFlags, replyAuthorMeFlags);

  // The head post's updateTime moves with every new post in the thread, so it
  // already is "last activity"; take the max over all posts in case it lags.
  const times = [head.createTime, head.updateTime, ...slots.flatMap((r) => [r.createTime, r.updateTime])]
    .map(toDate)
    .filter((d): d is Date => d !== null);
  const driveCreatedAt = toDate(head.createTime);
  const driveModifiedAt = times.length > 0 ? new Date(Math.max(...times.map((d) => d.getTime()))) : driveCreatedAt;

  const { type: summaryType, content: summaryContent } = parseSuggestionSummary(t.summaryText);

  const sync: SuggestionThreadSync = {
    id: head.postId,
    suggestionId: t.suggestionId,
    summaryType,
    ...(lastAction ? { lastResolveAction: ACTION_OF[lastAction.suggestionAction!] as SuggestionAction } : {}),
    resolved,
    isThreadAuthor,
    isReplyAuthor,
    iResolvedIt,
    isRead,
    // Suggestions can't be assigned.
    assignedToMe: false,
    mentionedMe: false,
    mentionedMeUnreplied,
    driveCreatedAt,
    driveModifiedAt,
    replyCount: slots.length,
    replySlotCount: slots.length,
    replyDeleted: slots.map(() => false),
    replyAuthorMeFlags,
    replyMentionedMeFlags,
    replyAssignedToMeFlags: slots.map(() => false),
    replyActionFlags: slots.map((r) => !!ACTION_OF[r.suggestionAction ?? ""]),
  };

  const thread: CommentThread = {
    id: t.suggestionId,
    author: head.author?.displayName ?? "Unknown",
    fromMe: isThreadAuthor,
    content: t.summaryText ?? "",
    createdTime: head.createTime ?? "",
    ...(driveModifiedAt ? { modifiedTime: driveModifiedAt.toISOString() } : {}),
    resolved,
    replies: slots.map((r) => {
      const action = ACTION_OF[r.suggestionAction ?? ""];
      return {
        id: r.postId ?? "",
        author: r.author?.displayName ?? "Unknown",
        fromMe: r.author?.me === true,
        content: r.content ?? "",
        ...(r.contentHtml ? { htmlContent: r.contentHtml } : {}),
        createdTime: r.createTime ?? "",
        ...(action ? { action } : {}),
      };
    }),
    ...(location?.tabName ? { tabName: location.tabName } : {}),
    // An open suggestion whose ID is nowhere in the document lost its text: the
    // text was deleted by another suggestion that was then accepted. Google
    // Docs shows it as "Original content deleted". A closed suggestion is out
    // of the document by design, so it gets false rather than a warning.
    ...(location ? { originalContentDeleted: !resolved && !location.inDocument } : {}),
  };

  return { sync, thread, summaryContent };
}

/**
 * Calls `add` with every suggestion ID in a Docs API object, such as a tab's
 * `documentTab`. The API puts them in fields named `suggested…`: lists of IDs
 * (`suggestedInsertionIds`), single IDs (`suggestedInsertionId`) and maps keyed
 * by ID (`suggestedTextStyleChanges`, `suggestedPositionedObjectIds`). Reading
 * them by name rather than by element type finds a suggestion on any kind of
 * element: text, images, chips, tables, list and paragraph styles.
 */
export function collectSuggestionIds(node: unknown, add: (id: string) => void): void {
  if (Array.isArray(node)) {
    for (const v of node) collectSuggestionIds(v, add);
    return;
  }
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (!key.startsWith("suggested")) {
      collectSuggestionIds(value, add);
    } else if (typeof value === "string") {
      add(value);
    } else if (Array.isArray(value)) {
      for (const v of value) if (typeof v === "string") add(v);
    } else if (value && typeof value === "object") {
      for (const id of Object.keys(value)) add(id);
    }
  }
}

// --- Writes (documents.batchUpdate) ---

type Auth = OAuth2Client;

/** Result of a suggestion write: what Docs says it changed. */
export interface SuggestionWriteResult {
  acceptedSuggestionIds: string[];
  rejectedSuggestionIds: string[];
  deletedSuggestionIds: string[];
}

async function batchUpdate(
  auth: Auth,
  googleDocId: string,
  requests: docs_v1.Schema$Request[],
  label: string,
): Promise<SuggestionWriteResult> {
  const docs = createDocs({ version: "v1", auth });
  const t0 = Date.now();
  const res = await docs.documents.batchUpdate({
    documentId: googleDocId,
    requestBody: { requests },
  });
  // One SuggestionResponse per request; flatten them.
  const responses = res.data.suggestionResponses ?? [];
  logInfo(`[Docs] batchUpdate ${label} ${googleDocId} → ${res.data.commentUpdateState ?? "?"} (${Date.now() - t0}ms)`);
  return {
    acceptedSuggestionIds: responses.flatMap((r) => r.acceptedSuggestionIds ?? []),
    rejectedSuggestionIds: responses.flatMap((r) => r.rejectedSuggestionIds ?? []),
    deletedSuggestionIds: responses.flatMap((r) => r.deletedSuggestionIds ?? []),
  };
}

/**
 * Reply to a suggestion and/or accept or reject it, in one batchUpdate so a
 * "reply and accept" lands (or fails) as a unit. The reply goes first, so it
 * appears above the accept/reject post, the way the Docs UI orders them.
 *
 * Docs returns 403 for an accept unless the user can edit the doc, and for a
 * reject unless they can edit it or wrote the suggestion.
 */
export function writeSuggestion(
  auth: Auth,
  googleDocId: string,
  suggestionId: string,
  opts: { reply?: string; action?: SuggestionAction },
): Promise<SuggestionWriteResult> {
  const requests: docs_v1.Schema$Request[] = [];
  if (opts.reply) requests.push({ addCommentReply: { suggestionId, post: { content: opts.reply } } });
  if (opts.action === "accept") requests.push({ acceptSuggestion: { suggestionId } });
  if (opts.action === "reject") requests.push({ rejectSuggestion: { suggestionId } });
  const label = [opts.reply ? "reply" : null, opts.action ?? null].filter(Boolean).join("+");
  return batchUpdate(auth, googleDocId, requests, `${label} suggestion=${suggestionId}`);
}

/** Edit one of the user's own replies. The head post can't be edited. */
export function editSuggestionReply(auth: Auth, googleDocId: string, suggestionId: string, postId: string, content: string) {
  return batchUpdate(
    auth, googleDocId,
    [{ updateCommentPost: { suggestionId, postId, content } }],
    `updateCommentPost suggestion=${suggestionId} post=${postId}`,
  );
}

/**
 * Position of reply `postId` among a suggestion's replies, or null if it isn't
 * there. Read before deleting a reply: the Docs API drops a deleted reply
 * rather than keeping a tombstone, so later replies move down and the stored
 * read boundary has to move with them (see `countsAfterReplyRemoved`).
 */
export async function findSuggestionReplyIndex(
  auth: Auth,
  googleDocId: string,
  suggestionId: string,
  postId: string,
): Promise<number | null> {
  const docs = createDocs({ version: "v1", auth });
  const t0 = Date.now();
  // COMMENTS_VIEW_MODE_INCLUDED is only accepted together with an explicit
  // SUGGESTIONS_INLINE and tab content (the Docs API answers 400 otherwise);
  // the field mask still limits the response to the reply IDs.
  const res = await docs.documents.get({
    documentId: googleDocId,
    includeTabsContent: true,
    suggestionsViewMode: "SUGGESTIONS_INLINE",
    commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED",
    fields: "suggestions(suggestionId,replies(postId))",
  });
  logInfo(`[Docs] documents.get reply positions ${googleDocId} (${Date.now() - t0}ms)`);
  const thread = res.data.suggestions?.find((t) => t.suggestionId === suggestionId);
  const index = thread?.replies?.findIndex((r) => r.postId === postId) ?? -1;
  return index >= 0 ? index : null;
}

/** Delete one of the user's own replies. */
export function deleteSuggestionReply(auth: Auth, googleDocId: string, suggestionId: string, postId: string) {
  return batchUpdate(
    auth, googleDocId,
    [{ deleteCommentReply: { suggestionId, postId } }],
    `deleteCommentReply suggestion=${suggestionId} post=${postId}`,
  );
}

/** Whether `content` exceeds the Docs API's post-length limit. */
export function postContentTooLong(content: string): boolean {
  return Buffer.byteLength(content, "utf8") > MAX_POST_CONTENT_BYTES;
}
