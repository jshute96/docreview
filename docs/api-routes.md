# API Routes

All API routes live under `src/app/api/`. Every route uses `runWithRequestId()` for
request-level logging and `getValidSession()` for authentication. Routes that call
Google APIs check `invalidGrantResponse()` to return 401 on expired tokens.

## Documents

### `/api/docs` — Doc list and load

| Method | Purpose | Google API? |
|--------|---------|-------------|
| GET | List all tracked docs with comments | No (Prisma) |
| POST | Selective load — adds scanned docs with labels/notes | Drive (SSE streaming) |

POST Body: `{ source, selectedGoogleDocIds, labelIds, notes, docNotes?, status?, isStarred?, inaccessibleDocs? }`

- `docNotes`: Optional `Record<googleDocId, string>` for document-specific notes (e.g. share messages from Gmail). Appended to any generic `notes` provided.

### `/api/docs/[docId]` — Single doc CRUD

| Method | Purpose | Google API? |
|--------|---------|-------------|
| GET | Fetch doc with all comments | No (Prisma) |
| PATCH | Update role, status, labels, notes, starred | No (Prisma) |
| DELETE | Remove doc and its comments | No (Prisma) |

### `/api/docs/scan` — Drive/Gmail scan

POST. Scans Drive or Gmail for recent docs the user touched. Returns results as
SSE with `isNew` flag per doc. Used by the Load dialog's scan phase.

Body: `{ daysBack?, ownership?, includeSharedDrives?, source? }`

Google API: Drive or Gmail.

### `/api/docs/validate` — URL validation

GET `?url=...`. Resolves shortened links, fetches Drive metadata, checks whether
the doc is already tracked. Used by the Add dialog to preview a URL before adding.

A Drive 403/404 (and offline mode) returns `permissionDenied: true` with
placeholder metadata so the doc can still be added; any other Drive failure is a
502 (`error: "lookup_failed"`) rather than a doc added under a fake title. `addDoc`
applies the same rule, so the placeholder record is never written for a transient
failure.

Google API: Drive.

### `/api/docs/add` — Add single doc

POST. Adds a new doc (or updates existing) from a URL. Used by the standalone
Add page and Add dialog.

Google API: Drive.

### `/api/docs/metadata` — Bulk metadata refresh

POST `{ googleDocIds: string[] }`. Fetches current titles and owners from Drive
for up to 100 docs (10 concurrent). Used by the Bulk Edit dialog to show fresh
titles.

Google API: Drive.

### `/api/docs/bulk-update` — Bulk edit

PATCH. Updates multiple docs at once — role, status, starred, labels, notes.
Uses tri-state apply rules (`"as-is"`, `"set"`, `"clear"`).

No Google API (Prisma only).

### `/api/docs/refresh` — Refresh (streaming)

POST. Three modes controlled by the request body:

- **Discovery mode** (default): `{ sources: ["drive", "gmail"] }`. Uses Drive
  changes API and Gmail scan to discover what changed, then syncs.
- **Full mode**: `{ mode: "full" }`. Fetches metadata for every tracked doc
  directly by ID, bypassing discovery. Used for exhaustive re-sync.
- **Selected mode**: `{ docIds: ["d1", ...] }`. Same as full mode but only
  refreshes the specified docs (by DB ID).

Google API: Drive, Docs, Gmail.

### `/api/docs/[docId]/re-add` — Re-add deleted doc

POST. Re-adds a previously deleted doc with fresh Drive metadata.

Google API: Drive.

### `/api/docs/[docId]/refresh` — Single-doc refresh

POST. Full refresh of one doc — fetches metadata, comments, suggestions, and
document text in parallel. Returns everything the client needs to update both
the comment list and expanded thread panels without additional fetches.
`threads` includes the Docs API suggestion threads (keyed by `suggest.xxx`)
alongside the Drive comment threads (keyed by disco ID). For Docs it also returns
`commentAnchors`, as `/content` does.

Google API: Drive, Docs.

### `/api/docs/[docId]/content` — Document text and suggestion content

GET. One `documents.get` (see `fetchDocData`) returning
`{ suggestions, suggestionThreads?, documentText?, commentAnchors? }`:
- `suggestions` is display content (old/new text, description) keyed by `suggest.xxx`.
- `suggestionThreads` is the Docs API suggestion threads as `Record<suggest.xxx,
  CommentThread>`, absent when the Docs API wouldn't return threads for this user.
