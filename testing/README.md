# Playwright Test Suites

Automated UI and integration tests organized by what they test and what
infrastructure they need.

## Test suites

| Suite | Directory | What it tests | Infrastructure |
|-------|-----------|---------------|----------------|
| **App Offline** | `app-offline/` | Docreview UI in offline mode (no Google APIs) | Next.js on port 3010 + `docreview_test` DB |
| **App Live** | `app-live/` | Docreview with real Google OAuth and API access | Next.js on port 3010 + `docreview_test` DB + Google credentials |
| **Extension Snapshot** | `extension-snapshot/` | Content script DOM injection against saved Google page snapshots | Python HTTP server (auto-started) |
| **Extension Live** | `extension-live/` | Chrome extension interacting with running docreview | Next.js on port 3010 + `docreview_test` DB + extension loaded |
| **Extension Google** | `extension-google/` | Chrome extension with a real Google Doc open | Next.js on port 3010 + `docreview_test` DB + a running, Google-signed-in extension browser |
| **App Multi-User** | `app-multiuser/` | Two Google accounts commenting and suggesting on shared fixture docs | Next.js on port 3010 + `docreview_test` DB + manual login for two users + fixture docs |

## Quick start

```bash
# Run the fast snapshot tests (no database needed)
pnpm test:e2e:snapshot

# Set up the test database (one-time, or after schema changes)
testing/setup-test-db.sh

# Run offline app tests
pnpm test:e2e:app-offline

# Run all suites that are ready
pnpm test:e2e
```

## pnpm scripts

| Script | Runs |
|--------|------|
| `pnpm test:e2e` | All ready suites (snapshot + app-offline) |
| `pnpm test:e2e:snapshot` | Extension snapshot tests only |
| `pnpm test:e2e:app-offline` | App offline tests only |
| `pnpm test:e2e:extension-live` | Extension + app tests |
| `pnpm test:e2e:app-live` | App with Google login tests |
| `pnpm test:e2e:extension-google` | Extension tests against real Google Docs (see `extension-google/README.md`) |
| `pnpm test:e2e:app-multiuser` | Two-user tests against real Google Docs (see `app-multiuser/README.md`) |
| `pnpm dev:test-live` | Start dev server on port 3009, online mode (Google OAuth) |
| `pnpm dev:test-offline` | Start dev server on port 3009, offline mode (auto-login) |
| `pnpm test:open-browser` | Open an ephemeral Playwright browser (offline mode) |
| `pnpm test:open-browser-live` | Open a regular Chrome with saved profile (Google login survives across runs) |
| `pnpm test:open-browser-extension` | Open Chrome with extension loaded |

## Running individual tests

`scripts/run-test.sh` finds the right `playwright.config.ts` automatically:

```bash
# Run a specific test file
scripts/run-test.sh testing/app-offline/labels.spec.ts

# Run a whole suite directory
scripts/run-test.sh testing/app-offline/

# Run with visible browsers (default is headless)
scripts/run-test.sh testing/app-offline/labels.spec.ts --headed
```

Or pass the config explicitly:

```bash
pnpm exec playwright test --config testing/app-offline/playwright.config.ts testing/app-offline/labels.spec.ts
```

## Interactive testing

Start the test dev server on port 3009 and browse to it:

```bash
# Online mode (Google OAuth) — use your regular browser at http://localhost:3009
pnpm dev:test-live

# Offline mode (auto-login, no Google APIs)
pnpm dev:test-offline

# Offline mode, impersonate a specific user (by email from test_users.json)
pnpm dev:test-offline -- USER_EMAIL

# Open a Playwright browser (ephemeral — good for offline mode)
pnpm test:open-browser

# Open a regular Chrome with saved profile (Google login saved across runs)
pnpm test:open-browser-live

# The same for the second test user, in a separate Chrome profile
testing/open-browser-live.sh --user 2
```

The dev-test server uses port 3009 and its own build directory
(`.next-test-interactive/`) so it can run concurrently with the main dev
server (3000) and Playwright test servers (3010).

## Test database

Suites that test the real app use a separate `docreview_test` PostgreSQL
database on the same server, and run Next.js on port 3010 (instead of the
default 3000). This avoids interfering with a running development instance.

```bash
testing/setup-test-db.sh          # create DB and run migrations
testing/setup-test-db.sh --reset  # drop and recreate from scratch
testing/setup-test-db.sh --status # check current state
```

The test database URL is derived automatically from `DATABASE_URL` in `.env`
by replacing the database name with `docreview_test`.

## Shared files

