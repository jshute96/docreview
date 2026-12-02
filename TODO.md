required cleanup:
* remove Redirect logging

P0:

P1:
* handle gmail notifications
  * requesting your review
* Rewrite help text content.  It's AI generated excepted the Getting Started page.
* cache comments in the local DB

Easy:
* scroll bars for lots of docs
* Button for search in Drive (from docs search box)
* load dialog is too tall, collapse the first section
* link URL includes filters, labels, etc.

* Cancel API requests and other work on tab close?

* keyboard shortcuts
* consider saving loaded comments

* permission request flows
  * auto-add a doc when I request permission to see it
  * record notes about where it came from, when I asked permission
  * built-in tag for PermissionPending, transition when I get permission
  * show pending permission requests somehow

* chrome extension
  * maybe: inline/popup docreview status - labels, etc.
  * cosmetic: icon placement in title is glitchy while the page is loading and things move around
  * cosmetic: in drive, omit docreview links for files of unsupported types
  * testing: automate the remaining `[manual]` cases in `testing/chrome-extension.md`.

* testing
  * UI testing working in offline mode - get more cases working, with live google apps, chrome extension
  * **Test cases**: See `testing/TODO.md` for tests to add in e2e tests.
  * maybe: snapshot database and/or simulated or recorded google APIs
  * maybe: demo version with some fake docs or a starting snapshot

* diffs
  * can we open the doc diff viewer
  * can we find a way to open diffs between timestamps we choose?

## cosmetic
* better visual for the cross-out filter buttons
* tooltip display for longer notes
* editable notes box inline on the comments page?
* rendering glitch when toggling filters makes scroll bar appear
* dialog boxes move around too much, because they resize but stay centered
* when the open/ link resolves links redirect-service links, it blocks loading the page until resolve is done. Maybe something should show up.

## gaps
* no way to get suggestions cheaply or incrementally
  * every sync reads the whole doc: body (for the text diff) plus all suggestion threads
* we can't get comments incrementally.  we always scan all of them.
* suggestions: the Docs API now has threads, replies, authors, status, accept/reject (see docs/suggestions.md). Remaining:
  * the suggestion itself (head post) can't be edited; withdrawing one (deleteSuggestion) isn't offered
  * deleted replies are dropped from suggestion threads (no tombstones), so a delete + new reply between syncs can hide the reply; posts have IDs and exact createTimes now, so an ID-based read boundary could fix this (schema change)
  * not yet verified: commenter/viewer behavior
  * `summaryText` is parsed for the suggestion type ("Add “x”", "Delete “x”", "Replace …"), which assumes English; if Google localizes it, every suggestion becomes OTHER (and existing rows flip to OTHER)
  * the extension is still the only source for "original content deleted" on suggestions
* comment anchors in the Drive API are immutable, from time of creation
  * on Docs, the Docs API's `commentAnchors` now tells us which comments lost their anchored text (see docs/comment-tracking.md); Sheets and Slides still can't tell
  * the quoted text is also immutable
    * on Docs, the thread now shows the anchor's current text, cut from the body with the ranges in `commentAnchors` (see docs/comment-tracking.md); Sheets, Slides and suggestions still show the snapshot
  * the quoted text doesn't pass through formatting, just plain text
    * nothing for images. for tables, seems to just give the top row.
    * we don't get clickable links in the view
* *the quoted text we display for comments on Sheets and Slides is always a snapshot from creation time*
* other locales / languages - some parsing code for emails, times and dates, etc, won't work right

