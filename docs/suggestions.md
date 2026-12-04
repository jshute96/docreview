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
the Docs editor but have no suggestion mode. The Docs API reads them, with no suggestion
threads, and docreview uses that read for their comments, text and comment anchors (see
"Markdown files" in `comment-tracking.md`). The suggestion sync phase is skipped for them.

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
  [Read tracking can't see deleted replies](#read-tracking-cant-see-deleted-replies).

- Suggestions in headers, footers and footnotes are in the list too (checked manually).
- **A suggestion has no anchor.** Unlike a comment thread, a suggestion thread has no
  `anchorId`. The suggestion lives in the tab's content itself, as elements tagged with its
  ID (`suggestedInsertionIds`, `suggestedDeletionIds`, `suggestedTextStyleChanges` and
  similar). See [Location and deleted content](#location-and-deleted-content).
- **What happens to a suggestion whose text is deleted** (checked on the scratch fixture doc,
  December 2026):
  - Deleted directly by an editor: Google closes the suggestion as **rejected** and adds a
    closing post, and its ID leaves the content.
  - Covered by another user's suggested deletion: both stay open, and the ID stays.
  - Covered by a suggested deletion that is then accepted: the suggestion stays **open**, but
    its ID is gone from every tab. The Docs editor shows it as "Original content deleted".

**Not yet verified:** how a commenter (vs editor) or viewer is treated. A 403 on the threaded request means the user
can't see comments (and so can't see suggestions either) — see
[Read failures and view-only access](#read-failures-and-view-only-access).

## Sync Approach

`syncComments` syncs suggestions with `syncSuggestionThreads` from the thread list
`fetchDocData` returns.

### Thread sync (normal path)

For each thread:

1. **Match** the row by `googleCommentId` (disco ID). Every row has one: the thread sync
   sets both IDs, and a Gmail notification sets the disco ID.
2. **Create** a missing row with both IDs, the thread's timestamps, authorship, mentions and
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
3. **Update** an existing row. Activity is new reply slots or a change in resolved
   state (not timestamps — Gmail writes minute-precision times, so comparing them would
   flap). Status uses `computeSuggestionStatusUpdate` and doc unarchive
   `suggestionShouldUnarchive` (`src/lib/suggestion-status.ts`); the read boundary uses `nextReadSlotCount`, exactly as for comments.
   - **Quiet first link for stale Gmail rows.** A row with a disco ID but no suggestion ID
     came from a Gmail notification; its counts are what that notification saw, possibly
     long ago. If the thread's last activity is before the history cutoff (step 2), the
     differences are old news: the first link fills in the metadata and keeps the row's
     status and read boundary (an Inbox row that has closed moves to Archived), without
     unarchiving the doc. With activity since then, it is diffed like any other row.
4. **Delete** rows whose suggestion is missing from the list. With every open and closed
   suggestion in the list, absence means the suggestion no longer exists: its author withdrew
   it, or erased or undid the text typed in Suggesting mode. Google keeps nothing of it, so
   the row is deleted, as for a comment Drive no longer returns. (Erasing the text that a
   suggestion is *on*, in Editing mode, is different: Google rejects the suggestion, and it
   stays in the list.) Rows with a `suggest.xxx` ID are deleted on any sync. Rows with only a
   disco ID are deleted only on a full sync, because hint-driven syncs run right after the
   user acted in the doc, where a lagging read could omit a suggestion created moments ago.
   A refresh of one suggestion whose row this deletes answers with no row, and the comments
   page drops it.

The suggestion type comes from the summary label (Add → INSERT, Delete → DELETE, Replace →
EDIT, anything else → OTHER).

### Single-suggestion sync

There is no per-suggestion read, so `syncSingleSuggestion(doc, key)` reads the whole doc once
and runs the thread sync over all of it, then returns the requested row, its display thread
and content.

**Caveat: it syncs every suggestion in the doc, not just the one asked for.** Any other
suggestion's row can be created, updated or deleted, and the doc can be unarchived because of
it. It is still a partial sync: rows with only a disco ID aren't deleted, and the doc's sync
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
`"denied"`, `transientError` for `"error"` — so nothing is deleted from a list we were never
allowed to see. `DocDataResult` carries the thread list exactly when `suggestionsUnavailable`
is unset, so a successful read always has one. This mirrors `permissionDenied` /
`commentsAreHidden()` on the comments side.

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
needed. Post content is capped at 2048 UTF-8 bytes; the routes check before calling. The
Docs API returns **400** (not 403) when you edit or delete a post that isn't yours, or act on
a suggestion that's already closed; the routes map those to 403 and 409 respectively. `deleteSuggestion` (withdraw your own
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
  `headPost.postId`. Used for `?disco=` deep links and to join with Gmail notifications.

The thread sync sets both on every suggestion it sees. A row can have just the disco ID: one a
Gmail notification created for a suggestion the sync can't see, until a sync links it.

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
  the suggestion, it links the row by disco ID.
- A notification without a valid disco ID is skipped, as for comments. (Not observed in
  practice; the check guards the join key.)

---

## Chrome Extension

The comments page doesn't read any suggestion data from the extension. Threads, content,
status, read state, tab names and the deleted state all come from the Docs API (see
[Location and deleted content](#location-and-deleted-content)), so a doc's page looks the
same with or without the extension. The extension never writes suggestion rows.

- **Sync hints.** When the user acts in the doc, the extension posts a hint to
  `POST /api/docs/sync-comments/[googleDocId]`; for a suggestion that runs the thread sync
  (`commentType: "suggestion"`). That includes typing in Suggesting mode, which creates,
  changes or withdraws a suggestion with each keystroke (see "Suggestion edits" in
  `docs/chrome-extension.md`).
- **Navigation and selection** (`?disco=`, in-page scrolling, highlighting the selected
  row) work the same for both kinds.

The extension's page helper can still list suggestions with their deleted state
(`getCommentsAndSuggestions`), from the item's aria-label ("The original content is
deleted."). The comments page uses that call only for Sheets and Slides.

---

## Location and deleted content

`fetchDocData` reads where each suggestion is from the same `documents.get` call that reads
the threads. `collectSuggestionIds()` (`docs-suggestion-threads.ts`) walks each tab's
`documentTab` and records every suggestion ID it finds in a field named `suggested…`: lists
of IDs, single IDs and maps keyed by ID. The field mask asks for those fields everywhere a
suggestion can be:

- In the body, on text runs and on every other paragraph element (images, chips, links,
  breaks), on paragraphs (style, bullet and positioned-object changes), and on tables, rows,
  cells, tables of contents and section breaks. Tables nested deeper than the two levels the
  document text reads are read whole, so a suggestion in one is still found.
- In the rest of each tab, read whole: headers, footers, footnotes, inline and positioned
  objects, lists, dropdown definitions, and document and named-style changes.

`parseSuggestionThread` then sets two fields on each display thread:

- **`originalContentDeleted`** is `true` for an open suggestion whose ID is in no tab. That is
  the state the Docs editor shows as "Original content deleted" (see [Suggestion Threads (Docs API)](#suggestion-threads-docs-api)). An
  open suggestion that is found gets `false`. A closed suggestion also gets `false`: it is out
  of the document by design, and the UI shows no deleted warning for it anyway.
- **`tabName`** is the title of the first tab holding the ID, set only in docs with more
  than one tab, like a comment's.

The fields travel with the thread in `/content`, `/refresh` and the per-suggestion routes, and
drive the same "Deleted" badge, filter and warning as for comments.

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
