# Suggestions

## What Suggestions Are

Google Docs has two distinct annotation features:

- **Comments** — threaded discussions attached to selected text. Created from the Insert menu
  or by selecting text and clicking the comment icon.
- **Suggestions** — tracked changes where a collaborator proposes an edit (insertion,
  deletion, or replacement). Created by switching the doc to "Suggesting" mode and typing.
  Suggestions can also be non-text changes like formatting (bold, italic, font), link
  additions, or spacing changes.

Docreview tracks both. This document covers how suggestions work and how they are synced.

---

## Suggestion Threads (Docs API)

Since late 2026 the Docs API exposes suggestions the way Drive exposes comments.
`documents.get` with `commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED` (which requires
`suggestionsViewMode=SUGGESTIONS_INLINE` and tab content, both of which we already send)
returns a doc-wide `suggestions[]` list of `SuggestionThread`s:

| Field | Meaning |
|-------|---------|
| `suggestionId` | `suggest.xxx` — the same ID inline in the body's `suggestedInsertionIds` etc. |
| `status` | `OPEN`, `ACCEPTED` or `REJECTED` |
| `summaryText` / `summaryHtml` | Google's summary: `Add: “x”`, `Delete: “x”`, `Replace: “a” with “b”`, `Format: bold, font`, ... |
| `headPost` | The suggestion itself. `postId` is the **disco ID** (`AAAB…`/`doco.…`); no `content` |
| `replies[]` | Posts after the head, including the accept/reject post (`suggestionAction: ACCEPT/REJECT`) |

Each `Post` has `postId`, `author { displayName, me, user }`, `content`, `contentHtml`,
`createTime`, `updateTime`, `deleted` and `suggestionAction`. The same response also carries
`comments[]` (Drive comment threads in the same shape) and per-tab `commentAnchors`; Docreview
doesn't use those yet.

`fetchDocData` requests `suggestions(...)` alongside the body fields and parses each thread
with `parseSuggestionThread` (`src/lib/docs-suggestion-threads.ts`) into:

- a **sync record** shaped like a `DriveComment` (`id` = disco ID), so suggestion sync can
  reuse the comment helpers for read tracking: resolved, `isThreadAuthor`, `isReplyAuthor`,
  `iResolvedIt`, `isRead`, `mentionedMeUnreplied`, timestamps, live/slot reply counts and the
  slot-indexed per-reply flags;
- a **display thread** (`CommentThread`, `id` = `suggest.xxx`) for the panel, with reply post
  IDs so replies can be edited and deleted, `action: "accept" | "reject"` on the closing post,
  and the suggestion's tab name when the doc has several tabs;
- **display content** parsed from `summaryText`, used when the body has no text for the
  suggestion (accepted and rejected ones) — open suggestions keep the body-derived content.

**Observed behavior** (checked against a real doc with `scripts/probe-suggestion-threads.ts`):

- `headPost.postId` is the disco ID — `?disco=<postId>` scrolls to the suggestion.
- Closed suggestions stay in the list (accepted/rejected months earlier were still there), and
  the closing post records who accepted/rejected and when.
- Every inline `suggest.*` ID had a thread with the same `suggestionId`, one-to-one.
- Posts created recently get `doco.…` IDs; older ones `AAAB…`; both appear in one thread.
- The head post's `updateTime` moves with each new post in the thread, so it is effectively
  "last activity". Docreview takes the max over all post times anyway.
- `author.me` is `true` for the signed-in user and **absent** (not `false`) for others.
- @-mentions are `mailto:` links in `contentHtml` (and `@email` in `content`).
- `addCommentReply` / `acceptSuggestion` / `rejectSuggestion` show up in an immediate re-read.
- **Deleted replies are dropped, not returned as placeholders.** Despite `Post.deleted` in the
  reference, a thread with a deleted reply simply lists the remaining ones, and there is no
  `includeDeleted`-style option. The deletion does bump the head post's `updateTime`. So
  suggestion threads have no tombstones — see
  [Read tracking can't see deleted replies](#read-tracking-cant-see-deleted-replies). (The
  parser still honors `deleted: true` if it ever appears.)

