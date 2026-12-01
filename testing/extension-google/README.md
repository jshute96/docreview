# Extension Google Tests

Tests of the Chrome extension with a real Google Doc open: the extension's
content scripts in the Google Docs tab, its bridge in the docreview tab, and
the messages between them.

The tests don't launch a browser. Google rejects sign-in from a browser that
automation started, and drops the session of a signed-in profile that
automation launches. So the tests attach, over the Chrome DevTools Protocol
(CDP), to a browser you started and signed in to yourself.

## Prerequisites

1. Set up the test database: `testing/setup-test-db.sh`
2. Log the first test user in to docreview on the test server, and create the
   fixture docs (see `../app-multiuser/README.md`).
3. Start the extension browser and sign in to Google in it, once:

   ```bash
   testing/open-browser-with-extension.sh https://docs.google.com
   ```

   Sign in as the first test user (the owner of the fixture docs). The profile
   in `.chrome-test-extension-profile/` keeps the login, so later you only need
   to start the browser. Leave it running while the tests run.

   In a new profile, turn on Developer mode in `chrome://extensions`. Without
   it, Chromium soon disables the extension ("unsupported developer
   extension"), and the tests report that the extension ID is missing.

   To run a second browser alongside, for example from another checkout, set
   `EXT_CDP_PORT` (default 9231) for both the launch script and the test run.

## Run

```bash
scripts/run-test.sh testing/extension-google/
```

The suite is run on demand. It is not part of `pnpm test:e2e`.

The tests drive the tabs of the browser window you started, and one of them
makes the extension bring the Google Docs tab to the front. Don't use that
window for anything else during a run.

## What the fixtures do

`fixtures.ts` sets the browser up once per run:

- Attaches to the browser on port 9231, and fails with instructions if it isn't
  running or isn't signed in to Google.
- Reloads the extension, so the browser runs the code now in
  `src/chrome-extension/`. Before the reload was added, the extension's service
  worker in this profile answered `ping` but ignored `getComments` and
  `getCommentsAndSuggestions` until the extension was reloaded. The likely
  cause is a worker left over from an older copy of the code, but that wasn't
  confirmed.
- Points the extension at the test server (port 3010) before the reload, waits
  until the extension has registered its bridge script for that URL, and puts
  the previous URL back at the end, also when setup fails part way.
- Signs the browser in to docreview with the owner's session cookie from the
  test database.
- Reuses two open tabs, one for Google Docs (`docsPage`) and one for docreview
  (`appPage`), and leaves them open. Opening a tab over CDP raises the window.

Every test runs under the request budget in `shared/request-budget.ts`. A test
whose docreview tab makes more than 60 API requests fails: the tab is sent to a
blank page, further docreview API requests from the browser are blocked until
the test ends, and the run stops.

## Writing tests

- `openGoogleDoc(docsPage, googleDocId)` opens a doc and waits for the editor
  and the extension's badge. Google Docs never goes network-idle, so wait for
  specific elements.
- `recordConsole(page)` collects a page's console lines. The extension and
  docreview both log what they do (`[extension] ...` in the docreview tab,
  `[docreview] ...` in the Docs tab), which is often the only sign that a
  message arrived.
- The docreview page helpers in `shared/docreview-app.ts` work here too.
- Tests share the browser and run in order (`mode: 'serial'`). Each test should
  put the tabs in the state it needs (`ensureGoogleDocOpen`), so it also passes
  when run alone.
- State in the Docs tab outlives a run. For example a comment stays selected,
  and the tab logs a selection only when it changes. Check current state
  through the extension's page helpers (`window.__docreviewDisco`) rather than
  waiting for a log line that may not come.
- The Google Docs editor draws text on a canvas and ignores synthetic events in
  places. Prefer the Docs API helpers for changing the doc, and use the editor
  only for what the extension has to observe there.
