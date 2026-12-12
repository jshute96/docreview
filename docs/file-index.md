# File Index

One-line descriptions of every source file, grouped by layer.

## Root Files

| File | Description |
|------|-------------|
| `README.md` | Primary project documentation — setup, stack, features, and commands |
| `AGENTS.md` | Guidance for AI agents working in this repository |
| `TODO.md` | Project roadmap and task list |

## Core (`src/`)

| File | Description |
|------|-------------|
| `auth.ts` | NextAuth v5 configuration — handles Google OAuth and Offline mode providers, session strategy, and token persistence |
| `test-utils.ts` | `suppressingErrors()` — wraps test blocks to suppress expected console.error output |

## Pages (`src/app/`)

| File | Description |
|------|-------------|
| `page.tsx` | Root redirect — sends authed users to `/docs`, others to `/login` |
| `layout.tsx` | Root layout — Geist fonts, global CSS, Sonner toaster |
| `not-found.tsx` | Global 404 page — centered message with link back to docs list |
| `login/page.tsx` | Login page — Google OAuth button, or offline-mode button |
| `docs/page.tsx` | Doc list page (server) — fetches docs+labels, renders `DocTable` |
| `add/page.tsx` | Add document page (server) — standalone add-doc form, accepts optional `?doc=` and `?notes=` query params |
| `open/page.tsx` | Open page (server) — redirects to `/comments/<docId>` if doc exists, otherwise to `/add?doc=...` |
| `comments/[docId]/page.tsx` | Doc detail page (server) — fetches single doc with comments, renders `DocDetail`; page title set client-side via `DocDetail` |

## Chrome Extension (`src/chrome-extension/`)

| File | Description |
|------|-------------|
| `manifest.json` | Manifest V3 config — permissions, host permissions, content script registration, service worker |
| `background.js` | Service worker main — toolbar click, context menus, message handler, comment navigation, URL resolution, bridge registration |
| `background-injected.js` | Functions injected into page context — disco ID helpers, comment selection/navigation, Gmail doc URL extraction, comment/suggestion data extraction with header info (tab name; the web app uses only the orphaned flag and tab name) |
| `background-tabs.js` | Doc tab tracking — maps docId → tabId for in-page comment navigation; `createTabNextTo()` / `createTabInWindowOf()` place new tabs relative to a known tab instead of the last-focused window |
| `background-comments.js` | Comment sync state — pre-extracted comment IDs, debounce logic, server sync, rate-limited suggestion syncs while typing |
| `content.js` | Content script — injects Docreview icons into Docs titlebar, Drive file lists, Gmail notification emails |
| `content-comments.js` | Comment activity detection (Docs only) — detects comment/suggestion actions and suggestions typed in Suggesting mode, relays selection changes, sends docReady when stream view is populated |
| `defaults.js` | Shared default config (base URL) loaded by all other scripts |
| `options.html` | Settings page HTML — URL input, per-service toggles, opens as full tab |
| `options.js` | Settings page logic — reads/writes `chrome.storage.sync`, URL normalization, auto-size |
| `bridge-to-docreview.js` | Content script for Docreview app pages — relays messages between the web page and background worker via `window.postMessage` |
| `icons/` | Extension icons (16/48/128px PNGs converted from `public/docreview.svg`) |
| `README.md` | User-facing docs — features, installation, configuration, architecture overview |

## Help System (`public/help/`)

| File | Description |
|------|-------------|
| `viewer.html` | Standalone markdown renderer loaded in iframe — fetches `.md` by `?page=` param, renders with marked.js CDN, forwards navigation keys to parent via postMessage |
| `pages.json` | Ordered page index for help dialog navigation (slug + title pairs) |
| `quick-start.md` | Quick Start guide — adding documents, document list, comments view, Chrome extension |
| `concepts.md` | Core concepts — documents, comments/suggestions, statuses, smart unarchive, labels, tri-state filtering |
| `document-list.md` | Document list page — row layout, counts, highlighting, access states, sorting, filters |
| `document-details.md` | Document details page — header, show modes, filters, search, threads, suggestions, bulk actions |
| `loading-documents.md` | Loading documents — Refresh, Load dialog two-phase flow, Add doc page |
| `labels-and-notes.md` | Labels & notes — managing labels, applying them, filtering, notes, edit/bulk edit dialogs |
| `chrome-extension.md` | Chrome extension — installation, injected icons, toolbar, context menu, configuration |
| `privacy-policy.md` | Privacy policy — permissions, data storage, authentication, data sharing |

## Assets (`public/`)

| File | Description |
|------|-------------|
| `docreview.svg` | The official Docreview brand icon (violet square with document lines) |

## API Routes (`src/app/api/`)