- `commentAnchors` is each anchored comment's `{ originalContentDeleted, tabName? }`,
  keyed by comment ID (see "Comment anchors" in `docs/comment-tracking.md`). It is
  absent when comments can't be read.

Slides return text only (via Drive export).

Google API: Docs (Drive for Slides).

### `/api/docs/[docId]/viewed-time` — Update viewed time

PUT `{ viewedByMeTime: string }`. Stamps the doc's `viewedByMeTime` in Drive
so Google treats it as recently viewed. A time equal to the one the file
already has is not written, because Drive would then move the time to now.

Google API: Drive.

## Comments and Threads

### `/api/docs/[docId]/comments` — Bulk comment updates

PATCH only. Bulk-updates comment `status` or `isRead` for multiple comments.

Body: `{ commentIds: string[], status?: CommentStatus, isRead?: boolean }`

The `isRead` boolean is stored as a slot boundary (`readSlotCount`) — true means every
known message in the thread, false means none. See docs/comment-tracking.md#read-tracking.

No Google API (Prisma only).

### `/api/docs/[docId]/comments/[commentId]` — Single comment update

PATCH. Updates a single comment's `status`, `isRead`, `readSlotCount`, or `isStarred` in
the database (`isRead` is stored as a slot boundary — see the bulk route above).
`readSlotCount` sets the read point directly, for the expanded thread's per-message controls.

It **must be sent together with `readMessageCount`**, and either without the other is a 400.
The two are the same boundary in the two numbering spaces, and the route can't convert between
them — that needs the thread's tombstones, which only the client has. Both must be
non-negative integers; the boundary is clamped to the thread's stored slot size, and since that
clamp only fires at the total, a clamped write stores the full live total as its twin.
`readSlotCount` is rejected alongside `isRead`, since both write the same field. The client
syncs the thread before sending a boundary past the stored size, so the clamp normally caps
against a current count — see `docs/comment-tracking.md`.
Auto-unarchives the parent doc if a comment moves to INBOX.

No Google API (Prisma only).

### `/api/docs/[docId]/threads` — Thread data from Drive

| Method | Purpose | Google API? |
|--------|---------|-------------|
| GET | Fetch threads from Drive (or one suggestion thread from Docs) | Yes (Drive or Docs) |
| POST | Refresh single thread with DB sync (`?commentId=X`) | Yes (Drive or Docs) |

GET modes:
- No params: fetches all comment threads + `viewedByMeTime` (page load, cross-tab).
  Suggestion threads aren't included — they come from `/content` and `/refresh`.
  Also returns `canEdit`, Drive's capability from the same `files.get`, when Drive
  reports it. `POST /refresh` returns it too. The client uses it to disable Accept
  and Reject on suggestions (see `docs/suggestions.md`).
- `?commentId=X`: fetches one thread. When X is a suggestion row's `suggest.xxx` or
  disco ID, the thread comes from the Docs API (one `documents.get`) and the response
  also carries its `suggestionContent`; `forbidden: true` when the Docs API won't
  return suggestion threads.
- `?commentId=X&checkOnly=true`: returns just `modifiedTime` (staleness check)

All responses return threads as `Record<id, CommentThread>`.

**The `forbidden` flag.** `forbidden: true` means Drive won't show this user the
doc's comments, so the page says "Comments not visible on this document." instead
of "No comments yet. Click Refresh to sync." GET sets it in three cases:

1. `files.get` fails with 403 or 404 — no access, deleted, or access revoked
   (Drive returns 404 for the last two indistinguishably). GET responds
   `{ threads: {}, forbidden: true }` and logs a warning rather than a 502.
2. `files.get` succeeds but `comments.list` returns 403 — the file is readable,
   its comments aren't. `fetchCommentData` swallows that 403 on the threads-only
   path and returns `permissionDenied` instead of throwing.
3. `comments.list` returns no comments and `files.get` reports
   `capabilities.canComment: false`. View-only access usually hides comments
   rather than refusing them, so an empty list proves nothing by itself.

Cases 2 and 3 are decided by `commentsAreHidden()` in `google-drive.ts`. Both
this route and `POST /api/docs/[docId]/refresh` call it, and both ask `files.get`
for `COMMENT_VISIBILITY_FIELDS` so the capability is there to check. A non-empty
thread list is never reported as forbidden, whatever the capability says.

