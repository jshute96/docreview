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

**Not yet verified:** that deleted replies come back as `deleted: true` placeholders (the
reference says so; the parser handles them like Drive tombstones), that suggestions in
headers/footers/footnotes are in the list, and how a commenter (vs editor) or viewer is
treated. A 403 on the threaded request falls back to the body-only sync below.

## Sync Approach

`syncComments` uses `syncSuggestionThreads` whenever `fetchDocData` returned threads, and the
body-only `syncDocsSuggestions` only as a fallback.

### Thread sync (normal path)

For each thread:

1. **Match** the row by `googleSuggestionId`, then by `googleCommentId` (disco ID), then — for
   the rare row with neither ID (a Gmail notification whose link had no usable disco ID) — by a
   unique content-hash match.
2. **Merge** if both lookups found *different* rows (a body-only row with the suggestion ID and
   a Gmail/extension row with the disco ID): the suggestion-ID row is deleted and its ID moved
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
   state (not timestamps — the extension and Gmail write minute-precision times, so comparing
   them would flap). Status uses `computeSuggestionStatusUpdate` and doc unarchive
   `suggestionShouldUnarchive` (`src/lib/suggestion-status.ts`, shared with the extension
   merge); the read boundary uses `nextReadSlotCount`, exactly as for comments.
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
  `headPost.postId`. Used for `?disco=` deep links and to join with Gmail notifications and
  the extension.

The thread sync sets both on every suggestion it sees. A row can still have just one: a
disco-only row that Gmail or the extension created before the next sync, or a
suggestion-ID-only row from the body-only fallback.

Comments use only `googleCommentId` (Drive comment ID). Both fields have unique indexes
with `docId`. PostgreSQL treats NULLs as distinct in unique constraints, so NULL values
in either field don't conflict.

## Cross-Source Merge (Docs API + Gmail)

With thread data, the Docs API row carries the disco ID, so Gmail notifications and extension
scrapes find it by `googleCommentId` directly. The content-hash machinery below is now the
fallback: it pairs rows from sources that arrived before the thread sync linked them, and
rows on docs in the body-only fallback.

A content hash (`suggestionContentHash`) enables matching across sources.

**Observed source behavior.** Each source exposes suggestion/comment text
differently, and the normalizer rules below are driven by these observations:

| Source | Whitespace | Length | Truncation marker |
|--------|------------|--------|-------------------|
| Docs API (`documents.get`) | Verbatim, including paragraph-crossing newlines | Full | — |
| Drive API (`comments.get`) | Verbatim | Full | — |
| Gmail notification body | Trimmed and whitespace runs collapsed to one space | ~100 chars | Single-character `…` glyph |
| Docs UI (extension scrape) | Trimmed and collapsed | ~100 chars | Single-character `…` glyph |

Because Gmail and the extension both ship pre-truncated + collapsed text while
the Docs/Drive APIs ship full text, the hash can only match if we apply the
strictest treatment of the three sources to every input.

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


### Column sources and merge rules

