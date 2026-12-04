Click any document in the list to open its details page. This shows the document's metadata and all its comment threads and suggestions.

## Header

The top of the page shows the document's metadata: title, role, status, star, labels, notes, owner, and modification dates. You can edit these from the menu (pencil icon) or toggle status and star directly.

The menu also provides:
- **Untrack this doc** -- Remove the document from Docreview entirely.
- **Delete & re-add** -- Remove and re-import the document for a fresh start.

## Show modes

Three buttons control which comments are visible:

- **Inbox** -- Only comment threads with Inbox status. This is your default working view.
- **Open** -- All unresolved comment threads regardless of status. Useful for seeing everything that's still active.
- **All** -- Every comment thread including archived and muted ones.

## Comment filters

Below the show mode buttons, badge filters let you narrow the list further. Each is a tri-state toggle (off / include / exclude):

- **Mine** -- Comments you started.
- **Replied** -- Comments you've replied to.
- **Assigned** -- Comments assigned to you (only shown if any exist).
- **@Mentioned** -- Comments where you were @mentioned (only shown if any exist).
- **Resolved** -- Filter by resolved/unresolved state.
- **Deleted** -- Comments whose original text was deleted from the document (they no longer appear in Google Docs). Only shown when at least one comment is in this state. On Sheets and Slides, this needs the browser extension and the file open in a tab.
- **Unread** -- Comments with messages you have not read yet (usually because someone else commented last).
- **Starred** -- Comment-level stars.
- **Suggestions** -- Tracked changes from Google Docs suggestion mode.

The number on each filter button is how many comments match it in the current show mode (Inbox, Open, or All), ignoring the other filters and search. For example, the number on **Unread** in Inbox tells you how many unread threads are left. The numbers on the show mode buttons are the total in each mode. Hover over a button to see its count with your current filters applied, and in the other show modes.

## Search

Type in the search box to filter comments by content. Search matches against comment text, reply text, and suggestion content. Matching text is highlighted in the results. Search supports regular expressions.

## Comment table

Each row shows:
- **Status badges** -- Star, Mine/Replied, Assigned/@Mentioned, Resolved, and Deleted indicators.
- **Preview** -- First line of the comment with the author name.
- **Created** -- When the thread was started.
- **Modified** -- When the last reply was added ("--" if no replies).
- **Unread** -- How much of the thread you haven't read, written as "unread / total":
    - **2 / 4** -- two of the thread's four messages are new to you.
    - **1 / 1** -- a comment with no replies that you haven't read.
    - **  / 4** -- you've read all four messages; the count is left blank.
    - *(blank)* -- a single message you've already read, where " / 1" would just be noise.

    The total counts the original comment as well as its replies. Replies that have
    been deleted don't appear in the thread and aren't counted here either, and
    deleting one never changes how much of the rest of the thread you've read.
    This column doesn't sort -- use the Unread filter above the table instead.

### Row highlighting

Like the document list, comment rows are highlighted for urgency:
- **Red background** -- Assigned to you, unresolved, and in Inbox.
- **Amber background** -- Unreplied @mention, unread, unresolved, and in Inbox.

## Expanding threads

Click a comment row to expand it and see the full thread. The expanded view shows:

