# Chrome Extension — Design & Implementation

See `src/chrome-extension/README.md` for user-facing documentation.

## Architecture

The extension has three main scripts that run in different contexts:

- **`content.js` + `content-comments.js`** — Content scripts injected into Google Docs, Drive, and Gmail pages. Run in Chrome's isolated content script world (shares the DOM but has a separate `window`). `content.js` injects Docreview icons into pages; `content-comments.js` detects comment activity and suggestions typed in Suggesting mode, relays selection changes, and sends doc-ready notifications on Google Docs.

- **`background.js` + helpers** — Service worker (Manifest V3), split across four files loaded via `importScripts`. Runs in the extension's background context, independent of any page. `background.js` handles the message router, toolbar clicks, context menus, and comment navigation. `background-injected.js` contains functions injected into page context (disco ID helpers, comment selection/navigation). `background-tabs.js` manages doc tab tracking. `background-comments.js` handles comment sync state and debounce. Communicates with content scripts via `chrome.runtime.onMessage` / `chrome.tabs.sendMessage`.

- **`bridge-to-docreview.js`** — Content script dynamically registered for Docreview app pages only. Bridges communication between the web app (page world) and the background worker (extension world) using `window.postMessage` ↔ `chrome.runtime.sendMessage`. Also relays unsolicited messages from the background worker to the page (e.g., `commentSynced` notifications).

Communication flow:

```
Google Docs page                    Docreview page
  content.js                          bridge-to-docreview.js ↔ bridge-to-extension.ts (React app)
       ↕ chrome.runtime messages            ↕ chrome.runtime messages + window.postMessage
                    background.js
                (service worker)
```

## Files

**`manifest.json`** — Manifest V3 configuration. Declares permissions (`storage`, `activeTab`, `contextMenus`, `scripting`, `tabs`), host permissions for Google domains and localhost, and registers the content script and service worker.

**`content.js`** — Runs on Google Docs, Drive, and Gmail pages. Uses MutationObservers to handle dynamically loaded content (Google Workspace apps load UI elements after the initial page load). The base URL comes from `chrome.storage.sync`.