| File | Description |
|------|-------------|
| `auth/[nextauth]/route.ts` | NextAuth handler (GET+POST); rewrite in `next.config.ts` maps multi-segment auth paths |
| `docs/route.ts` | `GET` list docs (with filters); `POST` load sync from Drive (accepts selectedGoogleDocIds, labelIds, notes) |
| `docs/gmail-refresh/route.ts` | `POST` incremental Gmail refresh — scans Gmail since last timestamp, performs upsert and sync via shared logic in `refresh.ts` |
| `docs/gmail-refresh/route.test.ts` | Tests for incremental Gmail refresh flow, deletion detection, and timestamp updates |
| `docs/refresh/route.ts` | `POST` refresh — discovery mode (`{ sources }`), full mode (`{ mode: "full" }`), or selected mode (`{ docIds }`); delegates to `executeRefresh` in `refresh.ts` |
| `docs/refresh/route.test.ts` | Tests for discovery and full refresh modes |
| `docs/scan/route.ts` | `POST` scan Drive or Gmail for documents without modifying DB — branches on `source` field, returns total, existing count, and new doc list |
| `docs/add/route.ts` | `POST` add or update a doc by URL — existing docs (any access state) get labels/notes/status/star updated; new docs delegate to shared `addDoc()` in `add-doc.ts` |
| `docs/validate/route.ts` | `GET` validate a Google Drive URL — checks access, mime type, returns metadata; for existing docs returns `existing: true` with labels, notes, status, star |
| `docs/bulk-update/route.ts` | `PATCH` bulk update multiple docs — optimized role/star/label/notes updates with no-op protection |
| `docs/[docId]/route.ts` | `GET` single doc; `PATCH` update role/status/star/labels |
| `docs/[docId]/re-add/route.ts` | `POST` delete and re-add document — validates ownership, delegates to shared `addDoc()` with `deleteDocId`; handles permission-denied via fallback metadata |
| `docs/[docId]/refresh/route.ts` | `POST` refresh single doc — updates Drive metadata and syncs comments via shared logic in `refresh.ts` |
| `docs/[docId]/refresh/route.test.ts` | Tests for single-doc metadata refresh and comment sync |
| `docs/sync-comments/[googleDocId]/route.ts` | `POST` sync comments+suggestions for a single doc by Google doc ID — called by Chrome extension when comment activity is detected on a Google Docs page |
| `docs/[docId]/comments/route.ts` | `PATCH` bulk update comment status or read state |
| `docs/[docId]/content/route.ts` | `GET` fetch document text and suggestion content (slow path — Docs API `documents.get` with `includeTabsContent` or Drive `files.export`); for Docs, uses a single `SUGGESTIONS_INLINE` call for both, and also returns the suggestion threads |
| `docs/[docId]/comments/[commentId]/route.ts` | `PATCH` update a comment's status (INBOX/ARCHIVED/MUTED), read state, or star |
| `docs/[docId]/threads/route.ts` | `GET` fetch threads from Drive (all with `viewedByMeTime`, single, or checkOnly); `POST` refresh a single thread (updates DB) |
| `docs/metadata/route.ts` | `POST` fetch current doc titles and owners from Google Drive for given IDs — used by client-side metadata cache for stale/missing entries |
| `docs/[docId]/threads/reply/route.ts` | `POST` reply to / resolve / reopen a comment thread via Drive API, or reply to / accept / reject a suggestion via Docs API |
| `docs/[docId]/threads/edit/route.ts` | `PATCH` edit a comment or reply, `DELETE` delete a reply or a whole thread, via Drive API; suggestion replies via Docs API (own entries only) |
| `docs/[docId]/threads/edit/route.test.ts` | Tests for comment/reply edit and delete — auth, ownership (403), suggestion rejection, thread-delete removes the record |
| `labels/route.ts` | `GET` list labels with document counts; `POST` create label |
| `labels/[labelId]/route.ts` | `GET` single label with document count; `PATCH` update label color; `DELETE` delete label |
| `labels/reorder/route.ts` | `PATCH` reorder labels by position |
| `user/delete-all-data/route.ts` | `DELETE` delete all user data — optionally deletes account (cascade) or just app data (docs, labels, status) |
| `help-seen/route.ts` | `POST` mark help as seen — upserts `hasSeenHelp: true` on Status table |

## Components (`src/components/`)

| File | Description |
|------|-------------|
| `doc-table.tsx` | Main doc list view (client) — filter state, sort state, renders FilterBar + DocRows |
| `auto-signin.tsx` | Client component for seamless offline authentication |
| `google-signin-button.tsx` | Google OAuth sign-in button with branded styling |
| `doc-row.tsx` | Single doc row in the table — star, title, comment counts, labels, archive/edit/open buttons |
| `doc-detail.tsx` | Single doc detail view (client) — metadata panel, comment filters, comment table; pre-fetches all threads on load for instant expand |
| `filter-bar.tsx` | Doc list filter bar — tri-state buttons for type/author/starred/labels/active/comments + title regex |
| `hamburger-button.tsx` | Shared "more options" hamburger trigger for dropdown menus — one drawing for every menu, in three sizes (`default`, `compact`, `mini`) |
| `comment-filter-bar.tsx` | Comment list filter bar — toggles for my threads/comments, starred, show mode, suggestions, unread, each with a count chip |
| `comment-row.tsx` | Single comment row — expandable, shows content preview, thread panel, status actions; preserves the anchor fields (originalContentDeleted, tabName) across refreshes |
| `comment-thread-panel.tsx` | Expanded thread view — shows all replies, unread markers (rail + "N unread" divider) and per-message read-point controls, reply textarea, resolve/reopen buttons, and an edit/delete menu on your own comments and replies |
| `add-doc-form.tsx` | Shared add/update/re-add doc form body — URL validation (Add mode) or fixed doc (Re-add mode), label picker, notes; used by dialogs and standalone page |
| `add-doc-dialog.tsx` | Dialog wrapper for adding/updating a doc — renders `add-doc-form` inside a dialog, dynamic title and button text |
| `add-doc-page-client.tsx` | Standalone add/update doc page (client) — renders `add-doc-form` in a card with cross-tab sync |
| `edit-doc-dialog.tsx` | Dialog to edit doc role, star, and labels |
| `delete-readd-dialog.tsx` | Dialog to delete a document and re-add it as fresh |
| `bulk-edit-dialog.tsx` | Dialog to edit role, star, labels, and notes for multiple documents simultaneously; supports multi-select highlighting to scope actions to a subset |
| `delete-all-dialog.tsx` | Two-step confirmation dialog for deleting all user data — first confirms intent, then offers "Delete and log out" vs "Delete data only" |