- A grey **Resolved** bar across the top if the thread has been resolved. The reply that resolved or reopened it is marked **Resolved** or **Reopened** (for suggestions, **Accepted** or **Rejected**). When there is no such reply, such as a suggestion whose thread hasn't loaded, the last message is marked **(Resolved)** instead: the thread is known to be resolved, but not how.
- The original comment text with the quoted document text it refers to. For a comment on a Google Doc, the quote is the text as it is in the document now.
- Any links in the comment text are clickable and open in a new tab, so you don't lose your place in Docreview.
- All replies in chronological order. Unread messages have a blue bar on their left edge and a bold author name, and an "N unread" line separates them from the messages above that you've already read.
- If a thread has unread messages with a lot of already-read text before them, the middle of that read run is folded away so the new activity is what you land on. A grey **N hidden** button stands in for it -- click to show them. Clicking keeps the new messages where they are on screen and lets the older ones extend up the page, so you scroll up to read them; shift-click instead inserts them in place, pushing the new messages down. The first message and the last read message always stay visible, so you can see what the new replies are answering. A single read message in the middle is only folded if it's long (about eight lines or more) -- folding one short reply wouldn't gain you anything. Folding only happens as a thread opens: nothing you do to a thread that's already on screen -- marking a message read, replying, refreshing, searching -- will fold anything away under you. Marking a message unread inside the folded part shows the whole folded run again. Collapsing and re-opening the thread folds again, and searching shows everything so matches aren't hidden.
- Hover over any message to reveal a small blue **Mark read** or **Mark unread** button at the end of its author line, which moves the read/unread boundary to that message. It does the same job as the Mark read/unread button below the thread, but over a narrower range: on an unread message it marks that message and everything above it read; on a message you've already read it marks that message and everything below it unread. So using it on a first message you have already read marks the whole thread unread, and using it on a last message you have not read yet marks the whole thread read.
- A **reply textarea** -- type a response and press Enter (or click Send) to reply.
- A **Resolve/Reopen button** to change the thread's resolved state.
- A **menu button** next to your name on comments and replies you wrote, with **Edit** and **Delete**. Edit replaces the text with a box; Save writes the change to the document and the text only reappears once the save succeeds, so a failure leaves your text where you can fix it. Delete asks for confirmation first — deleting a reply removes just that reply, and deleting the first comment of a thread removes the whole thread, including everyone's replies. Both are permanent. The edit box works the same way as the reply box: you see and type plain text, and formatting like `**bold**` renders once saved.
- Status controls to move the thread between Inbox, Archived, and Muted.
- A link to **open the comment in Google Docs** (or Sheets/Slides), which navigates directly to the commented text.

Comments on Markdown files have no reply box, Resolve button or Edit menu: Google doesn't allow apps to change them. Reply, resolve or edit them in Google Docs.

All threads are pre-fetched when the page loads, so expanding a comment is instant.

If a thread can't be shown, the expanded view says why instead of the messages: "Couldn't load comments: Google authorization has expired." (sign out and back in, then Refresh), "Couldn't load comments from Google Drive." (a temporary failure -- try Refresh), "This comment no longer exists in Google Drive." (it was deleted), or "Comments not visible on this document." (the owner has restricted comment access).

## Suggestions

Suggestions (tracked changes) appear in the same table as comments. They show the proposed insertion, deletion, or edit text, or a description such as "Format: bold" for formatting changes. Accepted and rejected suggestions stay in the table as resolved, like resolved comments.

Expand a suggestion to see its discussion thread, then:

- **Reply** to it, or **Reply & Archive**.
- **Accept** or **Reject** it. If you've typed a reply, it's posted first. Accepting needs edit access to the document; you can reject if you can edit it or if it's your own suggestion. Without that access, the buttons are disabled.
- Edit or delete your own replies from the menu next to them. The suggestion itself can't be edited or deleted from Docreview.
- **Refresh** it to re-read its current state from Google Docs.

**Open** jumps to the suggestion in the document. The Mine, Replied, @Mentioned and Unread filters work for suggestions just as for comments, and you can archive, mute and star them too.

A suggestion Docreview has only seen through a Gmail notification so far is linked to the document when you expand it (or refresh it), and then replying, accepting and rejecting become available. On documents where Google won't show you the comment threads, suggestions show their text only.

Suggestions are only tracked for Google Docs. Markdown files from Drive get comments only.

## Bulk actions

The toolbar above the comment list provides bulk operations. All of them act on the comments
currently visible -- whatever your filters and search have left on screen -- not on the whole
document.

- **Expand unread** -- Opens all comment threads that have unread activity, folding away long runs of already-read messages inside them. Greyed out when everything visible is read.
- **Expand all** -- Opens every visible comment thread, all the way: no messages are folded away.
- **Collapse all** -- Closes all expanded threads.
- **Mark all read** -- Marks every visible thread as fully read. Greyed out when nothing visible is unread.
- **Archive all** -- Archives every visible comment that is still in the Inbox.

The menu button at the end of the toolbar holds the less-used bulk actions:

- **Archive all resolved** -- Archives only the visible Inbox comments that are marked Resolved.
- **Unarchive all** -- Moves every visible archived comment back to the Inbox.
- **Mark all unread** -- Marks every visible read thread as unread.

## Sort behavior

Comments are sorted by the column you select. When you interact with a single comment (reply, resolve, change status), the sort order is temporarily frozen to prevent the row from jumping to a new position. Click the Created or Modified header to re-sort; the other columns don't sort.
