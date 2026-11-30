// @-mention helpers shared by the Drive comment parser (google-drive.ts), the
// Docs API suggestion-thread parser (docs-suggestion-threads.ts) and the
// extension merge. Kept in its own module so those don't import each other.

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

/**
 * Whether a post @-mentions `emailLower`. Google renders mentions as `mailto:`
 * links in the HTML (and as `@email` in the plain text). The address must match
 * exactly — a substring test would let `bob@b.co` match a mention of
 * `bob@b.com`.
 */
export function postMentionsEmail(
  html: string | null | undefined,
  text: string | null | undefined,
  emailLower: string,
): boolean {
  for (const m of (html ?? "").matchAll(/mailto:([^"'?&\s<>]+)/gi)) {
    let addr = m[1];
    try { addr = decodeURIComponent(addr); } catch { /* keep raw */ }
    if (addr.toLowerCase() === emailLower) return true;
  }
  for (const m of (text ?? "").matchAll(/@([^\s@]+@[^\s@]+)/g)) {
    // Strip trailing punctuation the address can't end with ("@a@b.com,").
    if (m[1].replace(/[.,;:!?)\]}'"]+$/, "").toLowerCase() === emailLower) return true;
  }
  return false;
}