**Not yet verified:** that suggestions in headers/footers/footnotes are in the list, and how a
commenter (vs editor) or viewer is treated. A 403 on the threaded request falls back to the body-only sync below.

## Sync Approach

`syncComments` uses `syncSuggestionThreads` whenever `fetchDocData` returned threads, and the
body-only `syncDocsSuggestions` only as a fallback.

### Thread sync (normal path)

For each thread:

1. **Match** the row by `googleSuggestionId`, then by `googleCommentId` (disco ID), then — for
   the rare row with neither ID (a Gmail notification whose link had no usable disco ID) — by a
   unique content-hash match.
2. **Merge** if both lookups found *different* rows (a body-only row with the suggestion ID and
   a Gmail-created row with the disco ID): the suggestion-ID row is deleted and its ID moved
   onto the disco-ID row, which came from a live source and carries the user's read state.
   A star on either survives. A row claimed by an earlier thread in the same pass is skipped,
   so a row whose IDs were once paired wrongly can't be merged away or flip back and forth.
   - **Comment rows that are really suggestions.** Drive's `comments.list` sometimes returns a
     suggestion thread as a comment (see below), and Drive comment sync stored it as a
     `COMMENT` row under the suggestion's disco ID. The thread sync loads those too and
     converts the row into the suggestion's row (it is the same thread, with the user's read
     state and star). From then on, Drive comment sync skips any comment whose ID belongs to a
     suggestion row (and `syncSingleComment` leaves such a row alone), since a second row
     under that disco ID would violate the `(docId, googleCommentId)` unique index.
3. **Create** a missing row with both IDs, the thread's timestamps, authorship, mentions and
   counts. Status and read state follow the comment rules (`computeInitialInboxStatus`,
   `initialReadSlotCount`), and an Inbox row the user hasn't read unarchives the doc. One
   exception: a suggestion that **closed before the doc's last full sync** is history the old
   sync simply couldn't see; it is filed as read and Archived without unarchiving anything.
   When the doc has no sync time (never synced, or cleared after a transient failure), the
   time it was added to Docreview is the cutoff instead — so on a newly added doc, suggestions
   closed before it was added are history too.
4. **Update** an existing row. Activity is new *live* reply slots or a change in resolved
   state (not timestamps — Gmail writes minute-precision times, so comparing them would
   flap). Status uses `computeSuggestionStatusUpdate` and doc unarchive
   `suggestionShouldUnarchive` (`src/lib/suggestion-status.ts`); the read boundary uses `nextReadSlotCount`, exactly as for comments.
   - **Quiet baseline on first link.** A row without a disco ID has never been linked to a
     thread — it came from the body-only sync, which knew nothing of replies, so its counts
     are zeros rather than an earlier view of the thread. Diffing against them would report
     the whole history as new. The first link instead fills in the metadata, marks the
     thread read, and changes status only as the body-only sync would have (an Inbox row
     that has closed moves to Archived). This is what keeps the rollout from flooding
     Inboxes with old replies and old accepts.
5. **Close** rows whose suggestion is missing from the list. With every open and closed
   suggestion in the list, absence means the suggestion no longer exists (its author withdrew
   it). Rows with a `suggest.xxx` ID close on any sync; rows with only a disco ID only on a
   full sync, because hint-driven syncs run right after the user acted in the doc, where a
   lagging read could omit a suggestion created moments ago.

The suggestion type comes from the body classification when the suggestion is open (it
detects formatting changes rendered as delete+insert of identical text) and from the summary
label otherwise. The content hash is computed from body text when there is some and left
as-is otherwise; for thread-linked rows it only matters to Gmail's fallback matching, which
now matches by disco ID first anyway.

### Single-suggestion sync