## cleanup after the suggestion-threads transition
Code kept for the move to Docs API suggestion threads (see docs/suggestions.md), removable once
every doc has synced with it. Check first that no suggestion row is missing either ID:
`scripts/query_database.sh "SELECT count(*) FROM comments WHERE type = 'SUGGESTION' AND (google_comment_id IS NULL OR google_suggestion_id IS NULL)"`
The query also counts rows that legitimately lack `google_suggestion_id`: ones a Gmail notification inserted that the thread sync hasn't linked — on docs without comment access (the sync never sees their threads), or where the sync hasn't run since, or the suggestion was withdrawn before it did (a full sync then resolves the row but can't link it). Only rows missing `google_comment_id` (old `suggest.*`-only rows), and disco-only rows on docs whose suggestions are readable and were synced after the row was created, need this code.
* drop the deprecated `comments.suggestion_content_hash` column and its index (migration; needs schema review)
* `parseSuggestionThread`: drop the `deleted: true` tombstone path — the Docs API drops deleted replies instead, so slots = live replies for suggestions
* `getThreadInfoFromDoc` (bridge-to-extension.ts): drop the compatibility for extension builds before helper VERSION 5 that returned full suggestion objects
* `syncComments`: drop the "suggestion read had no thread list" guard; make `DocDataResult` say threads are present whenever `suggestionsUnavailable` is unset
* `updateExistingSuggestion`: drop the quiet first-link baseline for old `suggest.*`-only rows, and the accept/reject "catch-up" rule for rows older versions resolved without seeing the post (`resolvePostCatchUp`; once every doc has synced, a resolved row's posts are always already counted)
* `syncSuggestionThreads`: drop merging a `suggest.*`-only row with a disco-only row for the same suggestion
* `syncSuggestionThreads`: drop the "claimed row" (`unclaimed`) protection against rows mis-paired by the old content-hash merge

## consider later
* we fetch all comments with full reply text when opening the comments page
  * if there are a lot of comments, it might make sense to split that up
  * maybe just fetch the initial comments first
* add a screen for labeling new docs that appeared during a refresh?
* check and refine rules for detecting hasNewActivity on comment threads - reply count, change timestamp, etc.
* embedded pgvector index for semantic search on docs, titles, comments
* tabbed docs - capture and show which tab comments are on, allow filter by tab, etc. (Available via extension only, not in drive API)
* fix prisma-obscure so it's aware of tables, not just column names, and doesn't get confused
* for non-Gmail users - fetch email notifications from other email, maybe by IMAP

## low priority
* rename a label
* help for URLs: where to reference /add?doc=ID, etc.
* when the extension checks for redirect links, it briefly opens a tab to try loading the page.  There are alternative ways, but complicated and with caveats.
* the Docs API's `comments[]` (same documents.get call) could replace Drive comments.list for Docs; it has the same live threads and replies but drops deleted ones (no tombstones), so the slot-based read tracking would need to change first, as for suggestions

## wishlish for google APIs
* suggestions — mostly done as of the Docs API suggestion threads (documents.get commentsViewMode, batchUpdate accept/reject/reply)
  * ~~should be able to fetch them like comments, see replies, etc.~~ done
  * ~~should be able to reject and accept~~ done
  * ~~should use same AAAB... IDs as comments~~ done: headPost.postId is the disco ID
  * ~~should be able to link to a suggestion location with ?disco=ID links~~ done
  * ~~should see formatting suggestions somehow~~ done: summaryText ("Format: bold, font")
  * should be able to read changes incrementally, or one suggestion at a time
* comments
  * should be able to get current doc text (it only gives the original text)
  * should give current anchor location or unanchored state (it only has original location)
  * should have a way to get emoji reactions on comments
  * should have a way to set assigneeEmailAddress from the API
  * assignee is only reported if it's me. I can see if I was ever assigned, but can't tell if it was assigned to someone else after.
* comments on Markdown files (`text/markdown`), made in the Docs editor
  * should be visible to the Drive comments API: `comments.list` leaves them out, and `comments.get` returns 404 for their IDs
  * should be writable: Docs API `batchUpdate` rejects requests on a Markdown file ("The document must not be a Markdown file"; tried insertComment, addCommentReply and resolve), and Drive returns 404 for their IDs, so docreview shows these threads read-only
  * should keep tombstones for deleted replies (as Drive does), or allow `includeDeleted`: the Docs API leaves them out, which can move the stored read position
  * should be able to read one comment thread by ID, instead of the whole `comments[]` list
  * comments added through the Drive API should show in the Docs editor (they appear only in Drive's file preview)

## Possible V2 features
* build doc viewer and diff viewer, take over from doc's lame differ
* support markdown docs too, with the same workflow, with comments in code review tools
* plugin model so we can support other doc&comments backends
  * code reviews too?
* support other non-docs documents - any readable URL?  other drive files with comments?
