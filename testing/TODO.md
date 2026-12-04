# E2E Test Coverage

User-facing behaviors and their Playwright e2e test coverage status.
Checked items have existing tests; unchecked items still need coverage.

When adding or changing user-facing behavior, add an e2e test in the same change
whenever that is practical, and check the item off here. Add an unchecked item
only for behavior that a test can't practically cover yet, with the reason.

* Checked items (`[x]`) are done.
* Items with `[*]` have caveats and might not be possible to cover in automated tests.

---

## Authentication & Smoke Tests

### Offline Mode

**Files:** `app-offline/smoke.spec.ts`

- [x] Login page auto-signs in and redirects to /docs
- [x] /docs page loads successfully
- [x] /comments page loads successfully
- [x] /add page loads successfully
- [x] Unauthenticated request redirects to /login
- [ ] Sign out clears session and redirects to /login

### Live Mode

**Files:** `app-live/login.spec.ts`, `app-live/docs.spec.ts`, `app-multiuser/signed-out.spec.ts`

- [x] Authenticated session loads /docs with real data
- [x] Doc list shows documents with real titles (not "Untitled")
- [ ] Google OAuth login redirects to /docs on success
- [x] Unauthenticated request redirects to /login
- [x] Login errors: contextual error message on the login page for AccessDenied
- [ ] Login error message for CredentialsSignin (offline mode)
- [ ] Sign out clears session and redirects to /login
- [ ] Expired OAuth token: toast prompting re-auth

---

## Document List Page (`/docs`)

**Files:** `app-offline/docs.spec.ts`, `app-multiuser/doc-list.spec.ts`, `app-multiuser/doc-list-view.spec.ts`, `app-multiuser/sheets-slides.spec.ts`