There is no per-suggestion read, so `syncSingleSuggestion(doc, key)` reads the whole doc once
and runs the thread sync over all of it as a partial sync (no disco-only closing, no sync
timestamp), then returns the requested row, its display thread and content. It backs the
per-suggestion Refresh, the thread GET/POST for suggestions, and the re-read after every
suggestion write. No freshness retry is needed: re-reads straight after writes have
always included them.

### Body-only fallback

When the Docs API won't return suggestion threads (it answers the `commentsViewMode`
request with a 403 — the user can't view comments), `fetchDocData` retries without
`commentsViewMode` and `syncComments` falls back to `syncDocsSuggestions`, the sync
Docreview used before threads existed. It reads `documents.get` with
`suggestionsViewMode: "SUGGESTIONS_INLINE"` and `includeTabsContent: true`, then
recursively walks the structural elements of every tab (including nested child tabs,
tables, and table-of-contents blocks) to collect all pending suggestion IDs (`suggest.xxx`). Each is upserted into the Comment table:

- **Create** (new): `type: "SUGGESTION"`, `googleSuggestionId` set to the `suggest.xxx` ID,
  `suggestionType` set, `resolved: false`, `status: "INBOX"` if `doc.role === "AUTHOR"`,
  otherwise `"ARCHIVED"`. `driveCreatedAt` and `driveModifiedAt` are set to
  `doc.lastModifiedInDrive` (Docs API doesn't provide per-suggestion timestamps).
- **Update** (existing): only `suggestionType` is updated (preserves user-set status).

After upserting, any `suggest.xxx` records **no longer in the Docs API response** are
marked `resolved: true` (the suggestion was accepted or rejected). This runs even when the
Docs API returns zero suggestions, so the last remaining suggestion is correctly resolved —
and in that case rows without a `googleSuggestionId` are resolved too (see
[Resolution and cleanup](#resolution-and-cleanup)).

The resolution step treats absence as proof of closure, so it only runs on an
**authoritative** read. `fetchDocData` handles its own errors (except `invalid_grant`, an
expired OAuth token, which it rethrows so the route can answer 401 — see `docs/auth.md`)
and returns an empty suggestion list on failure, so it also sets `suggestionsUnavailable`
to say why the list is empty: `"denied"` when Drive refused the call with a 403 or 404 — including the view-only case,
where it is retried without suggestion fields and succeeds with text but no suggestion data
— and `"error"` for any other failure. Only the HTTP status decides which; the message
regex nearby widens the choice of log level, not this, since "settled" means callers stop
retrying. `syncComments` returns before Phase 3 either way — `suggestionsDenied` for
`"denied"`, `transientError` for `"error"` — so nothing is resolved from a list we were
never allowed to see. This mirrors `permissionDenied` / `commentsAreHidden()` on the
comments side.

`suggestionsDenied` is deliberately **not** `permissionDenied`: the doc's comments synced
fine, so it isn't a failed doc, and counting it as one would let a set of view-only docs
zero out the success count and block the Drive changes-token update (see
[`refresh.md` § Systemic Failure Protection](./refresh.md#systemic-failure-protection-allfailed)).

## Writes (Docs API batchUpdate)

`src/lib/docs-suggestion-threads.ts`:

| Action | Request | Who may |
|--------|---------|---------|
| Reply | `addCommentReply { suggestionId, post: { content } }` | Anyone who can comment |
| Accept | `acceptSuggestion { suggestionId }` | Editors (403 otherwise) |
| Reject | `rejectSuggestion { suggestionId }` | Editors or the suggestion's author |
| Edit a reply | `updateCommentPost { suggestionId, postId, content }` | The reply's author; not the head post |
| Delete a reply | `deleteCommentReply { suggestionId, postId }` | The reply's author; not a post with an action |

`writeSuggestion` sends a reply and an accept/reject in **one** `batchUpdate`, reply first,
so "reply and accept" lands as a unit and the reply sits above the accept post, as the Docs
UI orders them. The response's `suggestionResponses` lists the accepted/rejected IDs.

All of these accept the `drive` OAuth scope the app already requests, so no re-consent was
needed. Post content is capped at 2048 UTF-8 bytes; the routes check before calling. Like
comment writes, they run inside `withViewedTimePinned`. The Docs API returns **400** (not 403)
when you edit or delete a post that isn't yours, or act on a suggestion that's already closed;
the routes map those to 403 and 409 respectively. `deleteSuggestion` (withdraw your own
suggestion) exists but isn't offered.

Routes: `POST /threads/reply` (`content`, `suggestionAction`), `PATCH`/`DELETE /threads/edit`
(replies only) — see `docs/api-routes.md`. The UI offers Reply, Accept, Reject and
Reply & Archive on an open suggestion, Reply and Reply & Archive on a closed one, and the
edit/delete menu on the user's own replies.

---

## Why Drive API Is Not Used for Suggestions

`comments.list` (Drive API) exposes some suggestions as comment threads, but it is
unreliable: in testing, a document with 4 pending suggestions (confirmed by Docs API)
returned only 1 via `comments.list`. The others were invisible. The exact rule is
undocumented.

Additionally, the `anchor` field that Drive uses to mark suggestion threads comes in two
formats:

- **JSON format**: `{"r":"head","a":[{"ct":"sgst","si":"suggest.xxxxx"}]}`
- **Plain string**: `kix.ms71xr5lj8t`

The plain `kix.xxx` format cannot be used to identify suggestions because regular comments
in older Google Docs use the same anchor style. The JSON format is unambiguous but only
appears in newer docs, and Drive still doesn't surface all suggestions that way.

Because of these reliability problems, **Docreview does not use Drive API to detect or
store suggestions**. All suggestion data comes from the Docs API — which, since its suggestion
threads arrived, also covers what Drive's comment endpoints were missing.

---

## ID Split: googleSuggestionId vs googleCommentId

Suggestions are stored with two separate ID fields:

- **`googleSuggestionId`** — the Docs API ID (`suggest.xxx`). Used for every Docs API read
  and write and as the key for suggestion content and thread maps.
- **`googleCommentId`** — the disco ID (`AAAB0xxx` or `doco.xxx`): the thread's
  `headPost.postId`. Used for `?disco=` deep links, to join with Gmail notifications, and to
  key the extension's per-thread flags.

The thread sync sets both on every suggestion it sees. A row can still have just one: a
disco-only row that a Gmail notification created before the next sync, or a
suggestion-ID-only row from the body-only fallback.

Comments use only `googleCommentId` (Drive comment ID). Both fields have unique indexes
with `docId`. PostgreSQL treats NULLs as distinct in unique constraints, so NULL values
in either field don't conflict.

## Cross-Source Merge (Docs API + Gmail)

Suggestion rows come from two writers: the Docs API sync and Gmail notification merge
(`suggestion-merge.ts`). With thread data, every Docs API row carries the disco ID, and a
Gmail notification's `discussionId` is that same ID, so the two join on `googleCommentId`
directly. A Gmail notification that arrives first inserts a disco-only row, which the next
thread sync links by disco ID (merging it with a body-only row for the same suggestion if
one exists — see [Thread sync](#thread-sync-normal-path)).

The content hash (`suggestionContentHash`) is the fallback join, used only where an ID
can't be: a Gmail row whose notification link had no usable disco ID, and docs in the
body-only fallback, where Docs API rows have no disco ID.

**Observed source behavior.** Each source exposes suggestion text differently, and the
normalizer rules below are driven by these observations:

| Source | Whitespace | Length | Truncation marker |
|--------|------------|--------|-------------------|
| Docs API (`documents.get` body) | Verbatim, including paragraph-crossing newlines | Full | — |
| Gmail notification body | Trimmed and whitespace runs collapsed to one space | ~100 chars | Single-character `…` glyph |

Because Gmail ships pre-truncated + collapsed text while the Docs API ships full text, the
hash can only match if the stricter treatment is applied to every input.

**Text Normalization:** To ensure the Docs API and Gmail hashes match, both strings are
normalized before hashing:
1. Trailing ellipses (both `...` and `…`) are removed — this allows truncated Gmail
   text to match full Docs API text.
2. Strings are trimmed and all whitespace sequences (including newlines) are replaced
   by a single space.
3. The normalized string is truncated to 100 characters.
4. Truncated strings are trimmed again to ensure no trailing spaces.

**Assembly Logic:** When collecting suggestion fragments from the Docs API, Docreview
preserves structural newlines between fragments (e.g., when a suggestion spans multiple
paragraphs). This ensures that normalized whitespace exists between these fragments in the
final hash. Only the final trailing newline of the fully concatenated suggestion is
stripped before storage.

### What Gmail merge writes

| Column | Gmail notification | Rule |
|--------|-------------------|------|
| `googleCommentId` | `discussionId` (`AAA*` or `doco.*`) | Set on insert / hash match |
| `suggestionContentHash` | from notification text | Only fills when missing (the notification is a truncated snapshot) |
| `suggestionType` | from Add/Delete/Replace/Other | On insert |
| `driveCreatedAt` / `driveModifiedAt` | `time` (minute precision) | On insert / hash match; the thread sync later writes exact times |
| `replyCount` / `replySlotCount` | `replies.length` | High-water marks (below) |
| `status` | — | Inserted as `INBOX`; an unresolved `ARCHIVED` hash match is promoted to `INBOX` |

When Gmail finds the row by disco ID (the normal case once the thread sync has linked it),
it only fills a missing hash — the thread sync owns everything else.

**Gmail reply counts:** A notification carries no read state and never lists deleted
replies, so the merge takes each count as a high-water mark against its own column and
leaves the read boundary alone. Because the boundary is a *read* count, raising the total
is by itself what makes the new replies unread. Raising `replySlotCount` keeps the next sync
from counting the same replies as new a second time.

### Resolution in the body-only fallback

*The thread sync reads accepted/rejected status directly and closes a missing row only
because the suggestion no longer exists — see [Thread sync](#thread-sync-normal-path). This
section is the body-only fallback.*

Only pending suggestions appear in the document body. After upserting live suggestions, any
row **with a `googleSuggestionId`** that is not in the live set is marked `resolved: true`
(and `INBOX → ARCHIVED`; other statuses such as `MUTED` are kept). Absence is the only signal
the body gives, so accepted, rejected and withdrawn look the same.

Rows without a `googleSuggestionId` (Gmail-first rows) are **not resolved while any
suggestion is still live**: hash matching is too fragile to prove an individual one is gone.
The exception is an empty live set on a full sync, which closes every unresolved row —
there's no live suggestion a row could have failed to match. Hint-driven syncs (run seconds
after the user acted in the doc, where a lagging read could look empty) leave those rows for
the next full sync. The `fields` mask covers tab bodies, tables and tables of contents only,
so a doc whose only open suggestions are in headers/footers/footnotes can look empty here.

If hash matching fails, a Gmail row and a Docs API row can stay separate for the same
suggestion. With the thread sync available both get linked by ID; in the fallback the
Gmail row may linger as a duplicate until the doc has no live suggestions left.

---

## Chrome Extension

Suggestions use the extension exactly the way comments do: for the DOM-only state Google's
APIs don't expose, nothing else. Threads, content, status and read state all come from the
Docs API; the extension never writes suggestion rows.

- **Thread flags.** `getThreadInfoFromDoc()` (the extension's `getCommentsAndSuggestions`
  message) returns `{ id, originalContentDeleted, tabName }` for every comment and suggestion
  in the open doc tab. The comments page merges them into its thread map by disco ID — for
  a suggestion, laid over the Docs API thread (keyed by `suggest.xxx`) — on page load, when
  the doc tab becomes ready (`docReady`), and after a page Refresh. A per-thread Refresh asks
  for one item with `getCommentFromDoc()`, which finds suggestions as well as comments.
- **Sync hints.** When the user acts in the doc, the extension posts a hint to
  `POST /api/docs/sync-comments/[googleDocId]`; for a suggestion that runs the thread sync
  (`commentType: "suggestion"`).
- **Navigation and selection** (`?disco=`, in-page scrolling, highlighting the selected
  row) work the same for both kinds.

**Partial scrapes:** Disco ID extraction can fail on list items whose Closure click handlers
aren't wired up yet. Those items are **dropped, never given a placeholder ID** — see
"Missing disco IDs are transient, never placeholders" in docs/comment-tracking.md. The
extension retries in-page and reports any remaining drops as `missingIdCount`; the page
merges what it got and schedules a re-fetch (3 retries, 2s apart).

**Orphaned suggestions:** When the text a suggestion was anchored to is deleted from the
document, Google Docs shows "Original content deleted" above it. The extension detects this
via the item's aria-label (which includes "The original content is deleted."); the
`docos-docoview-tesla-conflict` CSS class and the orphaned header div appear on all
stream-view items when the Comments panel is open, so they are unreliable. The flag shows as
the "Deleted" badge and the "Original content deleted" warning, as for comments.

An extension build from before this change still answers `getCommentsAndSuggestions` with
full suggestion objects; the page reads only the three info fields, so it keeps working
(it just can't look up a single suggestion's flags until updated).

---

## Disco URLs (Jumping to a Suggestion)

Google Docs supports `?disco={id}` to open the doc and jump directly to a comment or
suggestion thread. The ID must be a Drive comment ID (`AAAB0xxx`, or the newer `doco.<base64url>` format).

Every suggestion the thread sync has seen has `googleCommentId` (the thread's
`headPost.postId`), and the Open button uses `?disco=` to jump directly to it. Only a row
from the body-only fallback, with just `googleSuggestionId`, opens the doc without `?disco=`.

Clicking a row always opens the doc using `window.open` with a named window
(`"docreview-comment-window"`) so repeated clicks reuse the same tab.

---

## Limitations

### What still can't be done

- **The suggestion itself can't be edited** — `updateCommentPost` refuses a suggestion
  thread's head post. Only replies are editable.
- **Withdrawing a suggestion** (`deleteSuggestion`, author only) isn't offered.
- **Closed suggestions can't be reopened** — there's no API for it (nor in the Docs UI).
- **No incremental read.** Every sync reads the whole document (body for the text diff, plus
  all threads). There is no per-suggestion or changed-since read.

### Body-only fallback limits

When the Docs API won't return suggestion threads for a doc, the old limits apply to it:
no disco ID (no `?disco=` navigation, no join with Gmail other than by content hash), no
authorship, mention or reply data, timestamps approximated from `doc.lastModifiedInDrive`,
closure inferred from absence, and no reply/accept/reject from Docreview. Gmail
notifications fill in what they can (disco ID, reply count, times).

### Read tracking can't see deleted replies

Comments are protected against deleted replies by Drive's tombstones. Suggestions aren't:
the Docs API drops a deleted reply from the thread outright (observed — see
[Suggestion Threads](#suggestion-threads-docs-api)), and Gmail notifications likewise list
only what Google renders. So a suggestion's read boundary is a count against the live
replies, and `replySlotCount` from the thread sync is a live count that can go *down*. The
boundary is clamped to the current total, so a later reply after a deletion is still
detected as new.

Two cases still go wrong:

- **A deletion below the boundary slides it.** Deleting a reply the user had already read
  shifts every later message down one, so the boundary covers one message too many and the
  first unread reply is silently credited as read.
- **A deletion can cancel out a new reply.** If a reply is deleted and another posted
  between two syncs, the count is unchanged and the new reply isn't flagged as unread.

A Gmail-only row also keeps a `replyCount` high-water mark, so a deleted reply can leave a
phantom unread message until the thread sync links the row (it writes the live count).

Both are accepted: most suggestions never get a reply thread, a reply being *deleted* on one
is rarer still, and the error is one message wide and clears on the next activity in the
thread. An exact fix is possible now, since thread posts carry IDs and exact `createTime`s:
store the read boundary as the last-read post's ID (or creation time) instead of a count —
see [comment-tracking.md](./comment-tracking.md#suggestions-have-no-tombstones-and-what-that-costs)
for the trade-offs of a timestamp watermark, which were about imprecise scraped times that
the Docs API no longer has.

### Suggestion text content

Suggestion text (inserted and deleted strings) is fetched on page load via `fetchDocData`,
which makes a single `documents.get` call with `SUGGESTIONS_INLINE` and `includeTabsContent: true`
to extract both suggestion content and document body text from all tabs. Results are keyed by
`suggest.xxx` (`googleSuggestionId`). Accepted and rejected suggestions have no text left in
the body; their content is parsed from the thread's `summaryText` instead (`Add: “x”` →
inserted `x`, `Replace: “a” with “b”` → deleted `a`, inserted `b`; anything else becomes
the description).

### Non-text suggestions (formatting, links, etc.)

Not all suggestions involve text changes. Formatting suggestions (bold, italic, font changes),
link additions/removals, and other style changes modify text properties without inserting or
deleting text. These are detected via two paths:

1. **Docs API body**: `fetchDocData` requests `suggestedTextStyleChanges` on text runs. For
   suggestion IDs that appear only in style changes (not in `suggestedInsertionIds` or
   `suggestedDeletionIds`), a human-readable `description` is generated from the style
   change flags (e.g., "Bold", "Add link: https://...", "Font: Arial"). Note that
   `SUGGESTIONS_INLINE` mode represents formatting changes as delete + insert of identical
   text with different styling — these are detected by comparing inserted vs deleted text.
2. **Docs API thread summary**: `summaryText` gives Google's own label for every suggestion
   (e.g., "Format: bold, font"). It is the description for closed suggestions, which have
   nothing left in the body.

The description flows through `SuggestionContent.description` and is displayed in the UI
instead of the old/new text diff. The anchor text (the text being reformatted) is captured
from `run.content` and displayed in a blockquote, matching the comment anchor text style.
For text-change suggestions (INSERT/DELETE/EDIT), the anchor text blockquote is suppressed
— the old/new text already conveys the same information. Only non-text suggestions show
the anchor text blockquote.

Non-text suggestions use `suggestionType: OTHER` in the DB with empty `insertedText` and
`deletedText`. Their content hashes all collide (`OTHER||`), but primary matching uses
`googleSuggestionId` or `googleCommentId`, so this is acceptable.

### Permissions and View-Only Access

If a user has "Viewer" access to a document but lacks permission to view suggestions or comments, the Docs API call with `suggestionsViewMode: "SUGGESTIONS_INLINE"` will fail with a `403 Forbidden` error indicating `permission to access the document suggestions`. The threaded call (`commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED`) is refused with a 403 when the user can't view comments.

Docreview handles this gracefully:
- A 403 on the threaded call falls back to the body-only call (and its sync), so a user who can see suggestions but not comments still gets them.
- In `fetchDocData`, it logs a warning and retries the fetch *without* requesting suggestions so the document text can still be displayed. The retry can't see suggestions at all, so the result is flagged `suggestionsUnavailable: "denied"` — otherwise its empty suggestion list would be indistinguishable from a doc with none.
- In `syncComments`, that flag makes the suggestion phase return early with `permissionDenied` before any resolution runs, so existing suggestions in the database are left untouched (not incorrectly marked as resolved).
- In `fetchAllThreads` (which powers the thread view for the UI), 403 errors are caught and logged as warnings, returning empty lists so the page can continue functioning and load the document text.
