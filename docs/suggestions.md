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

Suggestions are only synced for native Google Docs. Markdown files (`text/markdown`) open in
the Docs editor but have no suggestion mode, and the Docs API rejects them like Office files
("The document must not be an Office file"). So Markdown docs get Drive comments only: no
`documents.get` call, no suggestion sync, and no document text (the comment panel's
"quoted text no longer exists" check is skipped).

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
  and the suggestion's tab name when the doc has several tabs (child tabs count);
- **display content** parsed from `summaryText` — see
  [Suggestion text content](#suggestion-text-content).

**Observed behavior** (checked against real docs with a one-off probe script, since removed):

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

- Suggestions in headers, footers and footnotes are in the list too (checked manually). In a
  multi-tab doc they get no tab name: the tab of a suggestion comes from walking each tab's
  body, which doesn't include its headers, footers and footnotes.

**Not yet verified:** how a commenter (vs editor) or viewer is treated. A 403 on the threaded request means the user
can't see comments (and so can't see suggestions either) — see
[Read failures and view-only access](#read-failures-and-view-only-access).

## Sync Approach

`syncComments` syncs suggestions with `syncSuggestionThreads` from the thread list
`fetchDocData` returns. (Older versions read only the suggestions inline in the body; rows
they created carry just a `suggest.xxx` ID and are linked by the first thread sync — step 4
below.)

### Thread sync (normal path)

For each thread:

1. **Match** the row by `googleSuggestionId`, then by `googleCommentId` (disco ID).
2. **Merge** if both lookups found *different* rows (an old row with only the suggestion ID and
   a Gmail-created row with the disco ID): the suggestion-ID row is deleted and its ID moved
   onto the disco-ID row, which came from a live source and carries the user's read state.
   A star on either survives, and so does the stronger status the user chose on either
   (Muted over Archived over Inbox). A row claimed by an earlier thread in the same pass is skipped,
   so a row whose IDs were once paired wrongly can't be merged away or flip back and forth.
3. **Create** a missing row with both IDs, the thread's timestamps, authorship, mentions and
   counts. Status and read state follow the comment rules (`computeInitialInboxStatus`,
   `initialReadSlotCount`), and an Inbox row the user hasn't read unarchives the doc. One
   exception: a suggestion that **closed before the doc's last full sync** is history the old
   sync simply couldn't see; it is filed as read and Archived without unarchiving anything.
   When the doc has no sync time (never synced, or cleared after a transient failure), the
   cutoff is the later of when it was added to Docreview and its last recorded comment
   activity (`suggestionHistoryCutoff`) — so on a newly added doc, suggestions closed before
   it was added are history too. That fallback is only a lower bound for the real last sync:
   after a transient failure, a suggestion that closed between the last recorded activity and
   the failed sync is treated as new (a separate "last successful sync" time would fix this,
   at the cost of a column).
4. **Update** an existing row. Activity is new *live* reply slots or a change in resolved
   state (not timestamps — Gmail writes minute-precision times, so comparing them would
   flap). Status uses `computeSuggestionStatusUpdate` and doc unarchive
   `suggestionShouldUnarchive` (`src/lib/suggestion-status.ts`); the read boundary uses `nextReadSlotCount`, exactly as for comments.
   - **Quiet baseline on first link.** A row without a disco ID has never been linked to a
     thread — it came from an older version's body-only sync, which knew nothing of replies, so its counts
     are zeros rather than an earlier view of the thread. Diffing against them would report
     the whole history as new. The first link instead fills in the metadata, marks the
     thread read, and changes status only as that sync would have (an Inbox row
     that has closed moves to Archived). This is what keeps the rollout from flooding
     Inboxes with old replies and old accepts.
   - **Quiet first link for stale Gmail rows.** A row with a disco ID but no suggestion ID
     came from a Gmail notification (or, before the thread sync, an extension scrape that
     older versions couldn't pair with a body suggestion); its counts are what that source
     saw, possibly long ago. If the thread's last activity is before the history cutoff
     (step 3), the differences are old news: the first
     link fills in the metadata and keeps the row's status and read boundary (an Inbox row
     that has closed moves to Archived), without unarchiving the doc. With activity since
     then, it is diffed like any other row. Unlike the baseline above, this isn't
     transitional: Gmail keeps inserting rows on docs whose suggestions the sync can't read.
   - **The accept/reject post on an already-resolved row is catch-up.** Older versions paired
     Gmail/extension rows with body suggestions by content hash, so many rows have *both*
     IDs, and resolved them when the suggestion left the body — without seeing the
     accept/reject post. When a row was already resolved, is still resolved, and its only new
     posts are accept/reject posts, the update keeps its status, doesn't unarchive, and keeps
     a fully read thread fully read. A discussion reply among the new posts is activity as
     usual.
5. **Resolve** rows whose suggestion is missing from the list. With every open and closed
   suggestion in the list, absence means the suggestion no longer exists (its author withdrew
   it). The row is kept and marked resolved, and an Inbox row moves to Archived
   (`resolveSuggestionRows`). Rows with a `suggest.xxx` ID are resolved on any sync. Rows with
   only a disco ID are resolved only on a full sync, because hint-driven syncs run right after
   the user acted in the doc, where a lagging read could omit a suggestion created moments ago.

The suggestion type comes from the summary label (Add → INSERT, Delete → DELETE, Replace →
EDIT, anything else → OTHER).

There is no content-hash matching: every row is found by an ID. (Older versions paired rows
from different sources by a hash of the suggestion text; `suggestionContentHash` is no longer
written or read and is marked for removal in the schema.)

### Single-suggestion sync

There is no per-suggestion read, so `syncSingleSuggestion(doc, key)` reads the whole doc once
and runs the thread sync over all of it, then returns the requested row, its display thread
and content.

**Caveat: it syncs every suggestion in the doc, not just the one asked for.** Any other
suggestion's row can be created, updated or resolved, and the doc can be unarchived because of
it. It is still a partial sync: rows with only a disco ID aren't resolved, and the doc's sync
time isn't stamped. It doesn't touch comments, since it never reads Drive's comment API.

`syncSingleSuggestion` backs the
per-suggestion Refresh (thread POST) and the re-read after every suggestion write. The thread
GET for a suggestion only reads (`fetchDocData`) and writes nothing; so expanding a row that
has no suggestion ID yet (one a Gmail notification inserted) POSTs instead, which links it and
gives it Reply/Accept/Reject. No freshness retry is needed: re-reads straight after writes have
always included them.

### Read failures and view-only access

The sync treats absence from the thread list as proof a suggestion is gone, so it only runs
on an **authoritative** read. `fetchDocData` handles its own errors (except `invalid_grant`,
an expired OAuth token, which it rethrows so the route can answer 401 — see `docs/auth.md`)
and says why it has no thread list with `suggestionsUnavailable`:

- **`"denied"`** — the threaded read got a 403 (the user can't view comments; in Google Docs
  that also means they can't see suggestions), or the doc is gone (404). On a 403 it retries
  once with no suggestion or comment fields, so the document text can still be shown.
- **`"error"`** — any other failure (transient).

`syncComments` returns before the suggestion phase either way — `suggestionsDenied` for
`"denied"`, `transientError` for `"error"` — so nothing is resolved from a list we were never
allowed to see. It also treats a read that somehow lacks a thread list as `transientError`.
This mirrors `permissionDenied` / `commentsAreHidden()` on the comments side.

`suggestionsDenied` is deliberately **not** `permissionDenied`: the doc's comments synced
fine, so it isn't a failed doc, and counting it as one would let a set of view-only docs
zero out the success count and block the Drive changes-token update (see
[`refresh.md` § Systemic Failure Protection](./refresh.md#systemic-failure-protection-allfailed)).

A user without comment access can still get Gmail notifications (an @-mention, or access
removed after the fact); those suggestions arrive as Gmail-only rows — see below.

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

When Drive's `canEdit` capability is false, Accept is disabled, and so is Reject unless the
user wrote the suggestion. The capability comes from the `files.get` that the full `/threads`
load and `/refresh` already make, so it is only as fresh as the last of those. Until it is
known, both stay enabled, and the 403 messages above remain the backstop.

---

## Drive's Comment API Doesn't Return Suggestions

Drive's `comments.list` and `comments.get` return comment threads only. Checked against real
docs: `comments.list` listed only the comments, and `comments.get` with a suggestion's disco ID
answered 404 for open, accepted and rejected suggestions alike. All suggestion data comes from
the Docs API.

(The project's first version, in February 2026, tried to detect suggestions among Drive
comments by their `anchor` field and concluded Drive surfaced "some" of them. That detection
treated any plain `kix.xxx` anchor as a suggestion, but ordinary comments use those anchors
too, so the count was likely ordinary comments; the detection was removed the same day and
Drive comments have been stored as comments since, with no suggestion ever seen among them.)

---

## ID Split: googleSuggestionId vs googleCommentId

Suggestions are stored with two separate ID fields:

- **`googleSuggestionId`** — the Docs API ID (`suggest.xxx`). Used for every Docs API read
  and write and as the key for suggestion content and thread maps.
- **`googleCommentId`** — the disco ID (`AAAB0xxx` or `doco.xxx`): the thread's
  `headPost.postId`. Used for `?disco=` deep links, to join with Gmail notifications, and to
  key the extension's per-thread flags.

The thread sync sets both on every suggestion it sees. A row can have just one: a disco-only
row a Gmail notification created for a suggestion the sync can't see, or a
suggestion-ID-only row left by an older version, until the doc's next sync links it.

Comments use only `googleCommentId` (Drive comment ID). Both fields have unique indexes
with `docId`. PostgreSQL treats NULLs as distinct in unique constraints, so NULL values
in either field don't conflict.

## Gmail Notifications

Suggestion rows have two writers: the Docs API thread sync, which owns them, and the Gmail
notification merge (`mergeSuggestionsFromGmail`), which mirrors the comment merge
(`mergeCommentsFromGmail`; both use the helpers in `comment-merge.ts`):

- A notification's `discussionId` is the suggestion's disco ID — the same ID the thread sync
  stores as `googleCommentId` — so the two join on it directly.
- The refresh only runs the merge when that doc's sync couldn't read its suggestion
  threads (no comment access, a transient failure, or a doc type without them). After a
  successful read every suggestion is already in the DB, and a notification for one that
  isn't is for a suggestion since withdrawn — inserting it would add a phantom Inbox row and
  unarchive the doc.
- If a row with that disco ID exists, the merge does nothing: the thread sync maintains it.
- Otherwise it inserts a row keyed by the disco ID: `INBOX`, the type from the notification's
  Add/Delete/Replace label, its times, and its reply count. That happens for a suggestion
  the sync can't see — no comment access (a notification can still arrive for an @-mention,
  or after access was removed) — or one the sync couldn't reach this time. If the sync later sees
  the suggestion, it links the row by disco ID (and merges it with an old `suggest.xxx`-only
  row for the same suggestion, if one exists).
- A notification without a valid disco ID is skipped, as for comments. (Not observed in
  practice; the check guards the join key.)

There is no content-hash matching. Older versions paired Gmail rows with Docs API rows by a
hash of the normalized suggestion text, because the Docs API rows had no disco ID; with
disco IDs on both sides, nothing needs it.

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
  For comments, the Docs API's comment anchors supply the same two flags without the
  extension (see "Comment anchors" in `comment-tracking.md`). The extension remains the only
  source for suggestions.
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

Every suggestion the thread sync or a Gmail notification has seen has `googleCommentId` (the
thread's `headPost.postId`), and the Open button uses `?disco=` to jump directly to it. Only
an old row not yet linked, with just `googleSuggestionId`, opens the doc without `?disco=`.

Clicking a row always opens the doc using `window.open` with a named window
(`"docreview-comment-window"`) so repeated clicks reuse the same tab.

---

## Limitations

### What still can't be done

- **The suggestion itself can't be edited** — `updateCommentPost` refuses a suggestion
  thread's head post. Only replies are editable.
- **Withdrawing a suggestion** (`deleteSuggestion`, author only) isn't offered.
- **Closed suggestions can't be reopened** — there's no API for it (nor in the Docs UI).
- **No incremental read.** Every sync reads the whole document (body text, plus all threads). There is no per-suggestion or changed-since read.

### Docs without comment access

Without comment access the Docs API shows no suggestions, so Docreview only knows what Gmail
notifications tell it: the suggestion's type, times and reply count — no thread, no
authorship, no accept/reject state, and no reply/accept/reject from Docreview.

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
  first unread reply is silently credited as read. This applies only to deletions made in
  the doc. When the user deletes their reply from Docreview, the `threads/edit` route reads
  the reply's position first (`findSuggestionReplyIndex`). After the delete, it moves the
  stored counts down to match (`countsAfterReplyRemoved`) before the re-sync.
- **A deletion can cancel out a new reply.** If a reply is deleted and another posted
  between two syncs, the count is unchanged and the new reply isn't flagged as unread.

A Gmail-only row keeps the reply count from the notification that created it, so a reply
deleted later can leave a phantom unread message until the thread sync links the row (it
writes the live count).

Both are accepted: most suggestions never get a reply thread, a reply being *deleted* on one
is rarer still, and the error is one message wide and clears on the next activity in the
thread. An exact fix is possible now, since thread posts carry IDs and exact `createTime`s:
store the read boundary as the last-read post's ID (or creation time) instead of a count —
see [comment-tracking.md](./comment-tracking.md#suggestions-have-no-tombstones-and-what-that-costs)
for the trade-offs of a timestamp watermark, which were about imprecise scraped times that
the Docs API no longer has.

### Suggestion text content

What a suggestion says comes from its thread's `summaryText` — Google's own description, the
same one the Docs comment pane shows, and the same treatment Gmail notifications get
(`parseSuggestionSummary` in `docs-suggestion-threads.ts`):

| Summary | Type | Content |
|---------|------|---------|
| `Add: “x”` | INSERT | inserted `x` |
| `Delete: “x”` | DELETE | deleted `x` |
| `Replace: “a” with “b”` | EDIT | deleted `a`, inserted `b` |
| anything else, e.g. `Format: bold, font` | OTHER | `description` = the summary |

The text is as Google shows it: whitespace collapsed, non-text elements such as person chips
rendered as their names, and long text truncated to about 100 characters with `…`. So the
panel and search see at most that much of a long suggestion, and a formatting suggestion
doesn't say which text it applies to.

Older versions assembled the text from the suggestion's inline runs in the document body
instead. That got overlapping and multi-fragment suggestions wrong (an insertion later deleted
within the same suggestion read as an edit, where Google reports a delete), dropped
non-text elements, and needed its own detection of formatting changes (which the inline view
renders as a delete plus an insert of identical text). The body is still read, for the
document text used in comment anchor matching and for each suggestion's tab name, but not
for suggestion content.
