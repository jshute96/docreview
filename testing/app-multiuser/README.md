# App Multi-User Tests

Tests that run docreview against real Google Docs as two Google accounts: an
**owner**, who owns the fixture docs, and a **reviewer**, who they are shared
with. The accounts are the first two entries in `testing/test_users.json`.

Tests change Google Docs in two ways and check the result in the other one:

- through the Drive and Docs APIs, acting as either user (`shared/google-docs-api.ts`);
- through the docreview UI, in a browser session for either user.

No test signs in to Google or opens the Google Docs editor.

## Prerequisites

1. Set up the test database: `testing/setup-test-db.sh`
2. Log in both users by hand, once. Google blocks sign-in from automated
   browsers, so this can't be scripted:

   ```bash
   testing/dev-test.sh                     # start the test server on port 3009
   testing/open-browser-live.sh            # log in as the first user
   testing/open-browser-live.sh --user 2   # log in as the second user
   ```

   The login stores a docreview session and Google OAuth tokens in the test
   database. Tests reuse both, so the browsers can be closed afterwards. Log
   in again when a test reports that a user has no valid session or Google
   account.
3. Create the fixture docs, once: `npx tsx testing/setup-fixtures.ts`

## Run

```bash
scripts/run-test.sh testing/app-multiuser/                             # whole suite
scripts/run-test.sh testing/app-multiuser/fixture-threads.spec.ts      # read-only: each thread's state
scripts/run-test.sh testing/app-multiuser/comments-page.spec.ts        # read-only: filters, bulk actions
scripts/run-test.sh testing/app-multiuser/synced-attributes.spec.ts    # read-only: stored and served fields
scripts/run-test.sh testing/app-multiuser/doc-list.spec.ts             # read-only: doc list row
scripts/run-test.sh testing/app-multiuser/doc-list-view.spec.ts        # doc list sorting, filters, search, row actions
scripts/run-test.sh testing/app-multiuser/doc-dialogs.spec.ts          # Edit, Edit All and Help dialogs
scripts/run-test.sh testing/app-multiuser/add-doc.spec.ts              # Add page, Add dialog, /open
scripts/run-test.sh testing/app-multiuser/load-dialog.spec.ts          # Load dialog: Drive scan and import
scripts/run-test.sh testing/app-multiuser/refresh-menu.spec.ts         # refresh actions in the doc list menu
scripts/run-test.sh testing/app-multiuser/signed-out.spec.ts           # no session: login redirects
scripts/run-test.sh testing/app-multiuser/browser-cache.spec.ts        # doc titles cached in the browser
scripts/run-test.sh testing/app-multiuser/cross-tab.spec.ts            # changes reaching another open tab
scripts/run-test.sh testing/app-multiuser/comments-detail.spec.ts      # read-only: header, views, thread panel
scripts/run-test.sh testing/app-multiuser/comments-misc.spec.ts        # count chips, Untrack, re-add, withdrawn suggestion
scripts/run-test.sh testing/app-multiuser/tabs.spec.ts                 # two-tab doc
scripts/run-test.sh testing/app-multiuser/rich-doc.spec.ts             # read-only: table and child tab
scripts/run-test.sh testing/app-multiuser/sheets-slides.spec.ts        # a Sheet and a Slides file
scripts/run-test.sh testing/app-multiuser/markdown.spec.ts             # read-only: comments on a Markdown file
scripts/run-test.sh testing/app-multiuser/suggestion-roundtrip.spec.ts # suggestion write tests
scripts/run-test.sh testing/app-multiuser/comment-roundtrip.spec.ts    # comment write tests
scripts/run-test.sh testing/app-multiuser/read-state.spec.ts           # read state, doc returning to Inbox
scripts/run-test.sh testing/app-multiuser/read-point.spec.ts           # unread counts, per-message read point, folds
scripts/run-test.sh testing/app-multiuser/smart-unarchive.spec.ts      # when an archived doc returns to the Inbox
scripts/run-test.sh testing/app-multiuser/mentions.spec.ts             # @-mentions
scripts/run-test.sh testing/app-multiuser/access.spec.ts               # lost access, trash and restore
scripts/run-test.sh testing/app-multiuser/suggestion-kinds.spec.ts     # deletion, replacement, formatting
scripts/run-test.sh testing/app-multiuser/thread-actions.spec.ts       # edit, delete, Reply & Archive, editor
scripts/run-test.sh testing/app-multiuser/thread-panel-more.spec.ts    # panel controls, links, a failed edit
scripts/run-test.sh testing/app-multiuser/deleted-replies.spec.ts      # read state when replies are deleted
scripts/run-test.sh testing/app-multiuser/comment-anchors.spec.ts      # Deleted badge from the Docs API, no extension
```

The suite is run on demand. It is not part of `pnpm test:e2e`.

## Fixture docs

`testing/setup-fixtures.ts` creates eight files in the owner's Drive and records
their IDs and thread states in `testing/fixtures.json` (gitignored). It creates
only the files that aren't recorded yet.