Case 3 is deliberately conservative: it also catches a view-only doc that
genuinely has no comments. Drive gives us no way to tell those apart, and telling
someone who can't see comments to click Refresh is the worse of the two answers.

`POST /api/docs/[docId]/refresh` reports cases 2 and 3 the same way, and returns
`forbidden: false` when it does see comments, so a refresh clears a stale message
as well as raising one. Case 1 is different there: a failed `files.get` updates
`accessState` and the response omits `forbidden` entirely, leaving the client's
existing state alone rather than overwriting it with a guess.

GET deliberately does not update the doc's `accessState` — the refresh route owns
that state machine (see `docs/access-states.md`).

POST with `?commentId=X` forces a fresh fetch and syncs the DB comment record.
It runs the same per-comment sync a full refresh does, so it also auto-unarchives
the parent doc when that sync reports one. Every unarchive trigger is a transition
and the sync's own write consumes it, so a route that dropped the signal would leave
the doc archived with no later refresh able to re-derive it.
Returns `{ comment, threads }`, or a 403 if comment access was revoked — an empty
200 would make the client erase the thread it is showing. A Drive 404 on the
comment means it was deleted and removes the DB row; a 403 leaves the row alone
(it says nothing about whether the comment still exists).

For a suggestion, POST runs `syncSingleSuggestion` (one `documents.get`, then the
ordinary suggestion-thread sync over every suggestion in the doc) and returns
`{ comment, threads, suggestionContent? }`; a 403 (502 for a transient failure)
when the Docs API won't return suggestion threads, for the same reason as above.

### `/api/docs/[docId]/threads/reply` — Reply to thread

POST `{ commentId, content?, resolve?, suggestionAction? }`. Posts a reply,
optionally resolving or reopening the thread.

**Viewed time:** a write to Google can change `viewedByMeTime`, the time Drive
records for the user's last view of the doc. The route keeps the time as it was
before the write (`withViewedTimePinned`):

- It reads the time before the write and again right after it. If the two
  differ, it writes the earlier time back.
- If the two are the same, it writes nothing. Writing a time that the file
  already has makes Drive change the time to now.
- A write to a suggestion changes the time only 1 to 3 seconds after the write
  has finished, which the read right after the write is too early to see. For
  a suggestion, the route therefore reads the time two more times, 3 and 6
  seconds after the write, and writes the earlier time back if it changed.
  These two reads run after the response has been sent.

**Suggestions** go through the Docs API's `batchUpdate` instead: `content`
becomes an `addCommentReply`, and `suggestionAction: "accept" | "reject"` an
`acceptSuggestion` / `rejectSuggestion` — both in one `batchUpdate`, reply first,
so "reply and accept" lands as a unit. `resolve` is a 400 for a suggestion, and
`suggestionAction` a 400 for a comment. The row must have its `suggest.xxx` ID
(409 asking for a refresh otherwise). Content over the Docs API's 2048-byte post
limit is a 400. Errors: 403 with an action-specific message (accept needs edit
access; reject needs edit access or authorship); 404 when the suggestion is gone;
a Docs 400 (e.g. the suggestion was already accepted or rejected) becomes a 409.
The same write-landed contract applies. Returns
`{ comment, threads, suggestionContent? }` after `syncSingleSuggestion`, and
auto-unarchives the parent doc when that sync says so.