| `load-dialog.tsx` | Load from Drive/Gmail dialog — two-phase scan→add flow with source toggle (Drive/Gmail), options (days back, ownership, shared drives), doc selection with multi-select highlighting, labels, notes; shows error count for unresolved Gmail emails |
| `refresh-button.tsx` | Combined Refresh button — calls POST `/api/docs/refresh` with both Drive+Gmail sources, then reloads list |
| `star-button.tsx` | `StarButton` (two-state toggle) and `TriStateStarButton` (tri-state filter) for starring docs and comments |
| `tri-state-button.tsx` | Tri-state filter buttons (off/include/exclude) with diagonal strikethrough + slow-click-to-reset; exports `useTriStateCycle` and `DiagonalStrike` |
| `badge.tsx` | `Badge` — small status badge (Author, Mine, Resolved, reply markers) in a shared color tone |
| `label-badge.tsx` | Colored label pill with optional count chip and remove button |
| `count-chip.tsx` | `CountChip` — small rounded count shown after a filter button or label name |
| `label-picker.tsx` | Label selection grid for add/edit dialogs |
| `manage-labels-dialog.tsx` | Dialog to create/delete/reorder/recolor labels with pointer-based drag reorder; includes delete confirmation with usage count and hover tooltips |
| `color-picker.tsx` | Popover color grid for label color selection |
| `dialog-buttons.tsx` | Reusable Save/Cancel button pair for dialogs |
| `friendly-date.tsx` | `<FriendlyDate>` — renders relative timestamps: time-only (today), weekday + time (<6d), date (older); full timestamp on hover; the one place date strings are converted to Dates |
| `doc-type-icon.tsx` | SVG icons for Google Docs/Sheets/Slides/Markdown by mime type |
| `hide-until-titles.tsx` | `<HideUntilTitles>` — inline script that hides the page body until cached titles are rendered; emitted only on an initial document request |
| `x-icon.tsx` | Small X (close) icon used in badges and buttons |
| `help-dialog.tsx` | Multi-page help viewer dialog — iframe + pages.json navigation, keyboard shortcuts, page dropdown |
| `welcome-dialog.tsx` | First-login welcome dialog — single Quick Start page in iframe, marks `hasSeenHelp` on close |

### UI primitives (`src/components/ui/`)

Shadcn/ui components:

| File | Description |
|------|-------------|
| `alert-dialog.tsx` | Alert dialog for confirmations (Radix) |
| `button.tsx` | Button component with variant/size props |
| `checkbox.tsx` | Checkbox input |
| `dialog.tsx` | Modal dialog (Radix) |
| `dropdown-menu.tsx` | Dropdown menu (Radix) |
| `popover.tsx` | Popover (Radix) |
| `select.tsx` | Select dropdown (Radix) |
| `sonner.tsx` | Toast notifications (Sonner) |

## Hooks (`src/hooks/`)

| File | Description |
|------|-------------|
| `use-auto-resize.ts` | `useAutoResize()` hook — auto-grows a textarea to fit content up to a max height |
| `use-label-sync.ts` | `useLabelSync()` hook — removes stale label IDs from selection when available labels change |
| `use-cached-metadata.ts` | `useCachedMetadata()` hook — manages localStorage cache of doc metadata (titles + owners) with staleness detection via `lastModifiedInDrive`, async fetch for stale/missing entries |
| `use-multi-select.ts` | `useMultiSelect()` hook — generic row multi-selection with click/Ctrl+click/Shift+click, highlight state, effective item filtering, and bulk removal helpers |

## Scripts (`scripts/`)

| File | Description |
|------|-------------|
| `check-deps.mjs` | Checks that required Node.js version and dependencies are installed |
| `check-db.mjs` | Checks that the database is reachable and migrations are up-to-date |
| `query_database.sh` | Readonly SQL queries against production DB via `docreview_ro` user |
| `query_test_database.sh` | Readonly SQL queries against `docreview_test` DB via `docreview_ro` user |
| `query_db_common.sh` | Shared implementation for query scripts — arg parsing, psql invocation |
| `run-test.sh` | Run Playwright e2e tests — finds the right config file automatically |
| `parse-gmail-notification.ts` | CLI wrapper around `parseGmailNotification()` — parses `.eml` files to structured JSON, optionally saves alongside |
| `check-gmail-notifications.ts` | Checks saved `.json` fixtures under `testing/gmail_notifications/` against current parser output; `--update` rewrites any that differ |
| `extract-email-body.ts` | Extracts HTML/plaintext body from Gmail `.eml` files — prints to stdout or saves alongside |

