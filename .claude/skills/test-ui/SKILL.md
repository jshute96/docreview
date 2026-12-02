---
name: test-ui
description: >
  Interactive UI testing of the Docreview app via Playwright MCP browser tools.
  Use this skill whenever the user asks to interactively test the docreview UI,
  open the browser for testing, test comments or Google Docs integration,
  do end-to-end browser testing, or verify UI behavior after code changes.
  Also use it on your own initiative while developing a feature or a fix that
  changes user-facing behavior, to check that it works in the running app
  before reporting it as done. Also triggers on /test-ui.
---

# Interactive Docreview UI Testing

You are testing the Docreview app interactively using Playwright MCP browser tools. You interact with real production Google services (Docs, Drive, Gmail), so be careful and deliberate.

$ARGUMENTS

## When to Use This During Development

Use this skill without being asked while you build a user-facing feature or fix:

- Try the change in the running app as you go, and again when it is finished.
  Don't hand a feature to the user to test by hand when you can check it here.
- The only step that needs the user is a Google login when a test user's session
  has expired (see "Test Server and Login").
- Once the feature works, turn what you checked into an e2e test in `testing/`
  (see "E2E tests for new behavior" in `AGENTS.md`).
- Report what you checked, and anything you could not check and why.

## Safety Rules

These are production Google services. Every action you take (creating a doc, posting a comment, sending an email) is real and visible to other users.

- **Limit creation**: Prefer the `scratch` fixture doc. Create at most 1-2 new documents per test session unless the user explicitly asks for more. Same for comments — don't spam.
- **Watch request volume**: A docreview page that keeps reloading or refetching makes docreview call Google hundreds of times a minute. If a page looks stuck, close it and check `logs/` before doing anything else.
- **Don't loop**: If an action fails, report the error and stop. Do not retry the same action repeatedly.
- **Don't modify what you didn't create**: Don't edit or delete documents that existed before this session unless explicitly told to.
- **Don't share or email** unless explicitly asked. Don't modify document permissions.
- **Track what you create**: At the end, tell the user what documents/comments were created so they can clean up if needed.

## Updating This Skill

As you test interactively, you'll discover new actions, workarounds, or patterns that aren't documented here yet. When you learn something repeatable — a new UI action, a useful query, a Playwright trick, or a workflow sequence — add it to this skill file so it's available for future interactive testing and test scripts. Keep entries concise and follow the style of existing sections.

## Test Server and Login

Interactive testing uses the test server on port 3009, which runs against the
`docreview_test` database, not the dev server on port 3000.

