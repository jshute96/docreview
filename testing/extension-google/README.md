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
4. For `two-users.spec.ts` and one test each in `page-helper.spec.ts` and
   `google-pages.spec.ts`, start a second extension browser and sign in to
   Google in it as the second test user (the reviewer), once:

   ```bash
   testing/open-browser-with-extension.sh --user 2 https://docs.google.com
   ```

   Its profile is `.chrome-test-extension-profile-2/`. The second user must
   also be logged in to docreview on the test server. The other specs don't
   need this browser, but a run of the whole suite does.

   In a new profile, turn on Developer mode in `chrome://extensions`. Without
   it, Chromium soon disables the extension ("unsupported developer
   extension"), and the tests report that the extension ID is missing.

   To run a second browser alongside, for example from another checkout, set
   `EXT_CDP_PORT` (default 9231) for both the launch script and the test run.
   For the second user's browser, launch it with `EXT_CDP_PORT` set to its own
   port, and give the test run that port as `EXT_CDP_PORT_2` (default 9232).

## Run

```bash
scripts/run-test.sh testing/extension-google/
```

The suite is run on demand. It is not part of `pnpm test:e2e`.

The tests drive the tabs of the browser windows you started, and some of them
bring the Google Docs tab to the front. Don't use those windows for anything
else during a run.

Run the suite from one checkout at a time, the one the browsers were started
from. Every checkout attaches to the same ports, and the extension's ID depends
on the directory it was loaded from.

If setup hangs, or reports that no bridge script was registered or that the
options page did not load, look at
`chrome://extensions` in the window that failed: Chrome may have disabled the extension.
Closing the browser and starting it again with the launch script brings it
back, and keeps the Google login.

After many runs the browser gets slow: attaching to it takes 10 seconds or
more (the tests then report that no browser is listening), and tabs open late.
Close it and start it again with the launch script. The Google login stays.

`google-pages.spec.ts` removes the reviewer's share of the scratch doc and puts
it back, before and after its test. If a run is killed in between, run that
spec or `../app-multiuser/access.spec.ts` again to restore the share.

## Known failures

Two tests in `scratch-doc.spec.ts`, two in `sidebar-activity.spec.ts` and one
in `tabs.spec.ts` are marked `test.fixme`. Each describes behavior that should work and doesn't, with
the details in a comment above it:

- While a doc has exactly one open comment or suggestion with its text, the
  extension finds no IDs for any of the doc's comments, so docreview gets no
  thread state from it.
- After a suggestion is accepted in the Docs sidebar, the sync the extension
  triggers usually (about three runs in four) leaves the suggestion unresolved
  in docreview until the next refresh. A rejected suggestion fails the same
  way.
- With more than one open thread on the doc, a reply posted in the Docs sidebar
  is sometimes not picked up (about one run in three): docreview syncs that
  one comment before Drive returns the new reply, and nothing syncs again.
- On a doc with two tabs, going from a second-tab comment back to a first-tab
  comment selects it in the doc, but docreview doesn't always highlight its
  row. It failed whenever other tests had run first in the same browser.

One more thing was seen once and has no `fixme` test: in `tab-reuse.spec.ts`,
an Open click right after the doc's tab was closed did nothing. The test waits
1.5 seconds after closing the tab.

## What the fixtures do

`fixtures.ts` sets the browser up once per run:

- Attaches to the owner's browser on port 9231, and fails with instructions if
  it isn't running or isn't signed in to Google. A test that asks for the
  `reviewerBrowser` fixture gets the same setup for the second user's browser
  on port 9232, with that browser's own tabs, user and request budget.
- Checks that the extension's service worker answers a message the current
  code handles, and reloads the extension if it doesn't. A worker in this
  profile has been seen that answered `ping` but ignored
  `getCommentsAndSuggestions` until the extension was reloaded. The likely
  cause is a worker left over from an older copy of the code, but that wasn't
  confirmed.
- Doesn't reload otherwise. Chrome disables an extension that reloads itself
  many times in a short while, and a reload on every run got there quickly.
  After changing the extension's code, run once with `RELOAD_EXTENSION=1`, or
  restart the browser.
- If the extension is already pointed at the test server when a run starts, an
  earlier run died before restoring the setting. The fixture then reloads the
  extension and clears the setting at the end, which returns it to its default
  (`http://localhost:3000`). Set it again in the extension's options if this
  profile used another URL.
- Points the extension at the test server (port 3010) before any reload, waits
  until the extension has registered its bridge script for that URL, and puts
  the previous URL back at the end, also when setup fails part way.
- Signs the browser in to docreview with its user's session cookie from the
  test database.
- Reuses two open tabs, one for Google Docs (`docsPage`) and one for docreview
  (`appPage`), and leaves them open. Opening a tab over CDP raises the window.

Every test runs under the request budget in `shared/request-budget.ts`. A test
whose docreview tabs make more than 60 API requests or 40 page loads, or load
one page 8 times within 2 seconds, fails: the docreview tab is sent to a blank
page, further requests from the browser's tabs to the test server are blocked
until the test ends, and the run stops. Requests the extension's service worker
makes itself are not counted.

## Writing tests

- `openGoogleDoc(docsPage, googleDocId)` opens a doc and waits for the editor
  and the extension's badge. Google Docs never goes network-idle, so wait for
  specific elements.
- `activeCommentId(docsPage)` gives the comment selected in the Docs tab, and
  `docTabIsShown(session, googleDocId)` whether that tab is the one in front. A page's own
  `document.visibilityState` reads "visible" in every tab of an attached
  browser, so it can't tell which tab is in front.
- Clicks in the Docs comment sidebar need real mouse input with the Docs tab in
  front: call `docsPage.bringToFront()` first.
- `waitForDocScrape(docsPage)` waits until the extension's page helper can list
  the doc's comments with their IDs. Use it before an action that makes
  docreview ask the extension for thread state.
- Write tests use the scratch doc and the helpers in `../app-multiuser/scratch.ts`,
  with `tidyScratchDoc(owner)` in an `afterEach`. Set comments up through the
  Docs API and do only the action under test in the Docs editor.
- `recordConsole(page)` collects a page's console lines. The extension and
  docreview both log what they do (`[extension] ...` in the docreview tab,
  `[docreview] ...` in the Docs tab), which is often the only sign that a
  message arrived.
- The docreview page helpers in `shared/docreview-app.ts` work here too.
- `openGoogleFile(docsPage, kind, fileId)` opens a Sheet or a Slides file and
  waits for the badge.
- The extension reports only what its own user does in the Docs editor. A
  change another user makes reaches docreview on the next refresh. In a test
  with two users, check the extension of the user who acts.
- Tests share the browser and run in order (`mode: 'serial'`). Each test should
  put the tabs in the state it needs, so it also passes when run alone:
  `ensureGoogleDocOpen` when any state of the doc tab will do, `openGoogleDoc`
  to load the doc again when the test needs the comments pane closed or a known
  selection.
- State in the Docs tab outlives a run. For example a comment stays selected,
  and the tab logs a selection only when it changes. Check current state
  through the extension's page helpers (`window.__docreviewDisco`) rather than
  waiting for a log line that may not come.
- The Google Docs editor draws text on a canvas and ignores synthetic events in
  places. Prefer the Docs API helpers for changing the doc, and use the editor
  only for what the extension has to observe there.