As with the edit route, a Drive 403 returns a 403 ("You don't have permission to
comment on this document.") and a 404 a 404, rather than a generic 502. Once the
reply itself has landed, nothing after it (restoring `viewedByMeTime`, re-reading
the thread) is reported as a failure — those return a 502 saying the reply was
posted but couldn't be re-read, so the user doesn't post it twice. A rate-limit
error (Google reports these as 403 too) returns a 429 asking the user to try again,
not a permission message. Offline mode returns 503. The client shows the route's
message, falling back to a generic one. (`writeErrorResponse` in
`src/lib/write-errors.ts` implements this for all write routes.)

Google API: Drive (Docs for suggestions).

### `/api/docs/[docId]/threads/edit` — Edit or delete a comment

`PATCH { commentId, replyId?, content }` edits the text of a comment or one of
its replies. `DELETE { commentId, replyId? }` deletes a reply, or the whole
thread when `replyId` is omitted. Both keep `viewedByMeTime` unchanged the same
way as the reply route, including the two later reads for a reply on a
suggestion.

Drive only permits these on entries the signed-in user authored, so a Drive 403
is returned as a 403 with an ownership message rather than a generic 502, and a
Drive 404 (already deleted) as a 404. As in the reply route, once the write has
landed, a later failure (restoring `viewedByMeTime`, the re-read) is a 502 saying
the change was saved.

Drive answers an edit of a comment that was deleted elsewhere with an unnamed
error, not a 404. So after an edit fails with no clear cause, the route reads the
comment once more, and answers 404 when it is gone. An edit whose re-read finds
the comment gone (it was deleted while the edit was saving) is a 404 too. Deleting
a thread whose `Comment` record is already gone still succeeds.

Editing and deleting a reply re-sync the thread and return `{ comment, threads }`.
Deleting the whole thread deletes the `Comment` record and returns
`{ deleted: true }`.

For suggestions, only *replies* can be edited or deleted, through the Docs
API's `updateCommentPost` / `deleteCommentReply`; omitting `replyId` (the
suggestion itself) is a 400, and a row without its `suggest.xxx` ID is a 409.
The Docs API answers 400 rather than 403 for a post that isn't yours, so that
maps to the same 403 ownership message. Deleting a suggestion reply first reads
the reply's position, because the Docs API drops a deleted reply and later replies
move down. Right after the delete lands, before anything else that can fail, the route moves
the stored read boundary to match.
If that read fails, the delete still goes ahead without the adjustment. Both re-sync with
`syncSingleSuggestion` and return `{ comment, threads, suggestionContent? }`
(see `docs/suggestions.md`).

Google API: Drive (Docs for suggestions).

### `/api/docs/sync-comments/[googleDocId]` — Extension-triggered sync

POST. Called by the Chrome extension when it detects comment activity on a doc.
Accepts optional hints `{ commentType?, googleCommentId? }` to narrow the sync
scope. Auto-unarchives the parent doc if a comment or suggestion moves to INBOX.

Google API: Drive, Docs.

### Comparison: comments vs threads

| Endpoint | Used by | Calls Google? | What it does |
|----------|---------|---------------|--------------|
| `PATCH /comments` | doc-detail bulk actions | No | Bulk-updates status/isRead for multiple comments in DB |
| `PATCH /comments/[id]` | comment-row (archive, star, read) | No | Updates one comment in DB — cheapest path for local-only changes |
| `GET /threads` | doc-detail page load, cross-tab handler | Yes (Drive) | Fetches all threads as Record + `viewedByMeTime` |
| `GET /threads?commentId=X` | comment-row expand, cross-tab (targeted) | Yes (Drive; Docs for suggestions) | Fetches one thread as Record |
| `POST /threads?commentId=X` | comment-row Refresh button | Yes (Drive; Docs for suggestions) | Syncs single thread to DB, returns updated comment + thread |
| `GET /content` | doc-detail page load, suggestion cross-tab events | Yes (Docs) | Suggestion display content + suggestion threads + doc text + comment anchors |
| `GET /threads?checkOnly=true` | comment-row background check | Yes (Drive) | Lightweight — just checks `modifiedTime` |

## Labels

### `/api/labels` — Label CRUD

| Method | Purpose | Google API? |
|--------|---------|-------------|
| GET | List all labels ordered by position | No (Prisma) |
| POST `{ name, color? }` | Create a new label | No (Prisma) |

### `/api/labels/[labelId]` — Single label

| Method | Purpose | Google API? |
|--------|---------|-------------|
| GET | Fetch label with doc count | No (Prisma) |
| PATCH `{ color? }` | Update label color | No (Prisma) |
| DELETE | Remove label | No (Prisma) |

### `/api/labels/reorder` — Reorder labels

PATCH `{ order: string[] }`. Sets label positions from an array of label IDs.

No Google API (Prisma only).

## User

### `/api/help-seen` — Dismiss help modal

POST. Records that the user has seen the help dialog.

No Google API (Prisma only).

### `/api/user/delete-all-data` — Delete user data

DELETE `{ deleteAccount: boolean }`. If `deleteAccount` is true, deletes the
user row (cascading to all data). If false, keeps user/account/session but
removes all docs, labels, and comments.

No Google API (Prisma only).

## Authentication

### `/api/auth/[nextauth]` — NextAuth handlers

GET, POST. Standard NextAuth.js OAuth and session management endpoints.

Google API: Google OAuth (via NextAuth).