1. Start it with `testing/dev-test.sh` (in the background) if nothing is listening on port 3009.
2. Check who is logged in: `scripts/query_test_database.sh "SELECT u.email, max(s.expires) FROM users u JOIN sessions s ON s.user_id = u.user_id GROUP BY 1"`.
3. If a test user has no unexpired session, ask the user to log in by hand. **Never
   script the Google sign-in and never read the passwords in `testing/test_users.json`.**
   Google rejects sign-in from automated browsers, and repeated attempts lock the
   account behind a verification prompt. The user logs in with:
   - `testing/open-browser-live.sh` for the first test user
   - `testing/open-browser-live.sh --user 2` for the second
   - `testing/open-browser-with-extension.sh [--user 2]` for the extension test browsers

   When you open a browser window for a login yourself, tell the user at once
   which window it is and which test user to sign in as in it (for example "the
   second test user, the reviewer"). Don't leave them to guess.
4. A manual login leaves a docreview session and Google OAuth tokens in the test
   database. With those you can work without a Google-signed-in browser:
   - **Docreview UI**: set the `authjs.session-token` cookie from the user's session
     (see `testing/shared/test-session.ts`), as the `testing/app-multiuser/` fixtures do.
   - **Google Docs changes**: use the Drive and Docs API helpers in
     `testing/shared/google-docs-api.ts` with `getTestAuthClient(email)`. They create
     and share docs, add anchored comments, make suggestions (`{ suggest: true }`),
     reply, resolve, accept, reject and withdraw. For Sheets and Slides they add,
     read and delete comments through the Drive API.

The Playwright MCP browsers are only signed in to Google if the user has logged in
inside them, so prefer the API helpers over the Google Docs editor for changing docs.

## Fixture Docs

`testing/setup-fixtures.ts` keeps seven reusable files (recorded in
`testing/fixtures.json`):

- `threads`: a Google Doc with threads in each state (read-only)
- `viewer`: a Google Doc shared view-only
- `scratch`: a Google Doc for write tests
- `tabs`: a Google Doc with two doc tabs
- `rich`: a Google Doc with threads in a table and in a child tab (read-only)
- `sheet` and `slides`: a Google Sheet and a Slides file with three comments each

Use the `scratch` doc for interactive writes instead of creating a new
document. See `testing/app-multiuser/README.md`.

## Allowed Sites

Only visit these domains:

| Site | URL | Purpose |
|------|-----|---------|
| Docreview | http://localhost:3009 | Test server — doc list at /docs, comments at /comments/{id} |
| Google Docs | https://docs.google.com | View/edit documents, manage comments |
| Google Drive | https://drive.google.com | File management, sharing |
| Gmail | https://mail.google.com | Check notification emails |
| New Doc | https://doc.new | Creates a new Google Doc |

## Google Docs Actions

These steps drive the Google Docs editor, so they need a browser the user has
signed in to Google by hand. Where an API helper can make the same change
(see Test Server and Login), use the helper instead.

### Create a document
1. Open a new browser tab.
2. Navigate to `https://doc.new` — creates an untitled Google Doc.
3. Click the "Rename" textbox in the title bar, clear it, type the title.
4. Click in the document body area (`page.mouse.click(400, 500)`), then type content.

Suggestion for doc contents:
* Pick a random animal. Name the doc "<animal> facts". Add a few short paragraphs with interesting facts about that animal.

### Add text to an existing document
1. Click in the document body (`page.mouse.click(400, 500)`) to focus the iframe.
2. Press Ctrl+End to move to the end of the document.
3. Press Enter for a new line, then type.

### Select text
- **A word**: Double-click on the word (`page.mouse.dblclick(x, y)`).
- **A range**: Click at the start position, then shift-click at the end.

### Add a comment
1. Select the text you want to comment on.
2. Press Ctrl+Alt+M to open the comment dialog.
3. Type your comment text.
4. Click the "Post Comment" or "Comment" button.

### Reply to a comment
1. Click the comment in the sidebar to select it.
2. Click the Reply combobox/field.
3. Type your reply.
4. Click "Reply to comment".

### Resolve a comment
Click the comment, then click "Mark as resolved and hide discussion".

## Docreview Actions (localhost:3009)

### Doc list page (/docs)

| Action | How |
|--------|-----|
| Refresh | Click the "Refresh" button in the header.  This refreshes the doc list to find newly created or updated docs. |
| Toggle Inbox filter | Click "Inbox" button in the Filters section — toggles between inbox-only and all docs |
| Open comments page | Click a doc title link (opens in new tab — switch to it) |
| Open doc in Google | Click "Open" link on a doc row |
| Find a Google Doc/Sheet/Slides | Look at the file type icon in each doc row to identify the type. Click "Open" on the desired row to open it in Google. Useful when you need a specific document type for testing. |

### Comments page (/comments/{id})

| Action | How |
|--------|-----|
| Refresh comments | Click "Refresh" button in the header |
| Expand a thread | Click the comment summary row (the row showing author and comment text) |
| Reply inline | In an expanded thread: click the "Reply..." textbox, type, click "Reply" button |
| Resolve | Click "Resolve" button in expanded thread |

## Drive Actions

- **Navigate**: Go to `https://drive.google.com`
- **Share a doc**: Open the doc in Google Docs, click the Share button

## Gmail Actions

- **Navigate**: Go to `https://mail.google.com`
- **Check notifications**: Look for sharing emails or comment notification emails in the inbox (from docs, drive, etc.)
- **View raw email**: Open the email, click the three-dots "More message options" button, then click "Show original". This opens the full raw message (headers + body) in a new tab.
- **Download an email**: Same three-dots menu, click "Download message". The `.eml` file saves to `.playwright-mcp/`. You can then read it with the Read tool to inspect the raw email content.
- **Save an example**: Copy downloaded files to `testing/examples/` with a descriptive name starting with the source, e.g. `gmail.invitation_to_edit.eml`, `gmail.comment_notification.eml`. These examples can be used later for testing parsers or processing logic.

## Multi-User Testing

To test interactions between users (sharing, commenting, notifications), open a second Playwright browser session. A second Playwright MCP server (`playwright2`) is configured in `.mcp.json` with a separate `--user-data-dir` so the two browsers have independent sessions.

### Setup

- **Browser 1** uses `mcp__playwright__browser_*` tools (the default Playwright MCP plugin).
- **Browser 2** uses `mcp__playwright2__browser_*` tools (configured in `.mcp.json`).
- Each browser maintains its own cookies, login state, and user data directory.
- Each browser needs a different test user. Give each one that user's docreview session cookie, or have the user log in by hand inside it (see Test Server and Login).

### Browser Identification

**Always** create a label tab as tab 0 when opening any browser (single or multi-user):

1. The browser opens with a blank first tab (or navigate to `about:blank`).
2. Set its title: `() => { document.title = 'Playwright N'; }` (where N is the browser number, 1 or 2).
3. Open subsequent tabs for actual work (docreview, Google Docs, Gmail, etc.).

The label tab stays open as tab 0 so the window is always identifiable.

### Workflow

1. Open both browsers, each with a different test user's session.
2. Perform actions in one browser (e.g., share a doc, add a comment) and observe the effect in the other (e.g., sharing email arrives, comment notification appears, docreview inbox updates).
3. Use the database to verify state from both users' perspectives by querying with each user's `user_id`.

### Tool Naming

When working with two browsers, be explicit about which browser you're using:
- `mcp__playwright__browser_snapshot` — takes a snapshot of browser 1
- `mcp__playwright2__browser_snapshot` — takes a snapshot of browser 2

All Playwright MCP tools have a `playwright2` equivalent. Use the right prefix for the right browser.

## Tab Management

The user uses these shorthand terms:
- **"docreview tab"** or **"docs tab"** = the main doc list page at `/docs`
- **"comments tab"** = a specific doc's comments page at `/comments/{id}`
- **"Google Docs tab"** = a `docs.google.com` tab

Use `browser_tabs` to list and select tabs. In multi-user testing, tab 0 is the label tab ("Playwrite N") — actual work happens in tab 1 and beyond. Keep the number of open tabs manageable — close tabs you no longer need.

## Playwright Tips

These are hard-won lessons from testing. Follow them to avoid common pitfalls.

**Google Docs iframe**: The document content lives inside an iframe. You cannot directly click elements in it via accessibility refs. Instead, click in the document area using coordinates (`page.mouse.click(400, 500)`) to transfer focus into the iframe, then use keyboard commands.

**Fast typing**: Use `page.keyboard.type('text')` without any `delay` option. Slow typing wastes time.

**Multi-step sequences**: Use `browser_run_code` when you need multiple actions with waits between them:
```javascript
async (page) => {
  await page.mouse.click(400, 500);
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+End');
  await page.waitForTimeout(200);
  await page.keyboard.press('Enter');
  await page.keyboard.type('Your text here');
}
```

**Verify visually**: Use `browser_take_screenshot` when accessibility snapshots don't show enough detail (e.g., confirming text appeared in Google Docs). Don't specify a `filename` — let screenshots go to the default `.playwright-mcp/` directory to avoid cluttering the project root.

**Sync Docreview**: After making changes in Google Docs (adding comments, editing text), they won't show up automatically in Docreview unless you do a Refresh in the docs tab, on a comments tab for a doc, or in an expanded comment thread.
For testing, we normally choose when to do these Refreshes manually so we can control and observe the state updates.

**Consent screens**: During Google login, you may encounter multiple consent/warning screens. Click "Continue" on each one — there can be 2-3 of them.

**Device pixels**: In the extension browser (attached over CDP), screenshots are
in device pixels. Divide screenshot coordinates by `devicePixelRatio` before
passing them to `page.mouse`.

**`page.evaluate` from tsx scripts**: tsx compiles named inner functions with a
`__name` helper that doesn't exist in the page, so the evaluate throws
`__name is not defined`. Pass the in-page code as a string instead.

**Markdown files in Docs**: The first edit or comment on a Markdown file opens a
"Markdown doesn't support some formatting" dialog that swallows keystrokes.
Click its OK before typing.

## Google Drive reload

Google Drive never reaches `networkidle` — `page.reload({ waitUntil: 'networkidle' })` will time out. Use `domcontentloaded` plus a `waitForTimeout`:

```javascript
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);
```

## Reading the Database

You can check local database state to verify that UI actions had the expected effect, or to understand the current state of docs and comments.

**IMPORTANT: Use `scripts/query_test_database.sh` for all database queries against the test server's database** (`scripts/query_database.sh` reads the dev database instead, with the same options). Both connect via a readonly PostgreSQL user (`docreview_ro`) so they cannot accidentally modify data, and do not require permission prompts.

### How to query

```bash
# Run a query
scripts/query_test_database.sh "SELECT count(*) FROM docs"

# Expanded display (one column per line)
scripts/query_test_database.sh -x "SELECT * FROM docs LIMIT 3"

# Dump table schemas
scripts/query_test_database.sh --schema           # all tables
scripts/query_test_database.sh --schema comments  # one table

# From a file
scripts/query_test_database.sh -f query.sql
```

### Filtering by test user

All app data is scoped to a `user_id`. Look the test users' IDs up in the test database (don't open `testing/test_users.json` for them, since it holds the passwords):