## Contexts (`src/contexts/`)

| File | Description |
|------|-------------|
| `label-context.tsx` | `LabelProvider` + `useLabels()` — React context for label state, replacing prop drilling |

## Library (`src/lib/`)

| File | Description |
|------|-------------|
| `add-doc.ts` | Shared `addDoc()` for add and re-add routes — Drive metadata fetch with permission-denied fallback, transactional delete+create, comment sync; also exports `validateLabelOwnership()` and `validateDocInputs()` used across multiple routes |
| `api-fetch.ts` | Client-side `apiFetch()` wrapper — intercepts 401 (expired Google token), shows deduplicated reauth toast, throws `ApiAuthError`; `isAuthError()` helper for catch blocks |
| `google-drive.ts` | Google Drive/Docs API client — OAuth2 with token refresh, `invalidGrantResponse()` for API routes, `isDriveErrorCode()`/`getDriveErrorCode()` for catch-block HTTP-status matching across `err.code`/`err.status` variants, changes feed (`changes.list`/`getStartPageToken`), file listing, `fetchDocsByIds` (batch metadata fetch by ID, reporting transient failures separately from 403/404), comment fetching, `fetchAllThreads` (bulk thread fetch), `fetchDocData` (one Docs API call returning document text, the suggestion threads with their display content, and a `suggestionsUnavailable` flag saying why there's no thread list), thread detail (CommentThread includes tabName), reply/resolve; OAuth2 client also used by Gmail scanner |
| `gmail.ts` | Gmail notification scanner — `scanGmailForDocIds(userId, since)` queries Gmail for doc sharing/comment emails after a `Date`, extracts doc IDs and rich metadata via the structured parser and formats notes (sharing/comments) via structured parsing; `scanGmailNotifications` wraps it with Drive metadata fetch; filters by `internalDate` for timestamp-level precision; also exports `isNoGmailMailboxError`, `describeGoogleApiError`, `formatShareNote` |
| `refresh.ts` | Combined refresh engine — `executeRefresh(userId, email, sources)` runs parallel Drive+Gmail discovery; `executeFullRefresh(userId, email)` and `refreshSelectedDocs(userId, email, docIds)` run exhaustive syncs via shared `refreshGoogleDocIds` helper |
| `auth-utils.ts` | Centralized authentication helpers for Server Components and API routes |
| `sync-comments.ts` | Comment sync engine — full-scan of Drive comments + Docs API suggestion threads, `syncSingleSuggestion` for per-suggestion re-sync, creates/updates/deletes DB records, computes unarchive signals; also exports shared helpers `bumpLastCommentActivity()` and `computeInitialInboxStatus()` |
| `comment-merge.ts` | Merges comment data from Gmail notifications into DB for docs with no comment permission — inserts comment records when Drive API can't list comments; also the shared Gmail helpers (`validGmailDiscoId`, `insertGmailThreadIfAbsent`) used by the suggestion merge |
| `docs-api-comments.ts` | Docs API comment threads for Markdown files — reads `comments[]` with `documents.get` and converts each thread to the raw Drive comment shape |
| `docs-suggestion-threads.ts` | Docs API suggestion threads — parses `SuggestionThread`s into sync records, display threads and summary content; finds where each suggestion is in a tab (`collectSuggestionIds`); `batchUpdate` writes for suggestion reply/accept/reject and reply edit/delete |
| `mentions.ts` | @-mention helpers shared by the Drive comment parser and the suggestion-thread parser — `computeMentionedMeUnreplied`, `postMentionsEmail` (exact `mailto:`/`@email` match) |
| `suggestion-status.ts` | Status and doc-unarchive rules for existing suggestions in the Docs API thread sync |
| `suggestion-merge.ts` | Merges suggestions from Gmail notifications into DB — inserts a row keyed by disco ID for a suggestion no row has yet (e.g. no comment access); no-op otherwise |
| `disco-id.ts` | Disco ID validation — `isDiscoId()` for the `AAAB…` and `doco.…` comment/suggestion identifiers |
| `bridge-to-extension.ts` | Client-side bridge for communicating with the Chrome extension — handles pinging, URL resolution, in-page comment navigation, and fetching the DOM-only thread flags (orphaned state, tabName) from open tabs, which the comments page uses for Sheets and Slides |
| `cross-tab.ts` | Cross-tab state sync via BroadcastChannel — lightweight event types, `broadcastChange()`, `useCrossTabListener()` hook |
| `doc-filters.ts` | Client-side doc filtering (tri-state logic for inbox/comments/author/starred/mimeType/labels/title regex) and sorting; accepts optional cached titles map for when `doc.title` is empty |
| `browser-cache.ts` | Generic localStorage cache — namespaced key-value store with JSON values, batch operations, and staleness-based eviction |
| `resolve-marker.ts` | `inferredResolvedPosition()` — which message of a resolved thread with no resolving reply gets the inferred "(Resolved)" marker |
| `thread-fold.ts` | Decides which already-read messages an expanded thread folds away — `estimateLines()`, `foldEnd()` |
| `read-state.ts` | Per-thread read tracking helpers — conversion between slot space (the stored `readSlotCount`, which counts deleted reply slots) and render space (the cached `readMessageCount`, live messages only), plus `unreadMessageCount()`, `isThreadRead()`, `totalMessageCount()`, `nextReadSlotCount()`, `initialReadSlotCount()` (shared by server sync and client UI) |
| `extension-wire.ts` | `ExtCommentType` / `parseCommentType` — the values the Chrome extension sends, with parsers for each boundary (the sync body uses the lowercase spelling, `commentSynced` the Prisma one) |
| `suggestion-labels.ts` | `SuggestionLabel` — Google's Add/Delete/Replace/Other labels (Gmail notifications, Docs API `summaryText`), and `suggestionLabelToType` mapping them to `SuggestionType` |
| `mime-types.ts` | `GoogleMimeType` — the Doc/Sheet/Slides/Markdown MIME types, plus `SUPPORTED_MIME_TYPES` (with the `text/x-markdown` alias, which `normalizeMimeType()` maps to Markdown), UI labels, `commentsFromDocsApi()` (Markdown comments come from the Docs API, read-only) and `threadStateFromExtension()` (Sheets and Slides get thread state from the extension); client-safe (no Drive imports) |
| `doc-error-codes.ts` | `DocErrorCode` — the `{ error: <code> }` values the doc validate/add routes return, shared with the client that words them |
| `doc-queries.ts` | Shared Prisma include constants (`labelInclude`, `docWithCountsInclude`, `docWithCommentsInclude`) + `withCommentCounts` transform + `stripServerOnly` (strips titles from API responses for privacy) |
| `highlight.tsx` | `highlightText()` — regex/substring highlighter for plain text; `highlightHtml()` — same for HTML strings (highlights text outside tags, returns null if no match); `matchesFilter()` — centralized dual regex/substring search; `createMatcher()` — compiled reusable matcher |
| `label-validation.ts` | Shared label validation helpers — `isValidColor()` (hex color regex), `MAX_LABEL_NAME_LENGTH` constant |
| `prisma.ts` | Singleton PrismaClient with dev-mode write-op logging and base64 field obscuring |
| `prisma-obscure.ts` | Prisma client extension that base64-encodes/decodes Doc.title, Doc.notes, Label.name transparently |
| `sanitize-html.ts` | `sanitizeHtml()` — DOMPurify wrapper that scrubs Drive comment `htmlContent`/`quotedFileContent` before `dangerouslySetInnerHTML` and forces links to `target="_blank"`; strips tags on the server (no DOM) |
| `comment-filters.ts` | Comment page filter predicates (show mode, tri-state badges, search) and the counts shown under each filter control, with their tooltips |
| `comment-anchors.ts` | `applyCommentAnchor()` — lays the Docs API's comment anchor state over a thread; `withAnchorFields()` — keeps the extension's anchor fields when Drive threads are reloaded |
| `deleted-content-warning.ts` | `deletedContentWarning()` — the "Original content deleted" message shown when the Docs API or the extension reports a thread's anchored text is gone; shared by the thread panel warning and the collapsed row's "Deleted" badge tooltip |
| `bulk-edit.ts` | `BulkEditState` type and `cycleBulkEditState` helper for multi-doc editing |
| `env-config.ts` | Client-accessible environment config — `CHROME_EXTENSION_URL` with env var override |
| `tab-targets.ts` | Named window targets for tab reuse — `commentsTarget()`, `docTarget()`, `openCommentsPage()`, `openDocPage()` |
| `offline.ts` | Offline mode constants — `OFFLINE_MODE` flag, `OfflineModeError`, fallback user |
| `write-errors.ts` | `writeErrorResponse()` and `PostWriteError`: shared error responses for routes that write to a doc and re-read it, with per-route messages |
| `tones.ts` | Shared color tones for badges, tri-state filter buttons and toggles (`toneBadgeClass`, `toneTriStateColors`, `toneToggleClass`); `labelToggleStyle()` for label toggles; the selected-ring shadow and default label color |
| `role-colors.ts` | Tailwind class maps for role (Author/Reviewer) and status (Inbox/Archived) badges and toggles |
| `load-options.ts` | `parseLoadOptions()` — shared validation for scan/load request body (daysBack, ownership, includeSharedDrives, source) |
| `log.ts` | `logError()`, `logWarning()`, and `logInfo()` — centralized logging helpers; console output (colored) + daily file output to `logs/` with timestamps and request IDs |
| `parse-gmail-notification.ts` | Gmail notification parser — extracts structured data from raw `.eml` content (or a pre-parsed `ParsedEmail`) for comment and sharing notifications; `SharingNotification` includes optional sharer-supplied `shareMessage` extracted from the plaintext body and falls back to the Reply-To header for sharer name/email |
| `progress-events.ts` | Shared progress event types (`ProgressEvent`, `OnProgress`) used by SSE server (sse.ts) and client (stream-progress.ts) |
| `promise-utils.ts` | `withProgressLogging()` — wraps promises with periodic log messages for long-running operations |
| `request-context.ts` | `runWithRequestId(method, req, fn)` and `getRequestId()` — AsyncLocalStorage-based request ID context for correlating log lines across a single API request; extracts URL and client context ID from request; logs `[API] METHOD /path` silently on entry, and the status of an error response |
| `sse.ts` | Server-side SSE (Server-Sent Events) streaming — `createProgressStream()` wraps long-running API operations, sends progress/result/error events over a ReadableStream |
| `status.ts` | Read/write `Status` table — tracks `driveChangesPageToken` and `lastGmailUpdateTimestamp` per user for incremental sync |
| `stream-progress.ts` | Client-side SSE reader + toast handlers — `fetchWithProgress()` reads SSE streams, `handleRefreshProgress()` maps events to Sonner toasts, `formatResultParts()` formats result summaries |
| `sync-errors-toast.tsx` | `showSyncErrorsToast()` — warning toast listing docs whose refresh/load failed transiently (capped list, links to each doc) |
| `textarea-styles.ts` | Shared Tailwind classes for consistent textarea styling |
| `tooltips.ts` | Shared tooltip text constants for UI components |
| `tri-state.ts` | `TriState` type (`off`/`include`/`exclude`), cycle function, partition helper |
| `url-utils.ts` | `isPublicShortenerUrl()` — server-side redirect whitelist; `tryResolveRedirect()` — follows shortener URLs to resolve Google Doc links |
| `utils.ts` | `cn()` (clsx+twMerge), `contrastText()`, `tintColor()`, `shadeColor()` and `labelBorderColor()` for label colors, `formatDate()` (full timestamp with omitSeconds/omitTime support), `formatDateFriendly()` (relative display format; both take real Dates), `isUnparseableDateString()` (screens free-form date strings), `appendNotes()` (append text to existing notes with newline separator), `appendMissingNotes()` (same, but skips lines already present) |
| `__mocks__/prisma.ts` | Vitest mock of PrismaClient for unit tests |

## Types (`src/types/`)

| File | Description |
|------|-------------|
| `index.ts` | `DocWithLabels`, `DocWithComments`, `LabelWithCount` types + NextAuth session augmentation |

## Schema & Config

| File | Description |
|------|-------------|
| `prisma/schema.prisma` | Database schema — User, Account, Session, Doc, Comment, Label, DocLabel, Status + enums |

## Design Docs (`docs/`)

| File | Description |
|------|-------------|
| `access-states.md` | Doc `accessState` enum — OK/TRASHED/NOT_FOUND/DENIED semantics, transitions, and UI display rules |
| `api-routes.md` | API route reference — every endpoint, what it does, Google API vs Prisma-only, comparison tables for similar endpoints |
| `architecture.md` | High-level system architecture — tech stack, data model, API layer, client/server split, security |
| `auth.md` | Authentication — NextAuth v5 + Google OAuth, session handling, token refresh |
| `bulk-edit.md` | Bulk editing logic — tri-state UI, context-aware cycling, no-op protection |
| `chrome-console-debugging.md` | Chrome extension console debugging — tab/window lookup, message testing, settings, comment listing commands |
| `chrome-extension.md` | Chrome extension design — file descriptions, app integration, comment navigation implementation, content script isolation, dynamic registration |
| `comment-tracking.md` | Comment status logic, unarchive rules, filter behavior |
| `cross-tab.md` | Cross-tab sync — BroadcastChannel events, deduplication, listener hook |
| `dialog-sizing.md` | Shared dialog sizing pattern — flexible item list, stable height on removal |
| `file-index.md` | This file — one-line descriptions of every source file |
| `gcp-deploy.md` | Deploying to Google Cloud Run + Cloud SQL — Docker image, deploy command, env vars, DB migrations |
| `gmail.md` | Gmail integration — scanner internals, combined refresh engine, timestamp lifecycle, Load vs Refresh comparison |
| `inbox-states.md` | Describes Inbox/Archived/Muted states for docs and comments, and state changes between them |
| `local-storage-cache.md` | Browser localStorage cache — motivation, privacy model, key/value format, staleness detection, eviction, future plans |
| `load-dialog.md` | Load dialog — two-phase scan→add flow, Drive/Gmail source toggle, search options, dialog layout |
| `notes-on-comment-navigation.md` | Notes on Google Docs comment navigation — DOM snapshot, selectors the extension depends on, navigation techniques |
| `notes-on-dom-snapshot-testing.md` | DOM snapshot testing for content script development — saving/loading snapshots, known issues, next steps |
| `refresh.md` | Full refresh flow — Drive sync modes, deletion detection, comment sync, UI update |
| `suggestions.md` | Suggestion sync via Docs API, limitations |

## Testing (`testing/`)

| File | Description |
|------|-------------|
| `README.md` | Overview of all Playwright test suites |
| `TODO.md` | User-facing behaviors that need e2e test coverage |
| `extension_link_tests.html` | Manual test page for "Open in Docreview" link context menu (not automatable) |
| `setup-test-db.sh` | Create/migrate the `docreview_test` database for UI tests |
| `dev-test.sh` | Start dev server on port 3009 against test DB for interactive use |
| `open-browser-live.sh` | Open a regular Chrome with a dedicated profile for online mode (Google session saved); `--user N` selects a separate profile per test user |
| `setup-fixtures.ts` | Create the fixture files (Google Docs, a Sheet and a Slides file) for the two-user tests through the Drive and Docs APIs, and record them in `fixtures.json` |
| `fixtures.json` | IDs and thread states of the fixture docs (gitignored) |
| `open-browser-with-extension.sh` | Open Chromium with the Docreview extension loaded and a debugging port that the `extension-google` tests attach to |
| `test_users.json` | Test account credentials (gitignored) |
| `shared/test-env.ts` | Shared config: test DB URL, port 3010, server command builder, browser temp folder |
| `shared/test-db.ts` | Prisma client for the test database (with base64 field encoding), used for DB assertions in tests |
| `shared/test-drive.ts` | Google OAuth client for a test user, using OAuth tokens from the test database |
| `shared/test-session.ts` | Docreview session cookie for a test user, read from the test database |
| `shared/google-docs-api.ts` | Docs and Drive REST helpers for tests: create and share docs, comments, suggestions, replies, accept/reject |
| `shared/docreview-app.ts` | Helpers for driving docreview in live tests: tracking a doc, the comments page, the user's database rows |
| `shared/scratch.ts` | Setup and cleanup for write tests on the scratch fixture doc: add a suggestion or comment, close open threads, restore the reviewer's share |
| `shared/fixture-comments.ts` | Deletes the comments a test added to a fixture file, leaving its recorded threads |
| `shared/request-budget.ts` | Stops a test's pages once they make too many docreview API requests or page loads, or reload in a loop, to protect Google API quota |
| `shared/fixtures-file.ts` | Types and readers for the fixture docs recorded in `fixtures.json` |
| `extension-snapshot/playwright.config.ts` | Config for DOM snapshot tests (Python HTTP server on port 8889) |
| `extension-snapshot/content-script.spec.ts` | Playwright tests for content script DOM injection against saved snapshots |
| `extension-snapshot/snapshots/` | Saved rendered DOM from live Google pages (gitignored) |
| `app-offline/playwright.config.ts` | Config for offline app tests (Next.js on port 3010, OFFLINE_MODE) |
| `app-offline/smoke.spec.ts` | Smoke tests: login, page loads, auth redirect |
| `app-offline/docs.spec.ts` | Doc list and individual doc page tests |
| `app-offline/labels.spec.ts` | Label management tests: create, assign, reorder, color change, delete, cancel — with DB verification |
| `app-offline/labels-crosstab.spec.ts` | Cross-tab label sync: verifies label changes broadcast to all open pages and dialogs |
| `app-offline/hydration.spec.ts` | Hydration regression tests: no React render errors when the client clock disagrees with the server's date formatting |
| `extension-live/playwright.config.ts` | Config for extension + app tests (bundled Chromium with --load-extension) |
| `extension-live/fixtures.ts` | Test fixtures: persistent context with extension (--headless=new), service worker, chrome API page |
| `extension-live/toolbar.spec.ts` | Toolbar icon click behavior: blank page opens docreview, non-doc shows error |
| `extension-live/options.spec.ts` | Options page: UI, save/load, URL normalization, checkbox dependencies, URL behavior |
| `app-live/playwright.config.ts` | Config for tests with real Google OAuth (setup project + storageState) |
| `app-live/fixtures.ts` | Test object for app-live specs, with the per-test request budget |
| `app-live/auth.setup.ts` | Setup project: reads session from test DB, sets cookie, saves auth state |
| `app-live/login.spec.ts` | Bootstrap login test — run first to establish auth state |
| `app-live/docs.spec.ts` | Doc list: verifies documents show real titles |
| `app-live/comments.spec.ts` | Comment lifecycle on the scratch fixture doc: create, refresh, reply, resolve, reopen, resolve-with-text |
| `extension-google/README.md` | How the extension tests attach to a signed-in browser, and their prerequisites |
| `extension-google/playwright.config.ts` | Config for extension tests against real Google Docs (Next.js on port 3010; launches no browser) |
| `extension-google/fixtures.ts` | Attaches to the running extension browser, points the extension at the test server (reloading it if its worker is stale), provides the Docs and docreview tabs, for the owner's browser and on request the reviewer's |
| `extension-google/badge.spec.ts` | Clicking the titlebar badge opens the comments page for a tracked doc, Sheet or Slides file and the Add page for an untracked doc |
| `extension-google/doc-tab.spec.ts` | Extension with a Google Doc open: titlebar badge, detection by docreview, thread info, comment navigation |
| `extension-google/scratch-doc.spec.ts` | Extension on the scratch doc: the Deleted badge for a comment whose text was removed, and activity in the Docs sidebar reaching docreview |
| `extension-google/tabs.spec.ts` | The extension on the two-tab fixture doc and on the doc with a table and a child tab: thread info with tab names, navigation into another tab, selection sync |
| `extension-google/two-users.spec.ts` | Extension with both test users signed in, each in a browser of their own: thread info as a commenter, a resolve in the Docs sidebar reaching each user's docreview, and another user's suggestion reaching the owner's docreview live but their comment and reply only on refresh |
| `extension-google/page-helper.spec.ts` | The extension's page helper in a Docs tab: listing threads, lookups by ID, loading all comments, and a view-only doc |
| `extension-google/tab-reuse.spec.ts` | Which browser tab a thread's Open button uses: a new one, the same one again, a new one after it is closed, and not one showing version history |
| `extension-google/toolbar.spec.ts` | The toolbar button on a Google Doc, Sheet and Slides file (opens the comments page) and on a Drive file list (not a document) |
| `extension-google/gmail.spec.ts` | The extension in Gmail: the Open in Docreview bar on notification emails, also after a direct load, and the toolbar button on an email and on the inbox |
| `extension-google/suggestion-typing.spec.ts` | Suggestions typed, extended, erased, undone and rejected in the Docs editor reaching docreview with no refresh |
| `extension-google/sidebar-activity.spec.ts` | Replies (on comments and suggestions), edits, deletes and a rejected suggestion made in the Docs sidebar reaching docreview with no refresh |
| `extension-google/google-pages.spec.ts` | The extension's icons in a Google Drive file list, also after moving to another Drive view, its link on Google's "You need access" page, and nothing on non-Google pages |
| `extension-google/sheets-slides.spec.ts` | The extension with a Sheet and a Slides file open: thread info, navigation from Open, and a reply in the comment list reaching docreview |
| `extension-google/selection.spec.ts` | Comment selection kept in step between the doc tab and docreview, and navigation to a resolved comment |
| `app-multiuser/README.md` | How the two-user live tests work, their prerequisites and their Google API use |
| `app-multiuser/playwright.config.ts` | Config for two-user tests against real Google Docs (Next.js on port 3010, online mode) |
| `app-multiuser/fixtures.ts` | `owner` and `reviewer` test fixtures (docreview session + Google client each) |
| `app-multiuser/fixture-threads.spec.ts` | Read-only tests: each user's view of the static fixture docs, including view-only access |
| `app-multiuser/suggestion-roundtrip.spec.ts` | Suggestion round trips between two users: accept, reject, replies, edit access, withdrawn suggestion, cross-tab refresh |
| `app-multiuser/comment-roundtrip.spec.ts` | Comment round trips between two users: reply, resolve, and a reply returning an archived comment to the Inbox |
| `app-multiuser/read-state.spec.ts` | Suggestion read state as each user acts, and an archived doc returning to the Inbox |
| `app-multiuser/mentions.spec.ts` | @-mentions: Inbox placement, the Mentioned badge, muted threads, mentions on suggestion replies |
| `app-multiuser/access.spec.ts` | The reviewer losing and regaining access to a doc, and a file moved to the trash and restored |
| `app-multiuser/comments-page.spec.ts` | Show modes, filters, search and bulk actions on the comments page, against the static fixture threads |
| `app-multiuser/doc-list.spec.ts` | Doc list row for a doc with real threads: title, counts, archive and unarchive |
| `app-multiuser/suggestion-kinds.spec.ts` | How deletion, replacement and formatting suggestions are shown |
| `app-multiuser/thread-actions.spec.ts` | Thread actions from docreview that change the doc: edit and delete my comment, Reply & Archive, Accept with edit access |
| `app-multiuser/deleted-replies.spec.ts` | Read state and Inbox state when replies are deleted in the doc |
| `app-multiuser/doc-list-view.spec.ts` | Doc list page on the six fixture files: row contents, sorting, filters, search, row actions and toolbar |
| `app-multiuser/doc-dialogs.spec.ts` | Edit Document, Edit All (bulk edit) and Help dialogs |
| `app-multiuser/doc-list-state.ts` | Sets and clears a known doc list state (star, notes, labels, role, status) and doc list helpers for the specs that use the list |
| `app-multiuser/add-doc.spec.ts` | Adding docs from the Add page and the Add dialog, and the `/open` redirect |
| `app-multiuser/signed-out.spec.ts` | Without a session: app pages redirect to the login page and the API answers 401 |
| `app-multiuser/comments-detail.spec.ts` | Comments page header, default view, muting, more filters, row contents, thread panel controls, bulk actions and sort freeze |
| `app-multiuser/comments-misc.spec.ts` | Comments page count chips and row tint, the menu's Untrack and Delete & re-add, and a withdrawn suggestion |
| `app-multiuser/rich-doc.spec.ts` | Threads inside a table and in a child tab of the `rich` fixture doc |
| `app-multiuser/cross-tab.spec.ts` | Edits, labels and synced threads from one browser tab showing up in another tab without a reload |
| `app-multiuser/comments-view.ts` | Helpers that set the comments page's show mode and filters and check which fixture threads are shown |
| `app-multiuser/read-point.spec.ts` | Read state inside a thread: unread counts after a sync, the per-message read point, and the fold over read messages |
| `app-multiuser/load-dialog.spec.ts` | Load dialog: a Drive scan, the New and All views, and importing a selected file with label, notes and star |
| `app-multiuser/refresh-menu.spec.ts` | The doc list menu's Refresh selected, Refresh from Drive and Full refresh actions (Full refresh is answered by the test) |
| `app-multiuser/synced-attributes.spec.ts` | The fields docreview stores and serves for a doc and its comment threads after a sync |
| `app-multiuser/smart-unarchive.spec.ts` | Which activity returns an archived doc to the Inbox: suggestions, a resolve by someone else, muted threads and mentions |
| `app-multiuser/thread-panel-more.spec.ts` | The expanded thread's own status controls, a suggestion's row controls and author, links in comment text, and a failed edit |
| `app-multiuser/browser-cache.spec.ts` | The doc list's title cache in local storage: reuse on the next load, eviction of old entries, Clear cache, and a failed title request |
| `app-multiuser/tabs.spec.ts` | Comments and suggestions in both tabs of the two-tab fixture doc, with a reply and resolve on a second-tab comment |
| `app-multiuser/sheets-slides.spec.ts` | Comments on the Sheet and Slides fixture files, and the doc list's type icons and filters |
| `gmail_notifications/` | `.eml` + `.json` pairs for testing `parse-gmail-notification.ts` |