| Name | Shared with the reviewer as | Contents |
|------|-----------------------------|----------|
| `threads` | commenter | Comments and suggestions by both users in each state: open, replied to, resolved, accepted, rejected |
| `viewer` | viewer | One comment and one suggestion, which a viewer can't read |
| `scratch` | commenter | Nearly empty; write tests add and close their own comments and suggestions here |
| `tabs` | commenter | Two doc tabs, each with a comment by the owner and a suggestion by the reviewer |
| `sheet` | commenter | An empty Google Sheet with three comments: open, replied to, resolved |
| `slides` | commenter | An empty Slides file with the same three comments |
| `rich` | commenter | A comment and a suggestion inside a table, and the same in a child tab |
| `markdown` | commenter | A Markdown file (`text/markdown`, not a Google Doc); `extension-google/markdown.spec.ts` adds a resolved comment on each run |

To rebuild one, use `npx tsx testing/setup-fixtures.ts --recreate <name>`. The
old doc is moved to the owner's trash. The `scratch` doc gains closed comment
and suggestion threads on each run of the write tests, so recreate it now and
then. Some of those comments lost their text on purpose, so the scratch doc
always has threads with the Deleted badge, and its comments page shows the
Deleted filter. `app-live/comments.spec.ts` uses the `scratch` doc too. The write tests
on `sheet`, `slides` and `tabs` delete their comments, but Google keeps a record of
each deleted comment that every later sync reads, so recreate those three
after many runs.

Don't edit the fixture docs by hand. The read-only tests compare docreview with
the states recorded in `fixtures.json`.

## Keeping Google API use low

These tests use real accounts, so they are written to send little traffic:

- Fixture docs are reused. A test run creates no documents.
- Tests make a few API calls each, and `shared/google-docs-api.ts` leaves a gap
  between calls.
- Each user's pages may make at most 60 docreview API requests (most of them
  make docreview call Google) and 40 page loads per test, and may not load one
  page 8 times within 2 seconds. Past that, `fixtures.ts` closes the browser
  and fails the test, with the page's recent activity in the error. This guard
  exists because pages that kept reloading under the dev server have sent
  Google hundreds of calls a minute (see "Reload loops" in `../README.md`).
- The suite runs with one worker and no retries, and stops at the first failed
  test, so a test stopped by the request budget ends the run.

## Writing tests

`fixtures.ts` provides `owner` and `reviewer` fixtures. Each has a signed-in
docreview `page`, an `api` request context for docreview's own routes, and a
`google` client for the Docs and Drive helpers.

- `trackFresh(user, googleDocId)` removes the user's record of the doc and adds
  it again, so the next refresh is a first sync. Use it for read-only tests.
- `ensureTracked(user, googleDocId)` keeps an existing record.
- `openComments(user, docId)` opens the comments page, refreshes from Google and
  shows all threads.
- `threadRow(page, text)` finds a thread in the table by text it shows.
- `dbThread` and `dbSuggestion` read the user's comment row from the test database.

Write tests on the scratch doc use `shared/scratch.ts`: `suggestWord` and `addComment`
add a thread as either user, and `tidyScratchDoc(owner)` in an `afterEach`
closes whatever is still open and returns the doc to the owner's Inbox.
`addReply` and `deleteReply` post and remove a reply on a comment.

A comment or reply whose text has `+<email>` is stored by Google as a mention of
that user. Google may email the mentioned account, so `mentions.spec.ts`,
`deleted-replies.spec.ts` and `smart-unarchive.spec.ts` send the test accounts a
few notifications on each run.

`access.spec.ts` removes the reviewer's share of the scratch doc and puts it
back, before and after its test. If a run is killed in between, run that spec
again to restore the share. `thread-actions.spec.ts` gives the reviewer edit
access for one test and restores comment access afterwards. If a run is killed
during that test, run it or `access.spec.ts` again to restore the share.

`access.spec.ts` also moves the `slides` fixture file to the owner's trash and
takes it back out, before and after its test. If a run is killed during that
test, run `access.spec.ts` again before other specs or the extension suite:
they can't use the file while it is in the trash.

After a write through a Google API, use `refreshCommentsUntil` (or
`openCommentsUntil` when the page isn't open yet) when the next step depends on
docreview having synced it: the write isn't always visible to the next read.

Suggestions and anchored comments are made with `batchUpdate()` and the request
builders in `shared/google-docs-api.ts`. Pass `{ suggest: true }` to make the
edits in a batch as suggestions.

Three things to know about the Docs API:

- An insertion next to an open suggestion by the same author is merged into
  that suggestion, and no new suggestion is reported.
- Inserted suggestion text shifts the document indexes after it, so make
  multiple suggestions from the bottom of the doc up, or read the doc again.
- A read just after a post is edited or deleted can still return the old post
  for a second or two. Poll with a few spaced reads (`GOOGLE_POLL` in
  `shared/google-docs-api.ts`) when checking Google after such a write.

## Known failures

One test is marked `test.fixme`. It describes behavior that should work and
doesn't, with the details in a comment above it:

- `comment-roundtrip.spec.ts`: after a reply from docreview, the time Drive
  records for the user's last view of the doc often moves to about the time of
  the write, although docreview sets it back.