```bash
scripts/query_test_database.sh "SELECT user_id, email FROM users"
```

Always filter queries by `user_id` to see only the test user's data:

```bash
# List docs for the test user
scripts/query_test_database.sh "SELECT doc_id, title, status, role FROM docs WHERE user_id = '<user_id>'"

# List comments for a doc
scripts/query_test_database.sh "SELECT c.comment_id, c.google_comment_id, c.resolved, c.status, c.reply_count
FROM comments c JOIN docs d ON c.doc_id = d.doc_id
WHERE d.user_id = '<user_id>' AND d.title = 'Some Doc Title'"

# Check labels
scripts/query_test_database.sh "SELECT l.name, l.color FROM labels l WHERE l.user_id = '<user_id>'"
```

## Automated Playwright Tests

In addition to interactive testing, there are automated Playwright test suites in `testing/`. These run headless against the `docreview_test` database on port 3010.

```bash
# Run a specific test file (finds the right config automatically)
scripts/run-test.sh testing/app-offline/labels.spec.ts

# Run a whole suite
scripts/run-test.sh testing/app-offline/

# Run with visible browsers
scripts/run-test.sh testing/app-offline/labels-crosstab.spec.ts --headed

# Run all suites
pnpm test:e2e
```

Test suites live in subdirectories under `testing/` — see `testing/README.md` for details.

