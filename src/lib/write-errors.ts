/**
 * Error responses for routes that write to a Google doc (reply, resolve,
 * accept/reject, edit, delete) and then re-read what they wrote.
 *
 * Every such route maps the same failures to the same statuses. Only the
 * messages differ, so each route passes its own message table:
 *
 * - offline mode → 503
 * - expired OAuth token → 401 with the reauth message (`invalidGrantResponse`)
 * - the write landed but the re-read failed → 502 with a "saved, but couldn't
 *   re-read" message, never a plain failure, so the user doesn't repeat it
 * - rate limited (a 403 or 429 with a rate-limit reason) → 429 "try again"
 * - Google refused (403) → 403, and gone (404) → 404, logged as warnings since
 *   both are expected outcomes (see AGENTS.md)
 * - optionally 400 → a route-chosen status (the Docs API answers 400 for some
 *   refusals, like acting on an already-closed suggestion)
 * - anything else → 502
 */
import { NextResponse } from "next/server";
import { invalidGrantResponse, isDriveErrorCode, isRateLimitError } from "@/lib/google-drive";
import { OfflineModeError } from "@/lib/offline";
import { logError, logWarning } from "@/lib/log";

/** Thrown when the write succeeded but reading the result back didn't, so the
 *  failure is never reported as though the change hadn't been made. */
export class PostWriteError extends Error {
  constructor(readonly cause: unknown) {
    super("post-write sync failed");
  }
}

export interface WriteErrorMessages {
  offline: string;
  /** The write landed but the re-read failed. */
  landed: string;
  forbidden: string;
  notFound: string;
  /** How to report a 400. Without it, a 400 falls through to `failed`. */
  badRequest?: { status: number; message: string };
  failed: string;
}

export interface WriteErrorContext {
  /** What was attempted, for logs, such as "reply on suggestion suggest.x".
   *  Use IDs only, never titles or content. */
  label: string;
  docId: string;
  /** Set once the write call returned, so a later failure counts as "landed"
   *  even when it wasn't wrapped in a PostWriteError. */
  writeLanded?: boolean;
}

export function writeErrorResponse(
  err: unknown,
  messages: WriteErrorMessages,
  ctx: WriteErrorContext,
): NextResponse {
  const { label, docId } = ctx;
  if (err instanceof OfflineModeError) {
    return NextResponse.json({ error: messages.offline }, { status: 503 });
  }
  const reauth = invalidGrantResponse(err);
  if (reauth) return reauth;
  if (err instanceof PostWriteError || ctx.writeLanded) {
    logError(`[API] ${label} succeeded but re-reading it failed (doc ${docId}):`, err instanceof PostWriteError ? err.cause : err);
    return NextResponse.json({ error: messages.landed }, { status: 502 });
  }
  // Checked before 403: Google reports rate limits as 403 too, and telling the
  // user they lack access would be false.
  if (isRateLimitError(err) || isDriveErrorCode(err, 429)) {
    logWarning(`[API] ${label} was rate limited on doc ${docId}`);
    return NextResponse.json({ error: "Google is rate limiting requests right now. Wait a moment and try again." }, { status: 429 });
  }
  if (isDriveErrorCode(err, 403)) {
    logWarning(`[API] Google refused ${label} on doc ${docId} (code 403)`);
    return NextResponse.json({ error: messages.forbidden }, { status: 403 });
  }
  if (isDriveErrorCode(err, 404)) {
    logWarning(`[API] ${label} failed: target no longer exists on doc ${docId} (code 404)`);
    return NextResponse.json({ error: messages.notFound }, { status: 404 });
  }
  if (messages.badRequest && isDriveErrorCode(err, 400)) {
    logWarning(`[API] Google rejected ${label} on doc ${docId} (code 400)`);
    return NextResponse.json({ error: messages.badRequest.message }, { status: messages.badRequest.status });
  }
  logError(`[API] Failed ${label} for doc ${docId}:`, err);
  return NextResponse.json({ error: messages.failed }, { status: 502 });
}