*"Docs API" in this table is the body-only fallback; with threads, the Docs API supplies
every column (see [Thread sync](#thread-sync-normal-path)).*

| Column | Docs API (Drive sync) | Gmail notification | Merge rule |
|--------|----------------------|-------------------|------------|
| `googleSuggestionId` | `suggest.xxx` | — | Drive only |
| `googleCommentId` | — | `discussionId` (`AAA*` or `doco.*`) | Gmail / Extension |
| `suggestionContentHash` | computed from text | computed from text | Drive & Extension refresh on each sync; Gmail only fills when missing |
| `type` | SUGGESTION | SUGGESTION | Either |
| `suggestionType` | INSERT/DELETE/EDIT/OTHER | mappable from Add/Delete/Replace/Other | Either |
| `resolved` | lifecycle (false→true) | — | Drive authoritative |
| `driveCreatedAt` | `doc.lastModifiedInDrive` (approx) | `time` (minute precision) | Gmail preferred (more accurate) |
| `driveModifiedAt` | `doc.lastModifiedInDrive` (approx) | `time` (minute precision) | Gmail preferred; extension updates with last reply timestamp |
| `replyCount` | 0 (always) | `replies.length` | High-water mark: `max(existing, replies.length)` |
| `replySlotCount` | 0 (always) | `replies.length` (a lower bound) | High-water mark against the slot column. A notification lists only the messages Gmail shows, never deleted ones, so N replies proves there are *at least* N slots — see below. |
| `isThreadAuthor` | false | — | false |
| `isReplyAuthor` | false | — | false |
| `mentionedMe` | false | — | false |
| `readSlotCount` / `readMessageCount` | 0 (default) | 0 (default) | Extension authoritative (messages through my last contribution) |

**Extension source:** When extension suggestions are merged into the DB, the merge also
populates `isThreadAuthor` and `isReplyAuthor` from the `isMine` flag, `mentionedMe` and
`mentionedMeUnreplied` by checking reply HTML for the user's email address, `resolved`
from the accepted/rejected status, and `readSlotCount` from where my last action (reply
or accept/reject) falls in the thread — see docs/comment-tracking.md#read-tracking. The extension merge also applies comment-like inbox status
rules (see docs/inbox-states.md): new suggestions get status based on mention, doc
role, and participation; existing suggestions are promoted to INBOX on new activity
when relevant (e.g., new replies mentioning me, or new activity on a suggestion I'm
involved in). MUTED suggestions are only promoted when a new reply @-mentions me.
`replySlotCount` takes a high-water mark against its stored value, exactly as the Gmail
path does and for the same reason: the extension scrapes the rendered thread, which hides
deleted replies, so its count is a live one and only a lower bound on slots. Writing it
straight through would undo a higher value Gmail had already established, and the next
Drive sync would read the difference as new replies. `replyCount` is a plain overwrite --
it is what the thread draws now.
The `suggestionContentHash` is refreshed in case the formula or suggestion content
changed — the extension reads live content, so two snapshots taken at different
times may yield different hashes, and refreshing lets a later match succeed once
all sources are caught up. The Docs API path refreshes the hash on the same
grounds. Gmail merge, by contrast, only fills the hash when it is missing: Gmail
notification text is a point-in-time snapshot (often truncated with an ellipsis),
so it should not override a fresh hash written by Drive or Extension.
Doc-level unarchive is gated on the thread being unread, so my own last action (typing a
reply, accepting/rejecting) won't resurface an archived doc.

**Gmail reply counts:** A notification carries no read state and never lists deleted
replies, so the merge takes each count as a high-water mark against its own column and
leaves the read boundary alone. Because the boundary is a *read* count, raising the total
is by itself what makes the new replies unread. Raising `replySlotCount` matters for what
happens next: if it lagged, the following Drive sync would see the true slot count exceed
it, read that as new replies, and mark the thread unread a second time — including replies
the user had already read through the notification. On a thread that has a tombstone the
bound is loose (Gmail can't see the deleted reply), so the slot count can still lag; it
only ever errs low, which over-reports later but never hides a reply.

That guarantee covers `replySlotCount` only — `replyCount` is a live count and *can* hide a
reply. See [Read tracking can't see deleted replies](#read-tracking-cant-see-deleted-replies).

**Future:** `isThreadAuthor`, `isReplyAuthor`, `mentionedMe`, and `resolved` could
potentially be derived from parsed Gmail notifications but are left for later.

### Merge scenarios

**Drive syncs first (typical):** Creates row with `googleSuggestionId` + content hash.
Gmail merge later finds by content hash, fills in `googleCommentId`, raises both reply
counts to their high-water marks,
overwrites `driveCreatedAt` with the Gmail notification timestamp (more accurate than
Drive's `doc.lastModifiedInDrive` approximation), and updates `driveModifiedAt` from
the last reply timestamp if newer. If the suggestion is unresolved and `ARCHIVED`, Gmail
merge promotes it to `INBOX` (a notification means interesting activity). Already-resolved
and `MUTED` suggestions are left alone. Both promotion and insertion set `shouldUnarchive`,
which moves the parent doc from ARCHIVED to INBOX via `unarchiveDocIfNeeded()`.

**Gmail arrives first:** Inserts row with `googleCommentId`, content hash, `suggestionType`,
`driveCreatedAt` from Gmail time, both reply counts, and `status: "INBOX"`. Drive sync later finds by content hash
and fills in `googleSuggestionId`. The Gmail timestamp is preserved as `driveCreatedAt`.

**Disco-only / Suggestion-only merge:** If a sync path (Extension, Gmail, or Docs API) finds
an existing record by one ID (e.g., disco ID) but that record is missing the other ID (e.g.,
suggestion ID), it looks for a "partner" record with the same content hash that has the
missing ID but no disco ID. If exactly one such partner is found, the two records are merged
into one, and the partner record is deleted. This handles cases where different sources
initially created separate records for the same suggestion.

**No unique hash match:** If content hash matches zero or multiple rows, Drive sync inserts
a new record. This may create duplicates for the same suggestion — see below.

### Resolution and cleanup

*This describes the body-only fallback. The thread sync reads accepted/rejected status
directly and closes a missing row only because the suggestion no longer exists — see
[Thread sync](#thread-sync-normal-path).*

When the Docs API is scanned, only pending (unresolved) suggestions appear in the document
body. After upserting live suggestions, any suggestion row **with a `googleSuggestionId`**
that is not in the live set is marked `resolved: true` and archived.

Rows without a `googleSuggestionId` (extension-only or Gmail-first rows) are **not
resolved by the Docs API sync while any suggestion is still live**. The Docs API cannot
reliably determine whether an individual one of these suggestions is gone — content hash
matching is too fragile (normalization differences, formatting suggestions with colliding
hashes), so absence from a non-empty live set proves nothing. Normally these rows are
resolved when the Chrome extension reports `accepted`/`rejected` status from the DOM.

**Exception — an empty live set closes everything.** When an authoritative read on a full
sync returns *zero* suggestions, there is no live suggestion a row could have failed to
match, so a hash mismatch can't explain the absence either. Every unresolved suggestion row
is then closed regardless of which IDs it carries.

Two limits on that "zero":

- **Only full syncs.** Hint-driven syncs from the extension run seconds after the user acted
  in the doc, where a lagging Docs read can report an empty document that isn't (the same
  read-after-write lag `syncSingleComment` retries around). They're partial by design — they
  don't stamp `commentsLastSyncedAt` either — so they leave ID-less rows to the next full
  sync.
- **Only where we look.** The `fields` mask covers tab bodies, tables (two levels of
  nesting) and tables of contents, and within those only text runs and their style changes.
  A suggestion that lives *only* in a header, footer or footnote, or that is purely an
  inline-object or paragraph-level change, is invisible to `documents.get` as we call it,
  and would make the live set look empty. Those suggestions never produce a
  `googleSuggestionId` row, but the extension and Gmail *do* see them, so a doc whose only
  open suggestions are of that kind will have its disco-only rows closed on each refresh
  and re-opened by the next extension scrape. Widening the mask to headers/footers/footnotes
  would close most of that gap. Without this, a
suggestion accepted or rejected while neither Docreview nor the extension was watching
leaves a disco-only row stuck open forever — refresh alone could never clear it, and the
only cure was opening the doc with the extension running.

Disco-only rows get exactly the same treatment as ID-tracked ones: `resolved: true`, with
`INBOX → ARCHIVED` and any other status (e.g. `MUTED`) left as-is. Nothing else is
considered — not the doc role, not who authored the suggestion, not whether it was
accepted, rejected, or deleted. We don't distinguish those for `googleSuggestionId` rows
either; absence is the only signal the Docs API gives, and it means closed.

Recovery from a wrong close is partial, not guaranteed: a later extension scrape that still
sees the suggestion open can unarchive it (`suggestionShouldUnarchive()`, plus the ARCHIVED
re-evaluation in `extension-suggestion-merge.ts`), but only for a row it can re-match by
disco ID — and a user without the extension has no recovery path at all. That is the real
cost of the rule, weighed against rows that would otherwise stay open forever.

### Event ordering

The merge is designed to reach a clean final state regardless of the order that Drive
syncs and Gmail notifications arrive.

**Drive first → resolved → Gmail arrives:** Drive creates the row. Next refresh resolves
and archives it (gone from doc). Gmail merge finds the resolved row by hash (hash lookup
doesn't filter by resolved), merges in the comment ID without promoting `ARCHIVED` back to
`INBOX`. Final state: one resolved, archived row with both IDs.

**Gmail first → Drive matches:** Gmail inserts a row. Drive sync finds it by hash fallback,
fills in `googleSuggestionId`. Resolution check sees the ID in the live set — not resolved.
When the suggestion is later accepted, the next refresh resolves it normally. Clean.

**Gmail first → suggestion already resolved before Drive syncs:** Gmail inserts a row
with `resolved: false`. Drive sync doesn't find the suggestion in the doc, so the hash
lookup is never attempted. The row has no `googleSuggestionId`, so the Docs API sync
leaves it alone while other suggestions are still live; it is resolved when the extension
reports accepted/rejected status, or by the next sync that finds the doc has no live
suggestions at all.

### Hash mismatch scenarios

If text normalization differences prevent a hash match, duplicate rows can occur:

**Drive first, Gmail can't match:** Drive row A has `googleSuggestionId`. Gmail inserts
row B with `googleCommentId` and a different hash. Row B has no `googleSuggestionId`, so
the Docs API sync never resolves it. It will be resolved when the extension reports
accepted/rejected status, or remain as a stale duplicate if the extension never sees it.
Row A is resolved normally when the suggestion leaves the document.

**Gmail first, Drive can't match:** Gmail inserts row B. Drive creates row A with
`googleSuggestionId`. Row B remains unresolved by the Docs API sync (no
`googleSuggestionId`). Same outcome as above.

**Consequence of hash mismatch:** The Drive row never gets a `googleCommentId`, so it
won't have a `?disco=` deep link. This is inherent — we can't merge what we can't
correlate. The user may see a duplicate suggestion. Without the extension, the
Gmail/extension-only row isn't auto-resolved while other suggestions are live — this is
acceptable because incorrectly resolving live suggestions (the behavior before that rule)
was worse than leaving stale duplicates. Once the doc has no live suggestions left, the
empty-live-set rule clears it.

---

## Extension Source (DOM Scraping)

When the Chrome extension is installed and a Google Docs tab is open for the document,
the comments page can fetch suggestion data directly from the DOM via `getSuggestions()`.

**Rows linked to both IDs belong to the Docs API.** `mergeExtensionSuggestions` leaves any row
that already has both a disco ID and a `suggest.xxx` ID alone: the thread sync reads the
same thread with exact timestamps, tombstones and post IDs, and writing the scraped copy
over it would flap timestamps (the DOM only has minute-precision relative times) and could
disagree on counts. The extension still creates rows for suggestions the Docs API hasn't
linked yet and enriches disco-only rows, and its thread data is still shown for those. On the
page, Docs API threads (keyed by `suggest.xxx`) take precedence over extension threads (keyed
by disco ID); the extension's `tabName` / `originalContentDeleted` are laid over the Docs
thread when it lacks them.

Before suggestion threads existed, the table below was the reason to use the extension:

| Data | Docs API (threads) | Docs API (body only) | Gmail | Extension |
|------|----------|----------|-------|-----------|
| Suggestion type + text | Yes (+ summary) | Yes | Yes | Yes |
| Author name | Yes | No | No | Yes |
| isMine flag | Yes (`author.me`) | No | No | Yes |
| Status (open/accepted/rejected) | Yes | Pending only | No | Yes |
| Reply threads with content | Yes (with HTML, post IDs, deleted flags) | No | Count only | Yes (with HTML) |
| Timestamps | Exact | Approximate | Minute precision | Relative from DOM |
| Tab name | Yes (multi-tab docs) | No | No | Yes |
| Disco ID (for navigation) | Yes | No | Yes | Yes |
| Orphaned ("original content deleted") | No | No | No | Yes |

**Display flow:** On the comments page, after pinging the extension, `fetchExtensionCommentsAndSuggestions()`
calls `getCommentsAndSuggestionsFromDoc(docId)` via the bridge. This makes a single call to
the extension which executes both `getSuggestions()` and `getComments()` in the doc tab's
MAIN world. For suggestions, the full data is returned; for comments, only `id` and
`originalContentDeleted` are returned (since the Drive API provides everything else).
If the doc isn't open yet (no data returned), the extension will send a `docReady` event
when the doc's stream view appears later, triggering an automatic one-time fetch without
requiring a manual Refresh. The suggestion results are then:
1. Converted to `CommentThread` and `SuggestionContent` entries for thread panel display
   (reply text, HTML content, author info, tab name — data not available from the DB)
2. POSTed to `POST /api/docs/[docId]/extension-suggestions` for DB merge via content-hash
   matching (same algorithm as Gmail merge). The returned DB records replace the suggestion
   entries in the comments list.

The comment `originalContentDeleted` flags are merged into the existing thread map entries
so the "Original content deleted" warning appears for orphaned comments (see
docs/comment-tracking.md).

**Partial scrapes:** Disco ID extraction can fail on list items whose Closure click handlers
aren't wired up yet. Those items are **dropped, never given a placeholder ID** — see
"Missing disco IDs are transient, never placeholders" in docs/comment-tracking.md for why a
synthetic ID corrupts the row permanently. The extension retries the scrape in-page (3
attempts, 200ms apart, bounded by a deadline so the retries can't push the round-trip past
the bridge timeout) and reports any remaining drops as `missingIdCount`. When
`missingIdCount > 0`, `fetchExtensionCommentsAndSuggestions()` merges the suggestions it did
get but leaves `extensionSuggestionsLoaded` clear and schedules a re-fetch (3 retries, 2s
apart) rather than freezing the page on incomplete data. As a backstop,
`mergeExtensionSuggestions()` independently filters ids with `isDiscoId()` (`src/lib/disco-id.ts`)
and reports the count as `skipped` in the response, so a stale extension build can't write a
bad ID into `googleCommentId`; a non-zero `skipped` also marks the fetch partial and triggers
the same retry.

**Timestamps:** The extension returns relative timestamps from the DOM (e.g., "6:29 PM Feb 21",
"5:06 AM Yesterday"). `parseExtensionTimestamp()` resolves these to real
`Date`s (assuming the current year, rolling back a year if that lands in the future), used
both for the created/modified columns and for the thread panel, so extension-sourced
timestamps are formatted the same way as Drive-sourced ones. Unparseable strings (including any year-less
format the parser doesn't recognize, which would otherwise land in year 2001) are shown
verbatim in the thread panel; the created/modified columns show a dash for them.

**Per-suggestion refresh:** The expanded suggestion panel has a Refresh button. For a
suggestion with a `suggest.xxx` ID it re-syncs through the Docs API (`POST /threads`, which
runs `syncSingleSuggestion`), with no extension needed. For a row only Gmail or the extension
has seen, it re-scrapes the suggestion by disco ID from the doc tab via
`getSuggestionFromDoc()`, and is disabled (greyed out with tooltip) when the row has no disco
ID or the extension isn't available. On success, the thread and suggestion content update locally
for immediate display, and the suggestion is pushed to the server for DB merge via
`mergeExtensionSuggestions()` (same endpoint as the page-level extension sync).

**Per-comment refresh:** When a comment thread is refreshed (via the Refresh button on
an expanded comment), the Drive API thread data is fetched first. After that completes,
`getCommentFromDoc()` checks the extension for the comment's `originalContentDeleted`
status and `tabName`, and merges them into the thread data. These extension-sourced
fields (`originalContentDeleted`, `tabName`) are preserved across Drive API refreshes
(which don't carry them) to avoid flickering.

**Orphaned suggestions:** When the text a suggestion was anchored to is deleted from the
document, Google Docs marks it as orphaned — the Comments panel shows "Original content
deleted" above these items. The extension detects this via the aria-label (which includes
"The original content is deleted." for orphaned items) and sets `originalContentDeleted: true`
on the suggestion. This propagates through `extensionToThread()` to `CommentThread` and is
displayed as a warning on the comments page: "Original content deleted. This suggestion is
not visible in the document." This takes priority over the weaker heuristic that compares
`quotedFileContent` against the current document text. When the extension merge inserts a
new suggestion row with `originalContentDeleted`, it is treated like a resolved suggestion
for initial status — archived by default (unless @-mentioned).

Note: the `docos-docoview-tesla-conflict` CSS class and the orphaned header div appear on
ALL stream-view items when the Comments panel is open, so they are unreliable for detection.
The aria-label is the only reliable signal.

**Limitations:** Only works when a doc tab is open. Only sees suggestions visible in the DOM
(anchored sidebar for open suggestions; resolved ones require that the comments pane was
opened at least once during the session — they remain loaded after the pane is closed).
Extension suggestions are not persisted — they exist only for the current page session.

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
closure inferred from absence, and no reply/accept/reject from Docreview. The extension and
Gmail fill in what they can, as before.

### Read tracking can't see deleted replies (unlinked rows only)

This applies only to suggestion rows the Docs API thread sync hasn't linked. Docs API threads
report deleted posts, so linked suggestions get the same tombstone protection as comments.

For the rest, no source reports deleted replies. The Docs API returns no reply data at all;
Gmail notifications and the extension's DOM scrape list only what Google currently renders,
and Google hides deletions. Comments are protected against this by Drive's tombstones, which
hold a deleted reply's slot so the read boundary is anchored to positions that never move
(see [comment-tracking.md](./comment-tracking.md#read-tracking)) — suggestions have no
equivalent, so their boundary is a plain count against a live count. Two things follow:

- **A deletion below the boundary slides it.** Deleting a reply the user had already read
  shifts every later message down one, so the boundary covers one message too many and the
  first unread reply is silently credited as read.
- **A deletion can cancel out a new reply.** `replyCount` is stored as
  `max(source's live count, stored)`. A deletion and a new reply between two syncs leave the
  live count unchanged, so the max writes nothing and the new reply never becomes unread.

A third effect is cosmetic: because `replyCount` only ratchets up, a deleted reply leaves the
total inflated on a suggestion Gmail is the only source for, showing a phantom unread message
until an extension sync overwrites the count or the user marks the thread read.

All three are known and accepted — most suggestions never get a reply thread, a reply being
*deleted* on one is rarer still, and the error is one message wide and clears on the next
activity in the thread. A timestamp-based read watermark was considered and rejected; the
reasoning, and the identity-based mechanism to use if this ever needs to be exact, are in
[comment-tracking.md](./comment-tracking.md#suggestions-have-no-tombstones-and-what-that-costs).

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

1. **Docs API**: `fetchDocData` requests `suggestedTextStyleChanges` on text runs. For
   suggestion IDs that appear only in style changes (not in `suggestedInsertionIds` or
   `suggestedDeletionIds`), a human-readable `description` is generated from the style
   change flags (e.g., "Bold", "Add link: https://...", "Font: Arial"). Note that
   `SUGGESTIONS_INLINE` mode represents formatting changes as delete + insert of identical
   text with different styling — these are detected by comparing inserted vs deleted text.
2. **Chrome extension**: `getSuggestions()` captures the full description text from the DOM
   for suggestions whose type is not Replace/Add/Delete (e.g., "Format: Bold, Italic").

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
