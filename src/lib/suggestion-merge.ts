import { logInfo } from "@/lib/log";
import { gmailActionToSuggestionType } from "@/lib/suggestion-labels";
import { insertGmailThreadIfAbsent, validGmailDiscoId } from "@/lib/comment-merge";
import { parseGmailNotificationFromParsed, type ParsedEmail } from "@/lib/parse-gmail-notification";
import { CommentStatus, CommentType } from "@prisma/client";

/**
 * Merges suggestions from a Gmail notification into the database — the
 * suggestion counterpart of `mergeCommentsFromGmail`.
 *
 * The Docs API suggestion-thread sync is the source of truth: it gives every
 * suggestion row its disco ID (the thread's `headPost.postId`), which is the
 * same ID as a notification's `discussionId`. A refresh runs that sync before
 * this merge, so a notification normally finds its row by ID and does nothing.
 *
 * A notification only inserts a row when no row has its disco ID — a doc whose
 * suggestion threads the user can't read (no comment access), or one the sync
 * couldn't reach this time. That row carries what the notification knows; if
 * the thread sync later sees the suggestion, it links the row by disco ID (and
 * merges it with a `suggest.*`-only row from before the thread sync, if any).
 *
 * There is no content-hash matching: with disco IDs on both sides, nothing
 * needs it (see docs/suggestions.md).
 */
export async function mergeSuggestionsFromGmail(
  docId: string,
  googleDocId: string,
  email: ParsedEmail,
): Promise<{ inserted: number; shouldUnarchive: boolean }> {
  let parsed;
  try {
    parsed = parseGmailNotificationFromParsed(email);
  } catch {
    return { inserted: 0, shouldUnarchive: false };
  }

  if (parsed.type !== "comment" || parsed.suggestions.length === 0) {
    return { inserted: 0, shouldUnarchive: false };
  }

  // Fallback timestamp: email date header (when per-suggestion time isn't parseable)
  const emailDate = parsed.date ? new Date(parsed.date) : null;
  let inserted = 0;

  for (const suggestion of parsed.suggestions) {
    const discoId = validGmailDiscoId(suggestion.discussionId, googleDocId, "[Suggestions:Gmail]");
    if (!discoId) continue;

    const createdAt = suggestion.time ? new Date(suggestion.time) : emailDate;
    const lastReply = suggestion.replies[suggestion.replies.length - 1];
    const modifiedAt = lastReply?.time ? new Date(lastReply.time) : createdAt;

    const didInsert = await insertGmailThreadIfAbsent(docId, discoId, {
      type: CommentType.SUGGESTION,
      suggestionType: gmailActionToSuggestionType(suggestion.action),
      resolved: false,
      // A notification means interesting activity.
      status: CommentStatus.INBOX,
      driveCreatedAt: createdAt,
      driveModifiedAt: modifiedAt,
      replyCount: suggestion.replies.length,
      // Gmail never lists deleted replies, so slot and render space coincide.
      replySlotCount: suggestion.replies.length,
    });
    if (!didInsert) continue;
    logInfo(`[Suggestions:Gmail] ${googleDocId}: inserted ${discoId} (not yet seen by the Docs API sync)`);
    inserted++;
  }

  return { inserted, shouldUnarchive: inserted > 0 };
}