- **Google Docs**: Injects a Docreview icon into the titlebar.
- **Google Drive**: Injects Docreview icons next to file type icons in list and grid views.
- **Gmail**: Injects icons into attachment chips and "Open in Docreview" links into Docs notification emails. The link resolves its target URL at click time rather than injection time (to handle Gmail's SPA navigation correctly).
- **Access-denied pages**: Injects an "Add in Docreview" link on Docs and Drive access-denied pages.

**`content-comments.js`** — Comment-specific content script logic for Google Docs pages. Detects comment activity (reply, resolve, edit, delete, accept/reject suggestion, new comment) via mouseup and keyboard listeners, and notifies the background worker to trigger a server-side comment sync. Watches the sidebar for suggestions created, changed or removed by typing in Suggesting mode (see "Suggestion edits" below). Relays comment selection changes from the MAIN world to the background worker. Also detects when the doc's `#docos-stream-view` appears and sends a `docReady` notification so the comments page of a Sheet or Slides file can auto-fetch the thread flags (orphaned state, tab name).

**`background.js`** — Service worker main file. Handles toolbar clicks, context menu actions, and messages from content scripts. Loads helper files via `importScripts`: `background-injected.js`, `background-comments.js`, `background-tabs.js`. Dynamically registers the `bridge-to-docreview.js` content script for the configured `baseUrl`.

Message handlers:
- `commentPre` — Injects `extractCommentIdFromPage` into the Google Docs tab to extract the disco ID from the listitem the user just acted on (while the element is still in the DOM). Stores the result keyed by tab ID for the subsequent `commentActivity` message.
- `suggestionEdit` — Syncs the doc's suggestions when the open suggestions in the Docs sidebar change (typing in Suggesting mode, or another user's suggestion arriving), with one sync in flight per doc (`queueSuggestionSync`; see "Suggestion edits" below).
- `commentActivity` — Debounces and triggers server-side comment sync via `POST /api/docs/sync-comments/[googleDocId]`, then notifies the first open Docreview tab via `chrome.tabs.sendMessage`. Picks up the pre-extracted `googleCommentId` from `commentPre` and passes `commentType` (`'comment'`/`'suggestion'`) so the server can skip irrelevant API calls and fetch only the affected comment.
- `ping` — Returns extension status and version.
- `resolveUrl` — Opens a background tab to follow redirects for shortened URLs.
- `cancelResolve` — Closes in-flight resolve tabs.
- `focusDocTab` — Focuses an existing Google Docs tab without creating a new one.
- `navigateToComment` — Tracks Google Docs tabs per document and injects navigation scripts via `executeScript` in MAIN world.
- `commentSelection` — Forwards comment selection/deselection events from Google Doc tabs to open Docreview tabs for cross-tab highlight sync.
- `docReady` — Forwards doc-ready notifications from Google Doc tabs to open Docreview tabs. Sent when the doc's `#docos-stream-view` is populated with listitems (debounced 250ms to let incremental population finish). The comments page uses this to auto-fetch the thread flags after a doc opens.
- `selectComment` — Selects a comment in a Google Doc tab (via injected script) without focusing the tab, triggered by clicking a comment thread in Docreview.
- `getComments` / `getComment(discoId)` — Extracts comment data from an open Google Docs tab by executing `getComments()` in MAIN world. Calls `loadAllComments()` first to ensure resolved/unanchored items are available. Returns status, author, isMine flag, body text/html, full reply threads, and `tabName` extracted from stream view items. Singular form tries without loading first, then retries after `loadAllComments()` if not found.
- `getSuggestions` — Extracts full suggestion data from an open Google Docs tab by executing `getSuggestions()` in MAIN world (after `loadAllComments()`). Not used by the web app, which reads suggestions from the Docs API; kept for debugging.
- `getComment(discoId)` — Minimal-use single-item lookup: finds a comment *or suggestion* by disco ID (tries without loading first, then after `loadAllComments()`). The web app reads only `originalContentDeleted` and `tabName` from it, and only for Sheets and Slides.
- `getCommentsAndSuggestions` — Combined fetch of the DOM-only thread state, `{ id, originalContentDeleted, tabName }`, for every comment and every suggestion. Calls `loadAllComments()` first. Used by the comments page for Sheets and Slides only, on load, on `docReady`, and after Refresh. For Docs and Markdown files the Docs API supplies the same two fields for comments and suggestions (see "Comment anchors" in `comment-tracking.md` and "Location and deleted content" in `suggestions.md`), so their pages don't ask the extension. Also returns `missingIdCount` — a count of list items dropped because their disco ID couldn't be extracted. Uses the async `fetchCommentsAndSuggestions()`, which retries in-page (3 attempts, 200ms apart, bounded by a deadline that keeps the round-trip inside the bridge's 8s timeout) before reporting; a non-zero count means the scrape is partial and the caller should re-fetch. Items are never given a placeholder ID — see `comment-tracking.md`.
- `openDocInDocreview` — Opens a doc from Gmail in Docreview, using `chrome.scripting.executeScript` with `allFrames: true` to search all frames (including sandboxed AMP iframes). Matches Docs/Sheets/Slides links and `drive.google.com/file/d/` links (how notifications link to Markdown files). Drive file links are only used when no Docs/Sheets/Slides link is found, so unrelated Drive attachments in a Docs notification don't cause a "multiple documents" alert.

The toolbar click also accepts Drive file preview pages (`drive.google.com/file/d/ID/view`), which is where Drive opens Markdown files. Those tabs aren't tracked as doc tabs, since in-page comment navigation needs the Docs editor.

Context menus:
- Toolbar icon right-click (`contexts: ['action']`): "Open Docreview" and "Open Add Document".
- Link right-click (`contexts: ['link']`): "Open in Docreview" appears on links matching Google Docs/Sheets/Slides/Drive URLs and public shortener URLs (bit.ly, tinyurl.com, t.co). Patterns use `*://` to match both http and https. Additional shortener hosts from the user's `resolveHosts` setting are added dynamically via `rebuildLinkContextMenu()`, which re-registers the menu item whenever `resolveHosts` or `enableResolve` changes.

**`background-injected.js`** — Functions injected into page context via `chrome.scripting.executeScript`. Includes disco ID discovery/extraction (`injectDiscoIdHelpers`), comment selection (`selectCommentInPage`), comment navigation (`navigateToCommentInPage`), comment ID extraction (`extractCommentIdFromPage`), and Gmail doc URL extraction (`findDocUrlsInFramesFunc`).

**Helper versioning.** `injectDiscoIdHelpers` installs `window.__docreviewDisco` on the Google Docs page and is injected before every MAIN-world call (nine sites in `background.js`). It carries a `VERSION` constant and re-installs when the page's copy is *older* (`>=`, not `===` — with an unpacked dev build and a packed build both loaded, a strict check would make each tear the other down on every call). This matters because a doc tab that was open when the extension reloaded keeps the object the *previous* build put there — a plain "already injected?" check would preserve it forever, so any method added by a newer build would be missing at every call site until the tab was reloaded. **Bump `VERSION` whenever the shape of `window.__docreviewDisco` changes** (methods added, renamed, or re-signatured), or when the behavior of a helper installed by `injectDiscoIdHelpers` changes in a way already-open tabs shouldn't keep the old version of — the early return means an unbumped fix never reaches them. That covers the `window.*` console helpers (`getComment`, `getSuggestion`, `listComments`, …) as well, since they're assigned below the same early return. It isn't free — each open tab pays a teardown + reinstall on its next MAIN-world call, re-discovering the disco ID path and clearing `_loadedSuccessfully` so the next `loadAllComments()` re-opens the pane instead of short-circuiting — so it's a judgment call, not a reflex for cosmetic tweaks. Re-installing calls the old copy's `teardown()` first to disconnect its MutationObservers and clear its polling intervals, so the two builds don't run in parallel. `teardown()` covers the long-lived work only; the short-lived timers inside `loadAllComments` / `waitForSelector` / `waitForPaneSettle` are self-bounded (≤5s) and left alone, except that a `tornDown` flag stops an orphaned in-flight `loadAllComments` from calling `closeCommentsPane()` and yanking the pane out from under the new build's scrape. Builds older than VERSION 2 have no `teardown()`; upgrading from one leaves a single orphaned observer set and interval in already-open tabs, which clears on the next tab reload.

Shared item iteration lives in `iterateItems()`, which dedupes list items by disco ID and returns `{ entries, missing }`. Items whose disco ID can't be extracted are dropped and counted, never assigned a placeholder — a fabricated ID can't match anything downstream but does block the row from being repaired later (see `comment-tracking.md`). `getComments()` / `getSuggestions()` are the exposed entry points and return plain arrays (the shape the console helpers and singular `getComment()` / `getSuggestion()` want); the internal `getCommentsRaw()` / `getSuggestionsRaw()` carry the count and aren't on `window.__docreviewDisco`.

**`background-tabs.js`** — Doc tab tracking. Maps docId → tabId in `chrome.storage.session` to survive MV3 service worker restarts. Provides `findDocTab()`, `setDocTab()`, `setDocTabName()`, and cleanup listeners for tab removal/navigation. Also provides `createTabNextTo()` / `createTabInWindowOf()` — see [New tab placement](#new-tab-placement).

**`background-comments.js`** — Comment sync state. Manages pre-extracted comment IDs (`pendingCommentIds`) and debounced comment sync (`fireCommentSync`, `commentSyncTimers`). `notifyDocreviewTabs` sends the `commentSynced` message to the first available docreview tab, trying each tab in order until one accepts — if the first tab's bridge content script is orphaned (extension was reloaded), it falls back to the next tab. Logs elapsed time for each sync fetch.

**`bridge-to-docreview.js`** — Content script dynamically registered for Docreview app pages.

- Relays `window.postMessage` calls from the web app to the background worker via `chrome.runtime.sendMessage`, and posts responses back.
- Handles unsolicited messages from the background worker (e.g., `commentSynced` after a server-side comment sync, `commentSelection` for cross-tab highlight sync, `docReady` when a doc's stream view appears) and relays them to the page.
- Each page instance generates a unique `pageId` to scope cancellation.
- Runs in Chrome's isolated content script world; communication with the page is via `postMessage` only.

**`options.html` + `options.js`** — Settings page for configuring the Docreview server URL and feature toggles (Google Docs/Drive/Gmail integration, comment activity notifications, redirect-link resolver), stored in `chrome.storage.sync`. The "Enable on Google Docs" toggle controls both content script injection and comment navigation — the setting is included in the ping response so the web app knows whether to use in-page navigation or fall back to page reloads. The "Notify on comment activity" sub-toggle controls comment activity auto-sync and is only selectable when "Enable on Google Docs" is on.

**`defaults.js`** — Shared default configuration (base URL, feature toggles) loaded by all other scripts.

**`icons/`** — 16/48/128px PNGs converted from `public/docreview.svg`. If the source SVG changes, regenerate with:
```bash
for size in 16 48 128; do
  convert -background none -resize ${size}x${size} public/docreview.svg src/chrome-extension/icons/icon${size}.png
done
```

## Docreview app integration

The extension is automatically detected by the Docreview web app via a ping/response handshake over `window.postMessage`. The `bridge-to-docreview.js` content script is dynamically registered for the configured `baseUrl` and relays messages between the web page and the background worker. Each page instance gets a unique `pageId` so that cancellation of in-flight resolves is scoped per tab.

**Note:** The `http://localhost/*` entry in `host_permissions` is required for the dynamic content script registration to work in development. For non-localhost deployments, add the production URL to `host_permissions` in `manifest.json`.

## Tab reuse

When navigating between Docreview and Google Docs, links reuse existing tabs instead of opening new ones. This keeps the user to one Docreview comments tab and one Google Docs tab per document, while still allowing middle-click to force a new tab.

### Two tab-tracking systems

Tab reuse relies on two independent mechanisms that cooperate:

1. **Named window targets** (`src/lib/tab-targets.ts`): The web app uses `<a target="dr-{googleDocId}">` for Docreview comments links and `<a target="doc-{googleDocId}">` for Google Docs links. The browser reuses an existing tab with the same `window.name`. This works for Docreview-to-Docreview links (same origin) and for Google Docs tabs that the web app originally opened (same browsing context group).

2. **Extension tab tracking** (`background.js`): The extension maintains a `docTabMap` (docId -> tabId) in `chrome.storage.session`, and also searches open `docs.google.com` tabs by URL. This is needed because `chrome.tabs.create()` opens tabs outside the web app's browsing context group, so named targets from the web app can't find them.

### Why both are needed

Named targets only find tabs within the same **browsing context group** — windows that have an opener/opened relationship. When the web app opens a Google Doc via `<a target="doc-{id}">`, it's in the group and can be found later by name. But when the extension opens a Google Doc via `chrome.tabs.create()` (e.g., from clicking "Open" on a comment), that tab is outside the group. The web app's `<a target="doc-{id}">` won't find it and would open a duplicate.

The extension bridges this gap via `focusDocTab`: the web app asks the extension "do you know about a tab for this doc?" before falling through to the named target link. The shared helper `findDocTab()` in background.js checks both `docTabMap` and a URL-based search across all `docs.google.com` tabs.

### How it works by scenario

**Docreview comments links** (doc list title, add dialog, bulk edit): Use `commentsTarget(googleDocId)` -> `dr-{id}`. Pure named targets, no extension involvement. Clicking the same doc from different pages reuses the same comments tab.

**Opening Google Docs (no extension)**: Use `docTarget(googleDocId)` -> `doc-{id}`. The `<a target>` link handles tab reuse natively.

**Opening Google Docs (extension available)**: The `handleOpenDocClick()` helper in `bridge-to-extension.ts` intercepts the click, asks the extension to `focusDocTab`, and only falls through to `window.open` with the named target if no tab was found. This handles both directions:
- Doc list opens first, then comments page "Open" -> extension's `findDocTab` finds the tab by URL
- Comments page opens first (via extension), then doc list "Open" -> extension's `focusDocTab` finds it in `docTabMap`

**Comment navigation** (clicking "Open" on a specific comment): The extension's `navigateToComment` finds the tab via `findDocTab`, focuses it, and injects a script to scroll to the comment without reloading. If no tab exists, it creates one with a `?disco=` URL for initial scroll. The same happens when the tracked tab turns out to be gone before the navigation script starts (a tab that was closing when the click came). A tab closed while the script runs is not replaced. If the tracked tab is in a diff/version history view (detected by the visibility of `.docs-revisions-chromecover-content`), it first looks for another open tab for the same doc that isn't in diff view (via `findAllDocTabs`) — e.g., one the user got by duplicating the diff tab — and reuses it if found. Only if no non-diff sibling exists does it open a new adjacent tab instead of disrupting the diff view. If that sibling/new tab is later closed, the next navigation rediscovers the diff-view tab via URL search and repeats the search/create flow.

### window.name synchronization

The extension sets `window.name = 'doc-{id}'` on Google Docs tabs it tracks (via `setDocTabName`), so that future named-target links from the web app can find them. This is called from `focusDocTab`, `trackDocTab`, `navigateToComment` (new tabs), and the toolbar click handler. The `if (!window.name)` guard avoids overwriting names set by the web app's `<a target>`.

### New tab placement

Every tab the extension opens goes through `createTabNextTo(url, nearTab, options)`
in `background-tabs.js`, which sets both `index` and `windowId` from a tab we
already know about. `createTabInWindowOf()` is the same thing minus the `index`,
for tabs the user didn't ask for.

`chrome.tabs.create()` with an `index` but no `windowId` puts the tab in
Chrome's *current window*. From a service worker there is no current window, so
that resolves to Chrome's last-focused-window bookkeeping (maintained from
`windows.onFocusChanged`) — which is not "the window the user's gesture came
from". With several windows open, especially across virtual desktops where the
window manager may not deliver the focus changes Chrome expects, it can name a
window the user left earlier, and the click doesn't correct it. The new tab then
appears at an arbitrary index in a window the user isn't looking at, so the
action looks like it did nothing.

The reference tab is always something concrete:

- toolbar click — the `tab` argument `chrome.action.onClicked` hands us;
- Gmail open — the Gmail tab itself, fetched with `chrome.tabs.get` (this path
  is also reachable from the content script's `openDocInDocreview` message, not
  only from a toolbar click);
- context menu items — the `tab` argument `chrome.contextMenus.onClicked` hands
  us, rather than an active-tab query. That argument is optional, so an
  active-tab query remains as a fallback for the case where Chrome doesn't
  supply one;
- `navigateToComment` — `sender.tab`, the Docreview tab that asked, or the
  tracked doc tab when stepping around a diff view;
- `resolveUrlViaTab`'s throwaway background tab — `sender.tab`, window only.

`nearTab` may be missing (no gesture or sender tab), in which case Chrome's
default placement is all there is. Naming a `windowId` also means the create can
fail if that window has closed in the meantime; `createTabNextTo` catches that
and retries with default placement, so the user's action still happens.

### Key files

| File | Role |
|------|------|
| `src/lib/tab-targets.ts` | Named target helpers: `commentsTarget()`, `docTarget()`, `openCommentsPage()`, `openDocPage()` |
| `src/lib/bridge-to-extension.ts` | `focusDocTab()`, `handleOpenDocClick()`, `navigateToComment()`, `selectCommentInDoc()`, `setCommentSelectionHandler()` |
| `src/chrome-extension/background.js` | Message handler, `navigateToComment()`, `focusDocTab` handler, `selectComment` handler |
| `src/chrome-extension/background-tabs.js` | `findDocTab()`, `findAllDocTabs()`, `setDocTab()`, `setDocTabName()`, `createTabNextTo()`, `createTabInWindowOf()` |
| `src/chrome-extension/background-injected.js` | `navigateToCommentInPage()`, `selectCommentInPage()`, `injectDiscoIdHelpers()` |

## Comment navigation implementation

Comment navigation works across Google Docs, Sheets, and Slides — they all run on `docs.google.com` and share the same Closure Library component tree and comment DOM structure.

The injected navigation script (`navigateToCommentInPage`) handles several complications:

- **Disco ID discovery**: Comment disco IDs are stored deep in Google's Closure Library component tree under minified property names that change between releases. Instead of hardcoding these names, the script discovers the correct path dynamically by walking the tree and looking for `AAA[A-Z]...` or `doco....`-pattern ID strings (older IDs use `AAA[A-Z]` where the 4th char is a counter; newer IDs use `doco.<base64url>`). With 2+ comments, it diffs two items to find paths that differ (per-item ID) vs paths through array indices (shared model). With 1 comment, it finds the shortest non-array path. The discovered path is used for all items within a single navigation call.
- **Anchored comments** (open, with margin highlights): Navigates and closes the comments pane for a clean view.
- **Non-anchored comments** (resolved, unanchored): Opens the comments pane so the comment is visible, then navigates.
- **Suggestions without a disco ID**: Focuses the existing tab without scrolling.
- **Document tab switches**: Clicking a comment on a different document tab rebuilds the stream view DOM. The script clicks once to navigate, waits 300ms for the DOM to settle, then re-finds and clicks again to ensure selection.
- **Fallback**: If the comment can't be found in the component tree (e.g. Google changed their code), falls back to a page reload with `?disco=` in the URL.

See `docs/notes-on-comment-navigation.md` for detailed research notes on the Google Docs DOM structure and the complications encountered during implementation.

## Comment activity auto-sync

When the user acts on a comment in Google Docs (reply, resolve, edit, delete, accept/reject suggestion, new comment), the extension automatically syncs the change back to Docreview's database without requiring a manual Refresh.

### Detection (content-comments.js)

The content script uses two event listeners in capture phase: `mousedown` to extract the disco ID (while the element is still in the DOM), and `mouseup` to detect the action type and trigger sync. Google's Closure Library handles these buttons on `mousedown`/`mouseup`, not `click` — the `click` event never fires. Detected buttons:
- `[aria-label="Reply to comment"]` / `[aria-label="Post Comment"]` — Reply or Comment submit button (checked for `jfk-button-disabled` to avoid false positives)
- `[aria-label="Mark as resolved and hide discussion"]` — Resolve button
- `[aria-label="Accept suggestion"]` / `[aria-label="Reject suggestion"]` — Suggestion actions
- Delete confirm button — the "..." > Delete menuitem opens a confirmation dialog ("Delete this comment thread?" or "Delete this comment?"); detection fires on the Delete button inside that `[role="dialog"]`, not the menuitem. The dialog text distinguishes thread delete (`'delete'`) from reply delete (`'delete reply'`).
- `[aria-label="Save changes"]` — Save button after editing a comment/reply via "..." > Edit (checked for `jfk-button-disabled`). Uses the `docos-replyview-first` CSS class to distinguish top-level comment (`'edit'`) from reply (`'edit reply'`).

Also catches `Ctrl+Enter` / `Cmd+Enter` inside `.docos-input-textarea` (keyboard shortcut for submitting replies/comments).

**Comment vs suggestion detection:** Reply and Ctrl+Enter can appear on both comment threads and suggestion threads. To distinguish them, the content script checks whether the parent `[role="listitem"]` container has Accept/Reject suggestion buttons — if so, the action is on a suggestion thread. This is important because suggestions live in the Docs API, not Drive comments, so the server needs to know which API to call.

### Waiting for Google to save

After detecting the user's action, the content script doesn't notify immediately — there's a race condition where the Drive API might return stale data if the comment hasn't been persisted yet. Instead, it starts a `MutationObserver` on the comment list (`[role="list"]`) and waits for Google Docs to update the DOM (reply appears, comment removed on resolve, etc.), which confirms the action was saved. A 3-second fallback timeout fires if no mutation occurs (e.g., the action failed silently).

### End-to-end flow

**Step 1 — Detection** (`content-comments.js` on Google Docs page)

1. `mousedown` listener (capture phase) marks the parent `[role="listitem"]` with `data-docreview-extract` and sends `commentPre` to background for disco ID extraction — this happens before Google's `mouseup` handler which may remove the element.
2. `mouseup` listener (capture phase) detects the action type and determines `commentType` by checking for Accept/Reject buttons in the parent listitem: if present → `'suggestion'`, otherwise → `'comment'`.
3. `keydown` listener catches Ctrl+Enter in comment input areas.
4. For new comments (no listitem at mousedown time), the mutation observer watches for the added listitem and sends `commentPre` then.

**Step 2 — Wait for Google to confirm** (`content-comments.js`)

1. Starts a `MutationObserver` on the comment list (`[role="list"]`).
2. When the DOM updates (reply appears, comment removed, etc.), Google has saved the change.
3. Sends `commentActivity` message to `background.js` with `{ docId, commentType }`.
4. Background picks up the pre-extracted `googleCommentId` (from step 1) and proceeds with debounce/sync.
5. Fallback: 3s timeout if no mutation fires; 500ms delay if the comment list element isn't found.

**Step 3 — Sync + debounce** (`background-comments.js`, triggered by message from step 2)

Debounce key is per-comment when a `googleCommentId` is available (`docId:commentId`), otherwise per-doc (`docId`). Actions on different comments fire independently — resolving comment A then replying to comment B within 1s both get their own fast single-comment syncs.

Leading+trailing within each key:
1. First event fires `POST /api/docs/sync-comments/{googleDocId}` immediately with hints in the request body, starts 1s cooldown.
2. Events during cooldown: suppressed, but flagged as pending.
3. After cooldown: fires one more sync with the same hints (per-comment key) or without hints (per-doc key).
4. Each sync is followed by a settle sync with the same hints 4 seconds later (`scheduleSettleSync`). Google doesn't always serve an action back at once: a sync made a second after a reply can read the comment without the reply, and one made right after an accept or reject can read the suggestion as still open. Another sync for the same key within the 4 seconds restarts the wait. The settle sync sends `settle: true`, so the server reads the comment once and doesn't wait for a recent modified time.
5. Single action = 2 optimized syncs (leading + settle). Rapid overlapping actions on the same comment = 3 syncs (leading + trailing + settle).

**Step 4 — Server sync** (`sync-comments/[googleDocId]/route.ts`)

Looks up doc by Google doc ID, calls `syncComments()` with optional hints. With hints:
- `commentType='comment'` + `googleCommentId`: uses `syncSingleComment()` — targeted DB lookup + `comments.get` (single-comment fetch), skips suggestions entirely. Shared with the thread refresh button.
- `commentType='comment'` without `googleCommentId`: skips Docs API suggestion fetch, does full `comments.list`.
- `commentType='suggestion'`: skips Drive API comment fetch, syncs only suggestions from Docs API.
- Hint-based syncs don't stamp `commentsLastSyncedAt` — the periodic full sync handles reconciliation.
- If the targeted fetch hits a Drive 403 (comment access revoked), the fast path falls through to
  the full sync, which stamps sync time and reports `permissionDenied` instead of erroring.
- Without hints: full sync of all comments and suggestions (original behavior).

### Suggestion edits

Typing, erasing or undoing text in Suggesting mode creates, changes or withdraws a suggestion with no button press, so the detection above never sees it. Google shows each change in the comment sidebar at once: the suggestion's card appears when typing starts, its summary ("Add: “text”") is rewritten on each keystroke, and the card is removed when the typing is erased or undone, which deletes the suggestion. Google also saves the change within about half a second, so the Docs API serves it right away.

- **Detection** (`setupSuggestionEditDetection` in `content-comments.js`): a `MutationObserver` on `#docos-stream-view` schedules a check at most every 300ms. The check counts the open suggestion cards (`[role="listitem"]` whose `aria-label` starts with "Suggestions", not `docos-docoview-resolved`) by summary text, and sends `suggestionEdit` when the texts or their counts change. Texts and counts ignore sidebar re-renders that change no suggestion. The comments pane adds a second copy of each card, so the margin cards (`docos-anchoreddocoview`) and the pane's cards (`docos-streamdocoview`) are counted separately and the larger count is used. Identical suggestions, such as the same formatting applied in multiple places, are each counted. Removing one and adding an identical one between two checks goes unnoticed. Changes in the first 5 seconds after the sidebar appears only set the baseline, since Docs fills the sidebar in as the page loads.
- **Other people's suggestions:** their suggestions show in the sidebar live too, so they are reported the same way. Any suggestion sync reads all of the doc's suggestions anyway. Other people's comment activity is different: the comment detection above sees only this user's clicks and keys, so it reaches docreview on its next refresh.
- **Rate limiting** (`queueSuggestionSync` in `background-comments.js`): each doc has at most one suggestion sync in flight. Edits that arrive meanwhile mark it pending, and one more sync starts 500ms after the running one finishes. A settle sync follows 4 seconds after the last one, to read keystrokes Google hadn't saved yet. Each sync sends `commentType: "suggestion"`, so the server reads only the suggestion threads.
- **Result:** the thread sync creates a row for a new suggestion, and deletes the row of one that no longer exists (see step 4 of the thread sync in `docs/suggestions.md`). Docreview tabs then re-read the rows and the suggestion content, as for any suggestion event.

**Step 5 — Notify docreview tabs** (`background.js` → `bridge-to-docreview.js` → `bridge-to-extension.ts`)

1. Background parses the sync response and sends `commentSynced` (with `docId`, optional `googleCommentId`, `commentType`, and `threads` display data) to first open docreview tab via `chrome.tabs.sendMessage`.
2. Bridge content script relays to page via `window.postMessage`.
3. Extension bridge posts to `BroadcastChannel` (using a separate short-lived instance so the receiving tab also gets it — the shared singleton suppresses self-delivery by spec). `commentType` is uppercased to the Prisma spelling in `notifyDocreviewTabs` (unlike the sync request body, which carries the lowercase form), and the page parses it back rather than trusting it — the cross-tab listener compares it against `CommentType.SUGGESTION`.
4. All docreview tabs receive via `useCrossTabListener`.
5. When inline `threads` data is present (single-comment sync), the client uses it directly — no additional Drive API call.
6. When no thread data is available (non-suggestion event, missing ID, or non-extension triggers), falls back to fetching from `GET /api/docs/{docId}/threads`.
7. For suggestion events, after updating DB records, re-reads the suggestion threads and content from the Docs API via `GET /api/docs/{docId}/content`. The extension isn't asked for suggestion data.
8. If no docreview tab is open, nothing to notify — database is already updated for next visit.

## Debugging

### Listing comments and their disco IDs

Available from the **Google Docs page console** (injected at page load):

- **`listComments()`** — dumps all visible comments/suggestions with disco IDs, types, authors, and text. Returns an array of `{ id, type, author, text }` and logs each entry. Only returns items currently in the DOM.
- **`getComments()`** — returns all comments with detailed info: disco ID, status (open/resolved), author, isMine flag, timestamp, comment body text/html, reply threads with author/timestamp/text/html and resolve/reopen actions, and `tabName` from `.streamdocoview-header-prefix-location`. Deduplicates across anchored sidebar and comments pane, preserving header info from stream view entries. Only returns items currently in the DOM — call `loadAllComments()` first to include resolved/unanchored items.
- **`getComment(discoId)`** — returns a single comment by disco ID, or null if not found. Only searches items currently in the DOM.
- **`getSuggestions()`** — returns all suggestions with detailed info: disco ID, suggestion type (Replace/Add/Delete), old/new text, status (open/accepted/rejected), author, isMine flag, timestamp, reply threads with author/timestamp/text/html, and `tabName` from stream view header. Deduplicates across anchored sidebar and comments pane. Only returns items currently in the DOM — call `loadAllComments()` first to include resolved items.
- **`getSuggestion(discoId)`** — returns a single suggestion by disco ID, or null if not found. Only searches items currently in the DOM.
- **`getActiveCommentId()`** — returns the disco ID of the currently selected comment (the one with `docos-docoview-active` class). Click a comment first to select it.
- **`loadAllComments()`** — ensures both comment lists are loaded (anchored sidebar + stream view with resolved/unanchored). If the comments pane hasn't been opened yet, waits for the "Show all comments" toolbar button (can lag during slow page loads), opens the pane, then waits for the pane's stream view to stop mutating for 250ms (MutationObserver debounce — Google populates items incrementally, so "any item exists" is not a reliable done signal) before closing. If the pane is already open, waits for settle without closing. On subsequent calls, skips re-opening if a previous call settled successfully and items are still in the DOM. Detects empty docs via the zero-state element. View-only docs have no comment infrastructure and time out after 5s (acceptable — nothing to scrape). Logs start/finish with listitem count to console. Also called internally by background.js message handlers before fetching comments/suggestions.

### Selection tracking and cross-tab sync

The extension tracks comment selection/deselection and synchronizes it bidirectionally between Google Doc tabs and the Docreview comments page:

**Doc → Docreview:** When a comment is selected/deselected in a Google Doc (Docs, Sheets, or Slides), the MAIN world tracker posts a `window.postMessage`. The content script relays it to the background worker, which forwards it to all open Docreview tabs via the bridge. The comments page highlights the corresponding row with a blue background and ring.

**Docreview → Doc:** When the user clicks on an expanded comment thread in the Docreview comments page, the extension selects that comment in the Google Doc tab without focusing it. This injects a script that finds the comment by disco ID and clicks it.

Both directions only work when the other page is already open — neither direction focuses or raises the other tab.

Console logging:
- `[docreview] comment selected: <discoId>` — when a comment is clicked in the doc
- `[docreview] comment deselected` — when clicking away from all comments
- `[docreview] selected comment from docreview: <discoId>` — when selected via Docreview click

This works for both anchored comments (sidebar) and comments in the "Show all comments" pane (including resolved comments). Works on Docs, Sheets, and Slides. On Google Docs, there are two `#docos-stream-view` containers (anchored sidebar and comments pane) — the tracker discovers and observes both.

See `docs/chrome-console-debugging.md` for the three consoles (service worker, Google Docs page, Docreview page), what log prefixes appear in each, and runnable debugging commands.

## Testing

Automated tests live in `testing/extension-snapshot/` (DOM snapshot tests against saved Google page HTML), `testing/extension-live/` (tests with the real extension loaded in Chrome) and `testing/extension-google/` (the extension with a real Google Doc open, attached to a browser you signed in to by hand). See `testing/chrome-extension.md` for the full test case catalog.

The link context menu uses native browser UI that Playwright can't access, so it can only be tested manually. Open `testing/extension_link_tests.html` with the extension loaded and right-click each link to verify "Open in Docreview" appears or doesn't appear as expected.

## Design notes

### Content script ↔ page communication

Chrome extension content scripts run in an **isolated JavaScript world** — they share the DOM with the page but have a separate `window` object. This means:

- Setting `window` properties in the content script is invisible to page JavaScript.
- Injecting inline `<script>` tags to run in the page's context is blocked by CSP.
- Setting DOM attributes on `<html>` works but causes React hydration errors (server-rendered HTML won't have the attribute).

The solution is `window.postMessage`, which crosses the isolation boundary. The bridge content script relays messages between the page and the background worker using postMessage in both directions. The web app detects the extension by sending a `ping` message and waiting for a response, rather than passively checking for a signal.

### Dynamic content script registration

The bridge content script is registered dynamically (via `chrome.scripting.registerContentScripts`) for the configured `baseUrl`, rather than being hardcoded in the manifest. This requires:

1. The target URL must be covered by `host_permissions` in `manifest.json`. Without this, registration appears to succeed but the script never injects. Currently `http://localhost/*` is hardcoded; non-localhost deployments need their URL added.
2. Dynamically registered scripts only inject into pages loaded **after** registration. To handle existing tabs, `onInstalled` re-injects content scripts (see below).
3. The content script runs at `document_idle`, so it may not be ready when React components mount. The web app handles this by sending a ping on mount and awaiting the response (with a 2s timeout) before checking extension status.

### Content script re-injection on install/update

When the extension is installed or updated, Chrome orphans all content scripts in existing tabs — their `chrome.runtime` connection dies, so comment activity detection, `docReady` notifications, and the docreview bridge all stop working. Previously this required manually reloading every affected tab.

The `onInstalled` handler calls `registerBridgeScript().then(reinjectContentScripts)`. `reinjectContentScripts()` reads the script lists from the same sources that define them — there are no hardcoded file lists to keep in sync:

1. **Static scripts** from `chrome.runtime.getManifest().content_scripts` — the manifest's `matches` and `js` arrays (Docs/Drive/Gmail).
2. **Dynamic scripts** from `chrome.scripting.getRegisteredContentScripts()` — the bridge registered for the configured `baseUrl`.

For each entry, it queries matching tabs and re-injects the script files. Loading and discarded tabs are skipped (the manifest handles injection when they become active).

**Why this is safe:**
- Icon injection functions guard against duplicates (check for existing `.dr-link` / `.dr-gmail-bar` elements).
- Old orphaned listeners still fire but their `chrome.runtime.sendMessage` calls are wrapped in try/catch that logs a warning (`[docreview] extension context invalidated, skipping ...`) instead of throwing.
- The orphaned bridge suppresses "Extension context invalidated" errors instead of posting error responses to the web app, so the new bridge's responses arrive cleanly.

**What this fixes:** After reloading the extension, comment activity auto-sync and `docReady` notifications resume immediately on existing Google Docs tabs. The docreview bridge also reconnects, so `commentSynced` notifications and all request/response message flows work without reloading the docreview page. Currently all content script setup is idempotent, so no manual tab reloads are required.

### Tab fallback for message delivery

When the background sends `commentSynced` to a docreview tab (after a comment sync completes), it tries each matching tab in order via `sendToFirstAvailableTab()`. If the first tab's bridge is orphaned or unresponsive, it logs a warning and tries the next tab. The bridge on the accepting tab relays via `BroadcastChannel` to all other docreview tabs.

The `docReady` and `commentSelection` message types are broadcast to all matching tabs (each tab may show a different doc page), so they don't use the fallback pattern — they send to every tab and log individual failures.