### Display & Layout
- [x] A doc with real threads shows its Drive title and its inbox, open and unread counts; archiving it from the row hides it until the Inbox filter is turned off
- [x] Document rows display with title links to /comments/
- [x] Doc rows have action buttons (Open, Archive/Unarchive)
- [x] Last Change dates and the Last Change header stay on one line in a narrow window
- [x] Document rows show: type icon, title, role badge, star, comment counts (unread/inbox/open), label badges, truncated notes (full on hover), archive button, edit button
- [x] Row highlighting: amber for a doc with an unanswered @mention
- [ ] Row highlighting: red background for a doc with a comment assigned to me
- [x] Docs in the trash, and docs the user lost access to, show a strikethrough title and a red indicator ("In trash", and whichever of "Not accessible" / "Permission denied" Drive's answer gives)
- [ ] Both lost-access indicators ("Not accessible" and "Permission denied") are seen
- [ ] Empty state: "No docs yet" when no documents tracked
- [x] Empty filter state: "No docs match filters" when filters exclude everything
- [x] Page title updates based on active filters

### Sorting
- [x] Click column headers to sort (title, unread, inbox, open, last change)
- [x] Click again to reverse sort direction
- [x] Default sort: last comment, descending

### Filtering
- [x] Tri-state filter toggles: off → include → exclude for inbox/archived, author/reviewer, starred, has comments
- [x] Slow-click-to-reset: pause >1000ms resets filter instead of cycling to next state
- [x] Document type filters (Docs / Sheets / Slides / Markdown)
- [x] Label filters (one per label, AND logic when multiple active)
- [x] Title (and notes) search with regex and substring support
- [x] Search highlights matching text in doc titles and notes
- [x] Multiple filters combine with AND logic

### Toolbar Actions
- [ ] Refresh button shows progress toast, updates doc list with summary
- [ ] Refresh with transient per-doc failures shows a separate warning toast listing the failed docs (max 5 + "…and N more"), each linking to the doc
- [x] Add button opens Add Document dialog
- [x] Load button opens Load dialog
- [x] Manage Labels button opens label management
- [x] The Help menu item opens the help dialog
- [x] The menu lists its items, all enabled when online: help, refresh from Drive, refresh from Gmail, refresh selected, full refresh, add doc page, chrome extension, clear cache, delete all data, sign out
- [x] Menu actions: Refresh from Drive and Refresh selected each run their refresh
- [ ] Menu action: Refresh from Gmail runs its refresh

### Row Actions
- [x] Clicking doc title navigates to comments page
- [x] Star toggle persists and broadcasts cross-tab
- [x] Archive/unarchive toggle persists, updates row, broadcasts cross-tab
- [x] Edit button opens Edit Document dialog

---

## Document Detail / Comments Page (`/comments/[docId]`)

**Files:** `app-offline/docs.spec.ts`

### Header
- [x] Shows doc metadata and comments section
- [x] Back navigation (logo) returns to docs list
- [x] Displays title, status, star, owner and dates
- [ ] Displays the role badge, labels and notes
- [x] Menu: untrack document, delete & re-add
- [x] Red warning banners for a trashed doc and for a doc the user lost access to (one of not accessible / permission denied)
- [x] Star toggle from header
- [x] Refresh this doc
- [x] Archive/unarchive this doc
- [x] Links to open the Google doc

### Show Modes

**Files:** `app-multiuser/comments-page.spec.ts`, `app-multiuser/comments-detail.spec.ts`, `app-multiuser/comments-misc.spec.ts`

- [x] Inbox mode: only inbox-status threads
- [x] Inbox mode is the default
- [x] Open mode: all unresolved threads
- [x] All mode: every thread including resolved and archived ones
- [x] A muted thread leaves the Inbox view and stays in the unresolved and All views

### Comment Filters

**Files:** `app-multiuser/comments-page.spec.ts`, `app-multiuser/comments-detail.spec.ts`

- [x] Toggles include and turn off: Mine, Replied, Resolved, Suggestions; exclude: Mine, Suggestions
- [x] Exclude for Replied and Resolved; include and exclude for Unread and Starred
- [x] Include and exclude for @Mentioned
- [ ] Include and exclude for Assigned
- [x] Search bar matches a substring of comment or suggestion text, whatever the letter case
- [x] Search bar supports regex
- [x] Search highlights matching text in comments
- [x] Filters combine with AND logic against show mode

### Comment Table
- [x] Click row to expand thread
- [x] Rows show: status badges, preview text, timestamps, unread and total message counts
- [x] Row highlighting: amber for an unread, unanswered mention, green for a read thread
- [ ] Row highlighting: red for a thread assigned to me

### Thread Panel

**Files:** `app-live/comments.spec.ts`, `app-multiuser/suggestion-roundtrip.spec.ts`, `app-multiuser/comment-roundtrip.spec.ts`, `app-multiuser/thread-actions.spec.ts`, `app-multiuser/thread-panel-more.spec.ts`, `app-multiuser/markdown.spec.ts`, `extension-google/markdown.spec.ts`

- [x] Shows original comment text
- [x] Reply textarea and Reply button
- [x] Reply appears in thread after posting
- [x] Resolve marks comment resolved (badge in thread, open count decreases)
- [x] Reopen with text reopens comment (Reopened badge, text shown, open count increases)
- [x] Resolve with text resolves comment (Resolved badge + text shown, open count decreases)
- [x] Expanded resolved thread shows a "Resolved" bar across the top
- [x] Markdown file: comments made in the Docs editor are synced, each in its state, for the owner and a commenter; Open goes to the comment in the Docs editor; `/content` gives the file text and comment anchors
- [x] Markdown file: the thread panel has no reply box or write actions and says why; the reply route refuses
- [ ] Text in an expanded resolved thread is at normal color (not faded)
- [ ] Resolved thread with no resolving reply (e.g. a suggestion whose thread hasn't loaded) shows an inferred "(Resolved)" marker on its last message
- [x] Shows quoted document text
- [x] Links inside comment text open in a new tab
- [ ] Links inside reply text open in a new tab, and a click leaves the Docreview tab in place
- [ ] All replies in chronological order
- [x] Status controls in the row: inbox / archived / muted
- [x] The same status controls inside the expanded panel
- [x] Star toggle per comment
- [x] Mark read / unread toggle in the row
- [x] Mark read / unread toggle inside the expanded panel
- [x] "Open in Google Docs" link
- [x] Refresh action
- [x] Edit/delete menu appears only on my own comments and replies
- [x] Editing a comment saves the new text and shows it after the save completes
- [x] A failed edit keeps the editor open with the edited text and shows the error
- [x] Deleting a reply removes just that reply, leaving the thread
- [x] Deleting my first comment removes the whole thread row from the list
- [x] Deleted replies are never drawn in the thread panel
- [ ] The "unread / total" column counts live messages only when a thread has deleted replies
      (sync behaviour around deletions is covered under Comment Status & Sync Logic → Deleted Replies)
- [ ] Expanded thread shows "Couldn't load comments..." (not "Comment thread not available") when the thread fetch fails, e.g. expired Google auth
- [x] A suggestion's first entry has no edit/delete menu
- [x] My own replies on a suggestion have the edit/delete menu
- [x] An open suggestion shows Reply, Accept, Reject and Reply & Archive (no Resolve/Reopen); a closed one shows Reply and Reply & Archive only
- [x] On a doc I can't edit, Accept is disabled on every suggestion and Reject is disabled except on my own suggestions, each with a tooltip saying why
- [x] Accept with text in the reply box sends one request (reply + accept); the panel then shows the reply, an "Accepted" post and the Resolved bar
- [x] Reject without a reply marks the suggestion resolved with a "Rejected" post
- [x] Reply & Archive on a comment posts the reply, archives the thread and leaves it open in Google
- [x] With edit access to someone else's doc, Accept and Reject are enabled on their suggestion, and Accept goes through
- [ ] A refused Accept (no edit access) shows the route's message and keeps the reply text
- [x] Editing and deleting my reply on a suggestion goes through and re-renders the thread
- [ ] Deleting my own reply on a suggestion from Docreview, with an unread reply after it, leaves that later reply unread (the read point moves down with the deletion)
- [ ] A suggestion only a Gmail notification has seen (no suggest.* ID): expanding it (or its Refresh) loads the thread through the Docs API and links the row, after which reply/Accept/Reject appear; on a doc whose suggestions can't be read, expanding it says comments aren't visible

### Suggestions Sync

These need a suite that can serve Drive/Docs API responses — the offline suite never runs
sync at all (`getDriveClient()` throws `OfflineModeError`), so they aren't implementable
against `app-offline/` as it stands.

The `app-multiuser/` suite runs sync against real fixture docs with two Google accounts, and
tests can make and close suggestions through the Docs API, so the items that only need real
suggestion threads can be covered there.

- [*] Refresh deletes a disco-only suggestion row whose disco ID isn't in the doc's thread list (and leaves one that is)
- [*] Refresh on a doc whose suggestions can't be read (view-only access) deletes nothing
- [*] An extension-triggered sync (not a full refresh) never deletes disco-only rows, even when the Docs read comes back empty
- [*] Refresh files a suggestion that closed before the last sync as archived and read
- [*] A Gmail-only suggestion row whose thread was accepted/replied to before the doc's last refresh is linked quietly: its status stays and the doc isn't unarchived
- [*] A Gmail notification for a suggestion that was withdrawn before the refresh doesn't add an Inbox row or unarchive the doc
- [x] Suggestions in a child tab show the tab name when the doc has only one top-level tab, and the child tab's text is part of the doc text
- [x] Refreshing a withdrawn suggestion removes its row
- [x] Refresh in one tab updates an expanded suggestion thread in another tab (e.g. an accept made in the doc shows there, and Accept/Reject disappear)
- [x] A suggestion withdrawn by its author is deleted on the next refresh
- [*] Docs API threads refused (403, no comment access): refresh skips suggestions, deletes nothing, and still shows the doc text
- [ ] Suggestion threads (with reply text and authors) appear in the panel without the Chrome extension, and the Open button jumps to the suggestion
- [ ] Deleting a reply on a suggestion: the reply count drops, and a later new reply still shows as unread

### Suggestions Display

**Files:** `app-multiuser/suggestion-kinds.spec.ts`, `app-multiuser/fixture-threads.spec.ts`, `app-multiuser/thread-panel-more.spec.ts`, `app-multiuser/comment-anchors.spec.ts`, `app-multiuser/tabs.spec.ts`, `app-multiuser/rich-doc.spec.ts`, `extension-google/scratch-doc.spec.ts`

- [x] Suggestions appear in same table as comments
- [x] Orphaned suggestions on Docs (open, with their ID gone from every tab) show the "Deleted" badge, filter and warning without the extension (from `/content` and `/refresh`)
- [x] Orphaned comments (original content deleted) show "Original content deleted" warning
- [x] Orphaned comments on Docs show the "Deleted" badge, filter and warning without the extension (Docs API `commentAnchors`, from `/content` and `/refresh`)
- [x] Comments in a multi-tab doc carry their tab name without the extension, child tabs included
- [x] Orphaned threads show a "Deleted" badge in the collapsed summary row, with the same warning text as tooltip
- [x] Filter badges and show-mode buttons show count chips after their labels (badge count = current show mode only)
- [ ] A badge's count ignores the other filters that are on
- [ ] Count chip tooltips add the filtered and per-mode counts when they differ
- [x] "Deleted" filter appears when a thread is orphaned; include/exclude filters on that state
- [ ] "Deleted" filter is absent when no thread is orphaned, and sits between Resolved and Unread
- [x] A comment on a Doc whose text was edited shows the text it is on now, with no warning about a changed quote
- [ ] When only the extension confirms a thread is NOT orphaned (comments on Sheets and Slides) but anchor text doesn't match document, show softer "original text has changed" message instead of "text no longer exists" warning
- [x] Show proposed insertion, deletion, or edit text
- [x] Suggestions show Google's summary text: a deletion as the deleted text, a replacement as old → new text, a formatting suggestion as the summary itself ("Format: bold")
- [ ] Long suggestion text is truncated with "…"
- [ ] An overlapping suggestion (text inserted, then partly deleted within the same suggestion) shows as Google describes it, not as an edit
- [ ] Suggestions in headers, footers and footnotes appear in the table, with threads, and can be replied to / accepted / rejected
- [ ] Expanded suggestion renders like a comment: author+date, content (green if mine)
- [ ] Unknown author shows "Unknown author" in expanded view
- [x] An expanded suggestion shows its author's name, for my own and for someone else's
- [ ] My own name is shown (not "Unknown author") for my own suggestion whose thread hasn't loaded
- [ ] A suggestion whose thread hasn't loaded shows "Suggestion thread not loaded yet. Click Refresh to load it."
- [x] Search filter matches suggestion text
- [x] Search filter matches the description of a non-text suggestion
- [x] A suggestion can be starred, archived and muted like a comment

### Bulk Actions

**Files:** `app-multiuser/comments-page.spec.ts`, `app-multiuser/comments-detail.spec.ts`

- [x] "Mark all read" marks every visible thread read, after which "Expand unread" is disabled
- [x] "Archive all" in Inbox mode empties the Inbox
- [x] Expand/Collapse all threads
- [x] "Expand unread" toolbar button opens only the unread threads, and is disabled when everything visible is read
- [x] Move all archived threads back to the Inbox
- [x] Mark all read/unread
- [x] Archive all resolved

### Sort Freeze Behavior
- [x] Sort order freezes on a reply: rows hold their position until a header is clicked
- [ ] Sort order freezes on a resolve
- [x] Sort icon switches to unselected state (↕) when frozen
- [x] Clicking a column header unfreezes and re-sorts
- [ ] Refresh unfreezes and re-sorts

---

## Label Management

**Files:** `app-offline/labels.spec.ts`, `app-offline/labels-crosstab.spec.ts`

### Manage Labels Dialog
- [x] Create labels via Manage Labels dialog (with persistence to DB)
- [x] Reorder labels via drag-and-drop (reflected in badges and DB positions)
- [x] Change label color (reflected in doc row badges and DB)
- [x] Cancel discards unsaved changes (color, reorder, new labels)
- [x] Delete label: cancel confirm keeps it; cancel dialog keeps it on docs page
- [x] Delete label: confirm and save removes from all doc rows and DB (cascade)
- [x] Each label row shows the label as a colored pill with a count chip of how many docs use it

### Label Assignment
- [x] Assign labels to docs via Edit dialog (badges appear on rows, persisted to DB)

### Cross-Tab Label Sync
- [x] Label changes broadcast to /docs page (filter bar and doc row badges)
- [x] Label changes broadcast to /comments page (doc labels section)
- [x] Label changes broadcast to /add page (label picker)
- [x] Label changes broadcast to /docs with Add dialog open (label picker)
- [x] Label changes broadcast to /docs with Edit dialog open (label picker)
- [x] Label changes broadcast to /comments with Edit dialog open (label picker)
- [x] Label changes broadcast to /docs with Manage Labels dialog open
- [x] Database state remains consistent after cross-tab sync

---

## Add Document Page (`/add`)

**Files:** `app-multiuser/add-doc.spec.ts`

- [x] Paste a Google Sheets or Slides URL: it is validated and the title shown; other text is refused
- [x] Paste a Markdown file's Drive link: it is validated, the title and icon shown, and the added record links to the Docs editor
- [x] A Markdown file stored as `text/x-markdown` is added the same way, and recorded as `text/markdown`
- [x] `?doc=` URL parameter auto-validates on load (title resolves, Add buttons enable), and `?notes=` fills the notes
- [ ] `?doc=` validation survives a React Strict Mode remount
- [ ] Navigating from one `?doc=` URL to another without a reload re-validates the new doc
- [x] Accept doc ID as well as full URL
- [ ] Accept redirect-service link
- [x] Set labels, notes and star before adding
- [x] "Add to Inbox" checkbox
- [x] Add, Add & Open, Clear buttons
- [x] If document already tracked: shows link to comments page, offers Update / Update & Open
- [x] Last-added document summary with link
- [x] Broadcasts doc change cross-tab after add

---

## Add Document Dialog (from doc list)

**Files:** `app-multiuser/add-doc.spec.ts`

- [x] Quick add single document via URL
- [x] Same validation flow as Add page
- [x] Broadcasts doc change cross-tab after add

---

## Open Document link (`/open`)

**Files:** `app-multiuser/add-doc.spec.ts`

- [x] Redirect to comments page if doc exists
- [x] Redirect to add page if it doesn't
- [ ] Redirect correctly after resolving a redirect-service link

---

## Edit Document Dialog

**Files:** `app-multiuser/doc-dialogs.spec.ts`

- [x] Role toggle: Author ↔ Reviewer
- [x] Status toggle: Inbox ↔ Archived
- [x] Star toggle
- [x] Label picker lists the labels
- [ ] Label picker follows the labels' positions after a reorder
- [x] Notes textarea with auto-resize
- [x] Save persists all changes; Cancel discards
- [x] Broadcasts cross-tab after save
- [x] Available from both doc list rows and comments page

---

## Bulk Edit Dialog

**Files:** `app-multiuser/doc-dialogs.spec.ts`

- [x] Multi-select docs: click (single), Ctrl/Cmd+click (toggle), Shift+click (range)
- [x] Remove docs from the list via X or Delete
- [x] Backspace removes the selected docs too
- [x] "N documents selected" count updates
- [x] Tri-state controls for status and star (unchanged/set/clear), with their markers
- [ ] The same full cycle and markers for role and labels
- [x] A control shows "?" when the selected docs disagree, and no marker when they agree
- [x] State can be + or - to add or remove the tag from all docs (excluded if that would be a no-op)
- [x] Notes field appends to existing (doesn't replace), with smart newline insertion
- [ ] Save applies changes; skips unchanged docs
- [x] Toast shows the count of updated docs
- [ ] Toast reports docs that were skipped

---

## Load Dialog (two-phase import)

**Files:** `app-multiuser/load-dialog.spec.ts`

### Phase 1 — Scan
- [x] Source toggle switches between Drive and Gmail, and the Drive-only options hide for Gmail
- [ ] A Gmail scan lists docs
- [x] Time window: the unit list offers days, months, years and "all", and "all" needs no number
- [ ] Time window by days, months and years limits the scan
- [x] Ownership choice (Drive only) is sent with the scan: only owned leaves out a file shared with me, only shared with me lists it
- [ ] Shared drives checkbox (Drive only)
- [x] Scan lists the files found, with a "Found N documents" toast
- [ ] Scan shows a progress toast while it runs
- [ ] Error count shown if any docs couldn't be resolved

### Phase 2 — Review & Add
- [x] View toggle: New (untracked only) vs All (with NEW badges)
- [x] Remove individual docs via X button
- [x] Apply a label, notes and a star to the imported docs
- [x] "Add to Inbox" checked puts the imported doc in the Inbox
- [x] "Add to Inbox" unchecked leaves new docs archived
- [x] Add button imports selected docs
- [x] A "Load complete" toast follows the import

---

## Delete All Data Dialog

- [ ] Two-step confirmation
- [ ] Option: delete data only vs delete + sign out
- [ ] Clears browser cache
- [ ] Broadcasts cross-tab (other tabs reload or redirect)

---

## Help Dialog

**Files:** `app-multiuser/doc-dialogs.spec.ts`

- [x] Page navigation (prev / next)
- [x] Page selector dropdown
- [x] Keyboard navigation (arrow keys)
- [x] Content renders correctly from markdown

---

## Welcome Dialog

- [ ] Shows automatically on first login (hasSeenHelp=false)
- [ ] Marks help as seen on close
- [ ] Does not show on subsequent visits

---

## Cross-Tab Sync

**Files:** `app-offline/labels-crosstab.spec.ts` (label sync), `app-multiuser/doc-list-view.spec.ts`, `app-multiuser/doc-dialogs.spec.ts`, `app-multiuser/add-doc.spec.ts`, `app-multiuser/cross-tab.spec.ts`

- [x] Label changes sync across all open tabs and dialogs (see Label Management above)
- [x] Doc list updates when another tab stars, edits or archives a doc
- [x] Doc list updates when another tab adds a doc
- [x] Comments page updates when another tab changes doc metadata
- [x] Comments page updates when another tab syncs comments
- [x] Add page label picker refreshes on label changes from other tabs
- [ ] Sign-out in one tab causes other tabs to redirect to login
- [ ] Debouncing: rapid broadcasts consolidate (300ms)

---

## Refresh & Sync Flows

### Discovery Refresh (default)
- [ ] Scans Drive changes feed + Gmail notifications in parallel
- [ ] Progress toast shows phases: discovery → metadata → comment sync
- [ ] Summary toast: "N documents (M new, P updated, Q deleted)"
- [ ] Newly discovered docs (Drive or Gmail) go to Archived by default
- [ ] Newly discovered Gmail doc with sharing email goes to Inbox (share-note promotion)
- [ ] Existing archived doc with a new sharing email gets the note appended, goes to Inbox, and sorts to the top (activity bumped to the email date)
- [ ] Re-scanning an already-recorded sharing email (same Gmail window) does not duplicate the note or re-unarchive the doc
- [ ] Newly discovered Gmail doc with only resolves on already-resolved comments stays Archived
- [ ] Newly discovered Gmail doc with new INBOX-relevant comment activity goes to Inbox via Smart Unarchive
- [ ] First Refresh does 7 day lookback, later ones do incremental reads
- [ ] A refresh where one doc's comment sync fails still advances the Drive token and Gmail timestamp; the failed doc is retried via stale catch-up on the next refresh
- [ ] A refresh where every doc sync fails keeps both cursors (logged with the kept and would-be values)
- [ ] A Gmail notification with no recognizable doc link is skipped and does not hold the Gmail timestamp back
- [ ] A Gmail-discovered doc whose Drive metadata fetch fails transiently is not added as Not found/Denied; the Gmail timestamp is held so it is retried

### Full Refresh

**Files:** `app-multiuser/refresh-menu.spec.ts`

- [x] Full refresh sends a full-mode request, turns the refresh actions off while it runs, and shows the result summary (the request is answered by the test)
- [ ] Full refresh fetches metadata for every tracked document (not run live: it calls Google for each doc the account tracks)
- [ ] Syncs comments for all docs

### Selected Refresh

**Files:** `app-multiuser/refresh-menu.spec.ts`

- [x] Only refreshes currently filtered/visible documents

### Single-Doc Refresh
- [x] Refresh button on comments page syncs comments and suggestions
- [x] The Refresh button spins and is off during the sync, and a toast follows

### Smart Unarchive

**Files:** `app-multiuser/read-state.spec.ts`, `app-multiuser/smart-unarchive.spec.ts`

- [x] Archived doc returns to Inbox on a new comment from someone else, and stays archived on my own new comment
- [x] Archived doc returns to Inbox on a new @mention
- [ ] Archived doc returns to Inbox on a reshare via Gmail
- [ ] Extension-triggered comment sync unarchives doc when comment moves to Inbox
- [ ] Extension-triggered suggestion sync unarchives doc when suggestion moves to Inbox
- [ ] Gmail suggestion merge unarchives doc when suggestion is promoted/inserted as Inbox
- [x] Does NOT unarchive on: muted comments (unless @mentioned), my own activity (thread already read)
- [x] Archiving a doc that has an Inbox thread someone else resolved sticks: repeated refreshes leave it archived, because the resolve unarchives only on the sync that first sees it (same for a suggestion someone else accepted)
- [ ] Opening a thread on an archived doc at the moment someone else's resolve lands unarchives the doc: the single-thread refresh acts on the signal rather than consuming it silently
- [x] Does NOT unarchive on suggestions where I was the last actor (I made my own suggestion, I withdrew it myself)
- [x] Unarchives when existing INBOX suggestion gets a new non-self reply (suggestion rule 2)
- [x] Unarchives when my INBOX suggestion is accepted by someone else after a reply on it
- [ ] A suggestion accepted by someone else with no reply on it leaves the doc archived
- [ ] The same when it is rejected by someone else
- [ ] Recency cutoff prevents stale docs from surfacing

---

## Comment Status & Sync Logic

### Auto-Status Assignment
- [x] Author docs: all new comments go to Inbox
- [x] Reviewer docs: only threads you participated in go to Inbox
- [x] An @mention on a thread I'm not otherwise part of goes to Inbox
- [x] A reply with an @mention on a resolved, archived thread reopens it and brings it to the Inbox
- [ ] @mentions go to Inbox on a thread that stays resolved (a reply through the API reopens the thread, so this needs a reply made in the Docs editor)
- [x] Muted comments stay muted unless new @mention

### Comment Updates

**Files:** `app-multiuser/read-point.spec.ts`, `app-multiuser/comment-roundtrip.spec.ts`, `app-multiuser/fixture-threads.spec.ts`
- [x] New reply on archived comment → unarchives to Inbox
- [x] New @mention on muted comment → breaks out to Inbox
- [x] Your own activity marks comment as read
- [x] Read count sticky: someone else's new replies never rewrite it, so a manual mark-unread survives
- [x] Partial read: a thread read at 3 replies that gains 2 more shows exactly 2 unread messages
- [x] A new thread of mine with later replies from others is read through my comment, and the replies are unread
- [x] A new thread seeds read state through my last reply when it is in the middle (my reply + 2 later replies from others = 2 unread)
- [x] Mark read/unread from the doc detail page sets the whole thread read / fully unread
- [x] "Mark all read" sets each thread's own message count (the one raw-SQL write, whose
      column names aren't checked against the Prisma schema by any unit test)
- [x] Unread column reads "unread / total": "1 / 1" for an unread zero-reply thread, no unread count once read, entirely blank for a read single-message thread
- [ ] The three parts of the Unread column line up down the table
- [x] Expanded partially-read thread: "N unread" divider above the first unread message, blue rail on each unread message, no divider when the whole thread is unread
- [x] Per-message read-point control: hovering a message reveals "Mark read" on an unread one and "Mark unread" on a read one; clicking reads through that message, or makes it the first unread one
- [x] Read-point control on the head comment marks the thread fully unread; on the last message marks it fully read
- [ ] Read point past the stored reply count syncs the thread first, and warns when the stored count still comes back lower than asked
- [x] Folded read messages: a thread opened with read messages between the head comment and the last read one, and something still unread, hides them behind an "N hidden" button, and the button shows them again
- [x] A single read message in the middle folds only when it's long (8+ display lines); a short one doesn't
- [x] No fold when the thread is fully read
- [x] Folding happens only on open: marking a message read while the thread is expanded doesn't fold messages away
- [ ] Replying, refreshing in new replies, or clearing the search box while a thread is expanded never folds messages away
- [ ] Marking a message unread inside a folded run shows the whole run again, not part of it
- [x] "Expand all" unfolds a thread that was already open and folded
- [ ] "Expand all" opens threads with no fold; "Expand unread" and a row click fold; collapsing and re-opening folds again; an active search shows everything

### Deleted Replies (slot-based read tracking)

Drive keeps a tombstone for a deleted reply — same position, content and author stripped —
and Docreview counts read state against those stable slots. All of these need a reply deleted
in Google Docs (or from Docreview) and then a sync, so they belong to the live suites.

**Files:** `app-multiuser/deleted-replies.spec.ts`

- [x] A reply deleted in Docs disappears from the thread on the next refresh, and stays gone across repeated refreshes
- [x] Deleting a reply *below* the read point doesn't change the unread count (the boundary holds its slot instead of sliding onto an unread message)
- [x] Deleting a reply *above* the read point leaves the already-read part read
- [x] Deleting the only unread reply leaves the thread fully read (0 unread), instead of bumping the message before it back to unread
- [x] Deleting an already-read reply leaves the surviving messages read
- [x] Deleting an already-read reply doesn't resurface an archived thread
- [x] Deleting a reply on an archived doc doesn't move the comment to Inbox or unarchive the doc (even as doc author, where all activity is otherwise relevant)
- [x] A reply posted and deleted between two syncs (arrives as an already-dead slot) doesn't move the comment to Inbox or unarchive the doc
- [x] A deletion arriving in the same sync as a live new reply still moves the comment to Inbox and unarchives the doc
- [x] An edited reply still moves the comment to Inbox, unarchives the doc, and shows as unread
- [x] Someone else resolving a thread in the same window as a deleted reply still returns the thread and the doc to the Inbox
- [ ] Re-opening a resolved thread in the same window as a deleted reply still moves the comment to Inbox
- [x] A reply posted and deleted, and another posted, between two syncs: the lasting reply is still detected, thread to Inbox, one message unread
- [ ] The same on an archived doc unarchives the doc
- [x] An @mention in a reply posted after an earlier reply was deleted is still picked up (the "new replies" window isn't shifted by the deletion)
- [x] A reply that arrives already deleted (posted and deleted between syncs) does NOT move my own archived thread to Inbox as if a stranger replied
- [x] A muted thread with a deleted reply stays muted through a refresh
- [x] Deleting the whole thread (first comment) removes the row, and refresh doesn't resurrect it — deleted threads come back from Drive now that deleted entries are requested
- [x] Per-message read-point controls land on the right message in a thread containing a deleted reply (the position drawn maps back to the right slot)
- [ ] "Mark all read" then a refresh leaves a tombstoned thread fully read, with nothing re-marked unread
- [ ] Folding counts only the messages actually drawn: a read run containing a tombstone doesn't hide the wrong messages
- [x] Comment search doesn't match a thread on a deleted reply: Drive strips the placeholder's author and content, and neither reaches the search text

### Suggestion Updates (Docs API thread sync)

**Files:** `app-multiuser/suggestion-roundtrip.spec.ts`, `app-multiuser/read-state.spec.ts`

- [x] Suggestion read count set from my last action: my reply/accept/reject → read; theirs → unread
- [x] Suggestion read count sticky across syncs when no new replies and no resolve-state change
- [x] Accepting or rejecting a suggestion myself archives it, whoever wrote it

### Reply & Resolve

**Files:** `app-live/comments.spec.ts`, `app-multiuser/comment-roundtrip.spec.ts`, `app-multiuser/suggestion-roundtrip.spec.ts`

- [x] Reply posts to Google Drive, syncs back
- [x] Resolve posts to Drive, syncs back

---

## Gmail Integration

### Notification Scanning
- [ ] Discovers docs from comment notification emails (comments-noreply@docs.google.com)
- [ ] Discovers docs from sharing notifications (drive-shares-dm-noreply@google.com)
- [ ] Sharing notification for a Markdown file (links to drive.google.com/file/d/) discovers the file and records its share note (needs a real notification email in a Gmail inbox; the parser's handling is covered by unit tests on saved examples in `gmail_notifications/`)
- [ ] Comment notification for a Markdown file discovers the file and merges its comments (Gmail-first rows match the Docs API's comments by disco ID) (needs a real notification email in a Gmail inbox; the parser's handling is covered by unit tests on saved examples in `gmail_notifications/`)
- [ ] Extracts document URLs from email body

### Share Notes
- [ ] Sharing emails create notes: "Shared by Name (email) on date\n[message]"
- [ ] Access request emails create notes: "Requested to share by Name..."
- [ ] Comment notification emails contribute note snippets (author + reply text)
- [ ] Multiple Gmail notifications for the same doc aggregate their notes
- [ ] Load dialog passes per-doc notes (docNotes map) to `/api/docs` POST so scanned notes are preserved on import
- [ ] New docs: sets as initial notes
- [ ] Existing docs: appends with newline

### Gmail-First vs Drive-First
- [ ] Gmail-discovered new docs land in Archived by default; promotion to Inbox requires share-note, comment-sync `shouldUnarchive`, or a Gmail-merged comment/suggestion insert
- [ ] Resharing an archived doc via Gmail unarchives it to Inbox

### No-Gmail Account (Google account with no Gmail mailbox)
- [ ] Gmail-only Refresh: shows "No Gmail account" warning toast and does NOT show "Gmail refresh complete"
- [ ] Combined Drive+Gmail Refresh: "No Gmail account" warning persists alongside the Drive "Refresh complete" success toast
- [ ] Load dialog with Gmail source: scan completes, shows "No Gmail account" warning instead of "Found N documents in Gmail"
- [ ] Refresh and Load both succeed without throwing or surfacing a generic error toast
- [ ] Server logs the underlying Gmail error (reason=failedPrecondition, full message) once per scan
- [ ] `Status.lastGmailUpdateTimestamp` is NOT advanced after a no-Gmail-account scan (so a later Gmail-enabled scan still covers the same window)

---

## Synced Attributes

**Files:** `app-multiuser/synced-attributes.spec.ts`, `app-multiuser/mentions.spec.ts`, `app-multiuser/suggestion-kinds.spec.ts`, `app-multiuser/access.spec.ts`

### From Drive API
- [x] Title (name), MIME type, web view link
- [x] Owner display name
- [x] Last modified time, created time
- [x] Trashed state
- [ ] viewedByMeTime (tracks if doc is "unread" in Drive)

### From Drive Comments API
- [x] Comment ID, resolved state, created/modified times
- [x] Author name and fromMe flag
- [ ] assigneeEmailAddress → assignedToMe
- [x] mentionedEmailAddresses → mentionedMe, mentionedMeUnreplied
- [x] Reply count, reply authors, and the resolve action on the closing reply
- [ ] Reply actions reopen, accept and reject are read from the thread
- [x] Comment content (text)
- [ ] Comment content (HTML)
- [x] Quoted file content (the text the comment refers to)

### From Docs API (suggestions)
- [x] Suggestion IDs, inserted text, deleted text
- [x] Suggestion type: insert, delete, edit, other (formatting/links)
- [x] Pending/accepted/rejected status
- [x] A bold suggestion is detected as a non-text suggestion
- [ ] Italic, link and other non-text suggestions are detected
- [x] A bold suggestion shows Google's description of it
- [ ] Other formatting suggestions (link and so on) show their description and anchor text
- [x] Formatting suggestions classified as OTHER, not EDIT
- [x] Suggestions inside tables are detected and synced correctly
- [ ] Suggestions inside table of contents are detected and synced correctly
- [x] Document text includes content from inside tables (for anchor text matching)
- [ ] Document text includes content from table of contents (for anchor text matching)
- [x] Comment anchor text (quotedFileContent) matches even when the quoted text is inside a table

### Cross-source suggestion matching
- [ ] Gmail notification for a thread-linked suggestion joins its row by disco ID (no duplicate)
- [ ] Gmail notification for a suggestion the sync can't see (no comment access) inserts one INBOX row keyed by disco ID; a repeat notification adds nothing

---

## Chrome Extension

### Toolbar Icon

**Files:** `extension-live/toolbar.spec.ts`, `extension-google/toolbar.spec.ts`, `extension-google/gmail.spec.ts`

- [x] Extension loads and service worker starts
- [x] On blank page, opens docreview
- [x] On non-doc page (a docreview page), shows error alert
- [x] On a Google Doc, Sheet or Slides file, opens that file's comments page via /open
- [x] On a Drive file list, shows that the page is not a document
- [x] On a Gmail notification email, opens that email's doc via /open
- [x] On Gmail with no email open, shows that the page is not a document
- [ ] On a Gmail email that isn't a Docs notification, shows that the page is not a document (no test: the tests produce no such email to rely on)
- [x] On a Drive file preview page (drive.google.com/file/d/..., e.g. Markdown), go to /open for that file; the tab is not tracked as a doc tab
- [ ] On gmail, a Markdown notification (links only to drive.google.com/file/d/) opens that file; a Docs notification that also links to Drive attachments still opens the Doc without a "multiple documents" alert (needs a notification email open in Gmail)
- [ ] New tabs open in the clicked tab's own window (toolbar, context menu, comment navigation), not in whatever window Chrome last recorded as focused — needs two windows where Chrome's last-focused window is not the one the gesture came from

### Content Script Injection

**Files:** `extension-snapshot/content-script.spec.ts`, `extension-google/google-pages.spec.ts`

- [x] Google Docs: injects #dr-badge with .dr-link (titlebar badge)
- [x] Google Docs: idempotent — running twice produces one badge
- [x] Google Sheets: titlebar badge injected
- [x] Google Slides: titlebar badge injected
- [x] Google Drive list view: injects .dr-link into qualifying file rows
- [x] Google Drive list view: idempotent — no duplicates on re-run
- [x] Gmail inbox: injects .dr-link into [data-docurl] chips
- [x] Gmail inbox: idempotent — no duplicates on re-run
- [x] Gmail message view: injects .dr-gmail-bar above message iframe
- [x] Gmail message view: idempotent — one bar per message on re-run
- [x] Google Drive grid view: injects .dr-link into qualifying file gridcells, skipping folders; idempotent
- [x] Pages outside Google (a docreview page) get no badge or icons

### Titlebar Badge (Google Docs/Sheets/Slides)

**Files:** `extension-google/badge.spec.ts`, `extension-google/doc-tab.spec.ts`

- [x] Click badge opens doc in Docreview (navigates to comments page if tracked, add page if not)

### Access-Denied Pages

**Files:** `extension-google/google-pages.spec.ts`

- [x] "Add in Docreview" link appears above "Request access" button
- [x] The link carries the doc and a dated note for the Add page

### Google Drive Icons

**Files:** `extension-google/google-pages.spec.ts`, `extension-snapshot/content-script.spec.ts`

- [x] In a Drive file list, a file's icon opens that file in Docreview
- [x] Folders excluded
- [x] Files listed after moving to another Drive view, with no page load, get icons

### Gmail Integration

**Files:** `extension-google/gmail.spec.ts`, `extension-snapshot/content-script.spec.ts`

- [x] Attachment chips in inbox get Docreview icons (DOM snapshot only: the test accounts' inboxes have no emails with attachment chips)
- [ ] Clicking a chip's icon opens /open for the chip's doc, and chips rendered after moving around Gmail get icons too (no test: no emails with attachment chips to use)
- [x] Comment/suggestion notification emails get an "Open in Docreview" bar above each message, also after moving to the email inside Gmail
- [x] A notification email loaded directly (page reload) gets the bar too
- [ ] Sharing invitation emails get "Open in Docreview" link (no test: needs a sharing invitation in the test user's inbox, which the tests don't produce)
- [x] The bar's link opens the email's doc in Docreview, reading the doc URL from the email when clicked
- [x] After moving from one notification email to another about a different doc, with no page load, the link opens the second doc (Gmail changes content without reloading, so injection-time URLs go stale)

### Extension Thread Info Fetching

**Files:** `extension-google/doc-tab.spec.ts`, `extension-google/scratch-doc.spec.ts`, `extension-google/page-helper.spec.ts`, `extension-google/sheets-slides.spec.ts`, `extension-google/two-users.spec.ts`

- [x] After loading all comments, the page helper lists every comment of the doc (resolved ones too) and its open suggestions, with no missing IDs
- [x] `getComment(discoId)` / `getSuggestion(discoId)` each find their own kind only, and return null for an unknown ID
- [x] Thread info is available while a doc has exactly one open thread with its text
- [x] With a Sheet or Slides file open in a tab, the comments page gets a complete thread-info result from the extension on load, and a thread's own Refresh asks it for that thread
- [x] On a Doc, the comments page detects the extension but never asks it for thread info, on load, on Refresh or when loading a thread
- [x] The extension lists a commenter's threads from their own doc tab
- [ ] `getComment(discoId)` finds a comment or a suggestion in anchored view without opening pane
- [ ] `getComment(discoId)` opens pane and retries when the item is not in anchored view (resolved/unanchored)
- [x] `getCommentsAndSuggestions()` returns only `{ id, originalContentDeleted, tabName }` for comments and suggestions
- [ ] `getComments()` / `getSuggestions()` / `getCommentsAndSuggestions()` load all comments before returning
- [x] `getComment()` / `getSuggestion()` called with no ID return null — they must not fall through to the unfiltered list and return an arbitrary item
- [x] `findCommentByDiscoId(null)` returns null — must not match an item whose disco ID couldn't be extracted (`getDiscoId()` returns null for those, which compared equal)
- [ ] Items whose disco ID can't be extracted are dropped and counted in `missingIdCount` — never returned with a placeholder ID
- [ ] `fetchCommentsAndSuggestions()` retries in-page and recovers items whose disco ID wasn't extractable on the first pass (e.g. scrape run before the pane's click handlers are wired up)
- [ ] Partial scrape (`missingIdCount > 0`) auto-retries on a timer and recovers without a manual Refresh — including when the doc tab was already open (so `docReady` has already fired and won't fire again)
- [ ] Partial-scrape retries are bounded — a doc that never yields disco IDs stops retrying instead of looping forever
- [ ] Extension reload with a doc tab already open: the version guard replaces the stale `window.__docreviewDisco`, so methods added by the new build are available without reloading the tab
- [ ] Re-injecting a newer helper build calls the old `teardown()` — no duplicate comment-selection messages and no leaked polling interval afterwards
- [ ] Partial-scrape retry budget resets after a complete scrape (a later unrelated partial gets a fresh set of retries)
- [ ] A complete scrape disarms a retry armed by an earlier partial (no redundant extension round-trip fires afterwards)
- [ ] Gmail notification whose `disco=` value is malformed (not merely absent) doesn't write it to `googleCommentId` — the comment is skipped, the suggestion is skipped too
- [x] `loadAllComments()` short-circuits on subsequent calls after a successful settle, while items remain in the DOM
- [x] `loadAllComments()` opens a closed comments pane to load, and closes it again
- [ ] `loadAllComments()` returns full comment list on slow-loading docs (pane populates incrementally — no early close)
- [ ] `loadAllComments()` recovers on second call if first call timed out mid-load (partial DOM state must not be treated as complete)
- [x] `loadAllComments()` waits without closing when pane was already open
- [ ] `loadAllComments()` waits for the "Show all comments" button to appear before clicking (slow page loads)
- [ ] `loadAllComments()` detects zero-state on doc with no comments (returns quickly, no 5s timeout)
- [x] `loadAllComments()` returns for view-only doc (bounded by 5s deadline; doesn't hang)
- [x] A thread's deleted-text warning survives a refresh of that thread
- [ ] Refresh comment thread on comments/ page gets `originalContentDeleted` from extension

### Content Script Re-injection on Extension Reload
- [ ] After extension reload, content scripts are re-injected into existing Google Docs tabs (comment activity detection resumes without manual tab reload)
- [ ] After extension reload, bridge is re-injected into existing docreview tabs (ping/response and commentSynced notifications work without manual tab reload)
- [ ] Re-injection is idempotent: no duplicate icons or UI elements after re-inject
- [ ] Tabs in `loading` state are skipped (manifest handles them)
- [ ] Orphaned bridge suppresses "Extension context invalidated" errors (doesn't race with new bridge's responses)

### Tab Fallback for commentSynced Delivery
- [ ] When first docreview tab's bridge is stale, commentSynced is delivered to next available tab
- [ ] When all docreview tabs have stale bridges, warning is logged (no silent failure)

### Comment Activity Auto-Sync

**Files:** `extension-google/scratch-doc.spec.ts`, `extension-google/two-users.spec.ts`, `extension-google/sidebar-activity.spec.ts`, `extension-google/markdown.spec.ts`, `extension-google/suggestion-typing.spec.ts`

- [x] Resolving a comment in the Docs sidebar updates the open comments page and the database without a manual refresh
- [x] A commenter resolving the owner's comment in the Docs sidebar updates the commenter's comments page without a refresh, and the owner's on its next refresh
- [x] With a doc open as a commenter, the comments page gets a complete thread-info result from the extension
- [x] Accepting a suggestion in the Docs sidebar does the same
- [x] Detects: reply (Reply button and Ctrl+Enter), resolve
- [x] Detects: reply on a suggestion (Reply button and Ctrl+Enter)
- [x] Replies on two comments in quick succession are both recorded
- [ ] Detects: new comment
- [x] Detects: reject suggestion
- [x] Detects: a suggestion typed in Suggesting mode appears, follows more typing and erasing, and its row is deleted when its typing is erased or undone
- [x] Detects: erasing the text a deletion suggestion is on, in Editing mode, shows the suggestion rejected
- [x] Detects: a second suggestion with the same summary as an open one
- [x] Another user's new suggestion reaches the owner's docreview live from the owner's open doc; their new comment and reply reach it only on refresh
- [x] Detects: edit comment (via "..." > Edit > Save)
- [x] Detects: edit reply
- [x] Detects: delete comment thread (via "..." > Delete > confirm), delete reply
- [x] Delete fires on the confirm dialog button, not on the menu item (a cancelled dialog sends nothing)
- [ ] Delete or edit comment text, adding or removing @mentions - thread state updates
- [x] Syncs changes back to Docreview without manual refresh
- [x] Deleted comment: its row is removed from docreview and from the open comments page
- [ ] Deleted comment: server returns empty threads (no 502 / stack trace)
- [ ] Debounces rapid actions (1s cooldown, leading + trailing)
- [ ] Updates all open Docreview tabs via cross-tab broadcast
- [ ] Server uses hints for optimized sync (single-comment fetch when possible)
- [x] A reply in the Docs sidebar is picked up when the extension names the comment and docreview syncs that comment alone
- [x] On a Markdown file, a reply and a resolve in the Docs sidebar reach docreview without a refresh

### Comment Navigation (Docreview → Google Docs)

**Files:** `extension-google/doc-tab.spec.ts`, `extension-google/selection.spec.ts`, `extension-google/tab-reuse.spec.ts`

- [x] Clicking "Open" on comment selects it in the already-open Google Docs tab without a page reload or a new tab
- [x] Opens resolved comments pane if needed
- [ ] Closes resolved comments pane if not needed
- [x] First click opens new tab; subsequent clicks reuse same tab
- [ ] Falls back to page reload if navigation script fails
- [x] Doesn't trample diff/version-history views in Google Docs (from recent changes button or view activity menu) — opens another tab instead, again after that tab is closed, and uses the doc tab once its back arrow has closed the history view
- [ ] When the tracked tab is in diff view but another tab already has the doc open in non-diff view (e.g., user duplicated the diff tab via Chrome's Duplicate Tab), reuses that sibling tab instead of opening a third one
- [x] When the tracked tab navigates away to a different doc, the next Open creates a fresh tab instead of taking over the navigated-away tab
- [ ] The same when the tracked tab navigates to a non-Docs page
- [x] When tracked tab is closed, mapping is cleaned up so the next Open opens a new tab rather than targeting the stale tabId
- [ ] Open on a tab that is closing opens a new tab; a tab closed while the navigation runs is not replaced (no test: the timing of a closing tab can't be set up reliably)
- [ ] After the diff-view fallback creates an adjacent non-diff tab and the original diff tab is later closed, the next Open reuses the surviving non-diff tab (via URL scan) instead of opening another one
- [ ] Navigation works on doc with no comments (no error from loadAllComments)
- [ ] Navigation works on view-only doc (no hang from loadAllComments)

### Comment Selection Sync (bidirectional)

**Files:** `extension-google/selection.spec.ts`

- [x] Selecting comment in Google Docs highlights it in Docreview
- [x] Selecting comment in Docreview selects it in Google Docs (without focusing tab)

### URL Resolution
- [ ] Resolves shortened URLs (go/doc-name style) via background tab
- [ ] Uses browser cookies for authentication
- [ ] Returns resolved Google Docs URL

### Tab Reuse
- [x] Comments links reuse tabs via named window targets (dr-{docId})
- [x] Doc links carry their named window target (doc-{docId})
- [ ] A second click on a doc link reuses the Google Docs tab
- [x] Open on a thread reuses the doc tab it opened before
- [ ] Handles tabs opened outside web app's browsing context

### Link Context Menu
- [*] "Open in Docreview" appears on right-clicked Google Docs/Sheets/Slides links and Drive file links (`drive.google.com/file/d/...`, `drive.google.com/open?id=...`), over `http://` as well as `https://` (manual only — context menus are native browser UI, not testable via Playwright; use `testing/extension_link_tests.html`)
- [*] "Open in Docreview" appears on right-clicked shortener links (bit.ly, tinyurl.com, t.co)
- [*] "Open in Docreview" does NOT appear on non-matching links (plain URLs, Drive folders, Google Forms)
- [*] Clicking "Open in Docreview" opens the doc in Docreview via /open, in a new tab next to the link's tab

**Note:** Browser UI like context menus can't be tested automatically. Test manually with `testing/extension_link_tests.html`.

### Options Page

**Files:** `extension-live/options.spec.ts`

- [x] Options menu item opens as a full browser tab (not a popup/dialog)
- [ ] Server URL input defaults to 600px, grows with content
- [x] Reload page reverts edits to all fields.
- [x] Save button saves the changes.
- [x] Save button shows "Saved" confirmation briefly
- [x] Saved URL normalized to strip whitespace and trailing slashes, and display updates.
- [x] Unchecking Docs auto-unchecks comment sync
- [x] URL resolver toggle
- [x] Settings persist via chrome.storage.sync (syncs across Chrome devices)
- Saved settings reflected in extension behavior
  - [x] Docreview URL
  - [ ] Enable on Google Docs, Sheets, and Slides
  - [ ] Notify on comment activity
  - [ ] Enable on Google Drive
  - [ ] Enable on Gmail
  - [ ] Enable redirect-link resolver

---

## Multi-User Flows

**Files:** `app-multiuser/fixture-threads.spec.ts`, `app-multiuser/comment-roundtrip.spec.ts`, `app-multiuser/mentions.spec.ts`, `app-multiuser/access.spec.ts`

- [x] Two users, each with tracked docs: docs owned by User A appear with role=Author for A, role=Reviewer for B (if B tracks them)
- [x] User A comments on doc → appears in User B's inbox (if B tracks it)
- [x] User A resolves comment → User B sees it resolved after refresh
- [ ] User A shares doc with User B → B discovers it via Gmail scan with share notes
- [x] User A @mentions User B → comment goes to B's inbox with @Mentioned badge
- [ ] User A assigns comment to User B → appears with Assigned badge in B's view
- [x] User A replies to User B's archived comment → User B's comment unarchives
- [x] Doc ownership sets the default role when a doc is added by URL
- [ ] Doc ownership sets the default role on import through the Load dialog
- [x] User B loses access to doc → access state updates to NOT_FOUND or DENIED on next refresh (Drive answers 404 for a doc the user can no longer see)
- [x] User B regains access → auto-recovers to OK state

---

## Error Handling & Edge Cases

- [ ] Expired OAuth token: toast "Your Google session has expired. Please sign out and sign back in."
- [ ] Rate limiting / transient API errors: refresh can be retried, no data loss
- [ ] Document permanently deleted: marked NOT_FOUND, preserved in list with metadata
- [x] Document trashed: marked TRASHED, shown as in the trash, and back to OK when restored
- [ ] Partial refresh failure: summary shows error count, successful syncs still applied
- [ ] Offline mode: all Drive/Docs/Gmail API calls gracefully skipped with logged warnings
- [ ] View-only doc: comments page shows comments from Drive API (no extension data)
- [x] View-only doc: the extension's getCommentsAndSuggestions returns gracefully (no 5s hang)
- [ ] View-only doc: the extension's getComment returns gracefully (no 5s hang)
- [ ] Doc with no comments *that the user can comment on*: comments page shows the ordinary empty state ("No comments yet")
- [ ] View-only doc with genuinely no comments: shows "Comments not visible on this document.", not the ordinary empty state — the two are indistinguishable from Drive and this is the deliberate choice
- [x] View-only doc: comments page shows "Comments not visible on this document." (not "No comments")
- [ ] The same message for both Drive shapes: `comments.list` refused with a 403, and it succeeding with an empty list on a doc the user can't comment on
- [ ] Deleted/inaccessible doc (Drive 404): comments page shows "Comments not visible on this document." (not a load error)
- [x] Reply on a doc where comment access was revoked: shows the permission message, not a generic failure
- [ ] Extension suggestion sync: the cross-tab event is recognized as a suggestion (re-reads suggestion threads via /content, no Drive thread fetch for a disco ID Drive doesn't know)
- [ ] Reply that posts but can't be re-read: message says it was posted (so the user doesn't post twice) and the thread stays on screen
- [ ] Add by URL when Drive lookup fails transiently: shows an error instead of adding a doc titled "Unknown title"
- [ ] No-comment-permission doc: Gmail-sourced comments appear in the comment list with placeholder suggestion details
- [ ] Doc with no comments: extension fetches return empty results quickly (zero-state detection)

---

## Multi-Tab Documents (Google Docs with multiple tabs)

- [x] Threads in a child tab are synced
- [x] The extension's thread info names the tab of threads in a child tab, and Open on a child-tab comment switches to that tab

**Files:** `app-multiuser/tabs.spec.ts`, `app-multiuser/rich-doc.spec.ts`, `extension-google/tabs.spec.ts`

### Suggestions
- [x] Suggestions on non-first tabs are detected and synced
- [x] An inserted suggestion's text and type are correct in each tab, and the server labels the thread with its tab name
- [ ] Deleted and edited suggestion text and type are correct across tabs
- [ ] Resolved suggestions on non-first tabs are correctly marked resolved
- [x] Document text includes content from all tabs (for anchor matching)
- [ ] This all works on multi-level nested tabs too

### Comments
- [x] Comments on non-first tabs appear in comments list
- [x] Comment quoted text is correct for comments on non-first tabs
- [x] Reply/resolve works for comments on non-first tabs
- [x] The Open link of a comment on a non-first tab carries its `?disco=` ID
- [ ] This all works on multi-level nested tabs too

### Chrome Extension
- [x] Extension thread info gives the tab name of each comment and suggestion, on both tabs
- [ ] Extension comment activity sync works for actions on non-first tabs
- [x] Comment navigation (Docreview → Google Docs) works for comments on non-first tabs
- [x] A comment selected in the doc's second tab is highlighted in docreview
- [x] Going back to a first-tab comment moves the highlight
- [ ] This all works on multi-level nested tabs too
- [x] Refresh on the comments/ page syncs suggestions
- [ ] Refresh one suggestion from its thread on the comments/ page
- [ ] Opening a doc auto-fetches suggestions (in comments/ page) when doc's stream view is ready

---

## Sheets & Slides

**Files:** `app-multiuser/sheets-slides.spec.ts`, `extension-google/badge.spec.ts`

### Google Sheets
- [x] Adding a Google Sheet by URL works (validation, title)
- [x] Refresh syncs comments on Sheets
- [ ] Comments from multiple sheets appear in comments list
- [x] Reply/resolve works for Sheet comments
- [ ] Document text export includes content from all sheets
- [x] Sheet type icon displays correctly in doc list

### Google Slides
- [x] Adding a Google Slides presentation by URL works (validation, title)
- [x] Refresh syncs comments on Slides
- [ ] Comments from multiple slides appear in comments list
- [x] Reply/resolve works for Slides comments
- [ ] Document text export includes content from all slides
- [x] Slides type icon displays correctly in doc list

### Chrome Extension (Sheets & Slides)

**Files:** `extension-google/sheets-slides.spec.ts`, `extension-google/badge.spec.ts`

- [x] With a Sheet or a Slides file open, the comments page gets a complete thread-info result from the extension
- [ ] Resolve, edit and delete in a Sheet's or a Slides file's comment list reach docreview
- [x] Titlebar badge appears on Google Sheets and links to Docreview
- [x] Titlebar badge appears on Google Slides and links to Docreview
- [x] A reply in a Sheet's comment list reaches docreview without a refresh
- [x] A reply in a Slides file's comment list reaches docreview without a refresh
- [x] Open on a thread selects the comment in an open Sheet
- [x] Open on a thread selects the comment in an open Slides file

---

## Rendering & Hydration

**Files:** `app-offline/hydration.spec.ts`, `app-multiuser/browser-cache.spec.ts`

- [x] No React render errors when the client clock disagrees with the server's friendly-date formatting (e.g. SSR and hydration straddle midnight)
- [x] The page is hidden and then revealed by the title code (well before the 2 second fallback), and the list renders without titles when the metadata fetch fails
- [ ] The page body is hidden until cached titles render, and is revealed with no docs
- [ ] Client-side navigation to a doc page (after adding a doc from `/add`) renders titles from the localStorage cache

---

## Browser Cache & Performance

**Files:** `app-multiuser/browser-cache.spec.ts`

- [x] Document titles cached in localStorage: the next load doesn't ask for a cached title again
- [x] Clear cache menu option removes cached data
- [x] Cache entries older than 30 days are evicted on load
- [ ] An entry that is still in use is kept past 30 days (its time is renewed on use)
- [ ] Real-time progress updates stream to the browser during long operations (refresh, load, scan)