| File | Purpose |
|------|---------|
| `shared/test-env.ts` | Test database URL, port, server command builder, and temp folder for launched browsers |
| `shared/test-db.ts` | Prisma client for test DB, used for DB assertions in tests |
| `shared/test-drive.ts` | Google OAuth client for a test user, using OAuth tokens from test DB |
| `shared/test-session.ts` | Docreview session cookie for a test user, from test DB |
| `shared/google-docs-api.ts` | Docs and Drive REST helpers: docs, comments, suggestions, replies |
| `shared/fixtures-file.ts` | Reader for the fixture docs recorded in `fixtures.json` |
| `shared/docreview-app.ts` | Docreview page and tracking helpers for the live suites |
| `shared/scratch.ts` | Setup and cleanup for write tests on the scratch fixture doc |
| `shared/fixture-comments.ts` | Cleanup of comments that tests add to fixture files |
| `shared/request-budget.ts` | Caps on docreview API requests and page loads per test, for the live suites |
| `setup-fixtures.ts` | Create the fixture files (Google Docs, a Sheet and a Slides file) for the two-user tests |
| `fixtures.json` | Fixture doc IDs and thread states (gitignored) |
| `setup-test-db.sh` | Create/migrate the test database |
| `test_users.json` | Test account credentials (gitignored) |
| `gmail_notifications/` | Sample Gmail notification emails for parser tests |

## Reload loops

A docreview page under the dev server can get stuck reloading itself, up to 70
times a second. Each load of a live page makes docreview call Google, so this
is the main risk to the test accounts' API quota.

- **Cause:** the dev server keeps a build cache on disk (in `.next-test/` for
  the test server). When that cache is stale, the server reports the page's
  entry chunks as changed on every load, and the page reloads to pick up the
  "change". Starting the same server without the cache stops the loop.
- **Fix:** the test servers run with `NEXT_NO_DEV_CACHE=1`, which turns the
  on-disk cache off in `next.config.ts`. `shared/test-env.ts` and
  `dev-test.sh` set it.
- **Guard:** the request budget (`shared/request-budget.ts`) stops a test whose
  pages load one page 8 times within 2 seconds, and blocks their further
  requests. Its error lists the page's console output and the dev server's
  messages. A loop shows as a `turbopack-message` of type `restart` before each
  `document request`.

## Directory structure

```
testing/
  README.md                        — this file
  TODO.md                          — list of test cases needing coverage
  setup-test-db.sh                 — test database setup
  setup-fixtures.ts                — create the fixture Google Docs
  fixtures.json                    — fixture doc IDs and thread states (gitignored)
  dev-test.sh                      — start dev server on port 3009 for interactive use
  open-browser-live.sh             — open regular Chrome with saved profile
  open-browser-with-extension.sh   — open Chrome with extension loaded
  test_users.json                  — test credentials (gitignored)
  shared/
    test-env.ts                    — shared config (DB URL, port, server command, browser temp folder)
    test-db.ts                     — Prisma client for test DB (with base64 encoding)
    test-drive.ts                  — Google OAuth client for live tests
    test-session.ts                — docreview session cookie for live tests
    google-docs-api.ts             — Docs and Drive REST helpers
    fixtures-file.ts               — reader for fixtures.json
    docreview-app.ts               — docreview page and tracking helpers
    scratch.ts                     — setup and cleanup for the scratch doc
    fixture-comments.ts            — cleanup of comments that tests add to fixture files
    request-budget.ts              — caps on docreview API requests and page loads per test
  extension-snapshot/
    playwright.config.ts           — static HTTP server on port 8889
    content-script.spec.ts         — DOM injection tests
    snapshots/                     — saved HTML snapshots (gitignored)
  app-offline/
    playwright.config.ts           — Next.js on port 3010, OFFLINE_MODE=true
    smoke.spec.ts                  — login, page load, auth redirect tests
    docs.spec.ts                   — doc list and individual doc page tests
    labels.spec.ts                 — label CRUD, reorder, color, delete, cancel
    labels-crosstab.spec.ts        — cross-tab label sync across all pages/dialogs
  extension-live/
    playwright.config.ts           — Next.js + Chrome extension loaded
    fixtures.ts                    — persistent context with extension + chrome API helpers
    toolbar.spec.ts                — toolbar icon click behavior tests
  app-live/
    playwright.config.ts           — Next.js with Google OAuth (setup + test projects)
    auth.setup.ts                  — reads session from test DB, saves auth state
    fixtures.ts                    — test object with the request budget
    login.spec.ts                  — bootstrap login + basic verification
    docs.spec.ts                   — doc list with real titles
    comments.spec.ts               — comment lifecycle on the scratch fixture doc: create, reply, resolve, reopen
  extension-google/
    README.md                      — how the tests attach to a signed-in browser
    playwright.config.ts           — Next.js in online mode; launches no browser
    fixtures.ts                    — attach over CDP, configure the extension
    badge.spec.ts                  — titlebar badge click opens the doc, Sheet or Slides file in docreview
    doc-tab.spec.ts                — badge, extension detection, thread info, comment navigation
    scratch-doc.spec.ts            — Deleted badge, auto-sync from the Docs sidebar
    selection.spec.ts              — selection sync both ways, navigation to a resolved comment
    tabs.spec.ts                   — tab names, navigation and selection on docs with more than one tab
    two-users.spec.ts              — both test users signed in, each in their own browser; one user's activity in the other's open doc
    page-helper.spec.ts            — the helper that reads comments out of the Docs page
    tab-reuse.spec.ts              — Open uses a new doc tab once, then the same one; leaves a version-history tab alone
    sidebar-activity.spec.ts       — replies, edits and deletes in the Docs sidebar reach docreview
    toolbar.spec.ts                — the toolbar button on a Doc, Sheet, Slides file and Drive list
    gmail.spec.ts                  — the Open in Docreview bar and the toolbar button in Gmail
    suggestion-typing.spec.ts      — suggestions typed, erased, undone and rejected in the Docs editor reach docreview
    sheets-slides.spec.ts          — thread info, Open navigation and a reply on a Sheet and a Slides file
    google-pages.spec.ts           — icons in Google Drive, link on the "You need access" page, nothing outside Google
    markdown.spec.ts               — a comment, reply and resolve in the Docs editor on a Markdown file reach docreview
  app-multiuser/
    README.md                      — how the two-user tests work
    playwright.config.ts           — Next.js in online mode, one worker, no retries
    fixtures.ts                    — owner and reviewer fixtures
    fixture-threads.spec.ts        — each user's view of the static fixture docs
    suggestion-roundtrip.spec.ts   — suggestions: accept, reject, replies, edit access, cross-tab
    comment-roundtrip.spec.ts      — comments: reply, resolve, return to Inbox
    read-state.spec.ts             — read state, archived doc returning to Inbox
    mentions.spec.ts               — @-mentions and muted threads
    access.spec.ts                 — reviewer loses and regains access; a file is trashed and restored
    comments-page.spec.ts          — show modes, filters, search, bulk actions
    doc-list.spec.ts               — doc list row: title, counts, archive
    doc-list-view.spec.ts          — doc list rows, sorting, filters, search, row actions, toolbar
    doc-dialogs.spec.ts            — Edit Document, Edit All and Help dialogs
    doc-list-state.ts              — a known doc list state, and doc list helpers, for the specs that use the list
    add-doc.spec.ts                — Add page, Add dialog and the /open link
    signed-out.spec.ts             — redirects to the login page, 401 from the API
    comments-detail.spec.ts        — comments page header, views, row contents, thread panel, bulk actions
    comments-misc.spec.ts          — count chips, row tint, Untrack and re-add, a withdrawn suggestion
    rich-doc.spec.ts               — threads inside a table and in a child tab
    comment-anchors.spec.ts        — Deleted badge, filter and warning from the Docs API, without the extension
    cross-tab.spec.ts              — changes in one tab reaching another tab
    comments-view.ts               — show-mode and filter helpers for the comments page specs
    read-point.spec.ts             — unread counts, per-message read point, folded read messages
    load-dialog.spec.ts            — Load dialog: scan Drive, pick files, import
    refresh-menu.spec.ts           — Refresh selected, Refresh from Drive, Full refresh
    synced-attributes.spec.ts      — stored and served fields of a doc and its threads
    smart-unarchive.spec.ts        — when an archived doc returns to the Inbox
    browser-cache.spec.ts          — doc titles cached in the browser, eviction, Clear cache
    thread-panel-more.spec.ts      — panel status controls, a suggestion's controls and author, links, a failed edit
    suggestion-kinds.spec.ts       — deletion, replacement and formatting suggestions
    thread-actions.spec.ts         — edit and delete my comment, Reply & Archive, accept as editor
    deleted-replies.spec.ts        — read state when replies are deleted
    tabs.spec.ts                   — threads in both tabs of a two-tab doc
    sheets-slides.spec.ts          — comments on a Sheet and a Slides file, type filters
    markdown.spec.ts               — comments on a Markdown file, read-only, without the extension
  gmail_notifications/
    README.md                      — notification testing guide
    *.eml / *.json                 — sample emails and parsed structures
```

## Test coverage TODO

[`TODO.md`](TODO.md) lists user-facing behaviors with their e2e coverage.

- A change to user-facing behavior comes with an e2e test in the same change,
  whenever that is practical. Check the item off and name the spec in the
  section's "Files:" line.
- Add an unchecked entry only for behavior that a test can't practically cover
  yet, with the reason.
- Grab unchecked items from the list when writing new tests.
