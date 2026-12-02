# AGENTS.md

This file provides guidance to agents when working with code in this
repository. See `README.md` for setup instructions and available commands.

## Running Commands

Node 20 is required (provided by nvm via `~/.profile`).

After any schema change, restart the dev server — Next.js holds the Prisma client in memory
and won't pick up the regenerated client until restart.

## Architecture

See `docs/*.md` for detailed architecture docs — keep them in sync with behavior changes:
- `docs/api-routes.md` — API route reference, Google API vs Prisma-only, comparison tables
- `docs/architecture.md` — high-level system architecture overview
- `docs/file-index.md` — one-line descriptions of every source file, grouped by layer
- `docs/refresh.md` — full refresh flow (Drive sync, deletion detection, comment sync, UI update)
- `docs/comment-tracking.md` — comment status logic, unarchive rules, filter behavior
- `docs/suggestions.md` — suggestion sync via Docs API, limitations

**Offline mode:** `OFFLINE_MODE=true` disables Google OAuth/API — see `src/lib/offline.ts`.
Uses CredentialsProvider + JWT sessions. `getDriveClient()` throws `OfflineModeError`.

**Schema notes:** PostgreSQL is required. Enum types are used for `Doc.role`, `Doc.status`,
`Comment.type`, `Comment.suggestionType`, and `Comment.status`. Prisma 5 is pinned (Prisma 7
dropped `url = env(...)` support in schema.prisma).

**Comments vs suggestions:** Comments and suggestions on docs are handled differently,
using different APIs and different IDs.  See `docs/comment-tracking.md` and
`docs/suggestions.md` for details.

## Workflow Rules

- **Documentation**:
    - Keep `docs/*.md` design documents in sync with behavioral changes.
    - Update `docs/file-index.md` when adding, renaming, or removing source files. This is just a brief statement of what the file contains, not a list of everything in it or details of how the code works.
    - When adding or changing user-facing functionality, review and update the help pages in `public/help/*.md` to keep them accurate. See `public/help/pages.json` for the page list.
- **Database Safety**:
    - Ask for human review before making database schema changes or manual data updates.
    - Never run DDL or DML (updates/alters) directly on PostgreSQL; use Prisma migrations or ask for permission to run these.
    - **Querying**: Use `scripts/query_database.sh` for read-only queries. It connects via a readonly PostgreSQL user (`docreview_ro`) so it cannot accidentally modify data.
      ```bash
      scripts/query_database.sh "SELECT count(*) FROM docs"
      scripts/query_database.sh -x "SELECT * FROM docs LIMIT 3"  # expanded display
      scripts/query_database.sh --schema                         # all table schemas
      scripts/query_database.sh --schema comments                # one table's schema
      scripts/query_database.sh -f query.sql                     # from file
      ```
- **Commit Preparation**:
  - Run `pnpm test` and `pnpm typecheck` before committing code.
  - Ensure `README.md` is updated if setup or debugging commands change.
  - Include all significant changes in the commit message.

## Development Conventions

### Authentication & Authorization
- **Consistency**: Always use `getValidSession()` or `requireAuth()` from `src/lib/auth-utils.ts` instead of raw `auth()` calls to ensure consistency between online and offline modes.
- **Server Components**: For protected pages in the App Router, call `requireAuth()` at the top of the Server Component.

### Database
- **Prisma**: Prisma 5 is pinned; do not upgrade to Prisma 7 without verifying support for `url = env(...)` in the schema.
- **State**: Schema changes or regeneration of the Prisma client require a dev server restart, as Next.js holds the client in memory.

### Testing
- **Unit tests**: Write tests for all non-trivial logic. Uses **Vitest**. Mock the Prisma client using `src/lib/__mocks__/prisma.ts`.
- **No usernames or tool names in code, docs, or tests**: Don't put real usernames in source code, documentation, or test string constants. Don't use tool names like "Playwright" or "Claude" in content that gets pushed to live services (Google Docs comments, Drive API calls, etc.) — it looks odd to anyone browsing the doc's history.
- **UI tests (Playwright)**: Live in `testing/` with suites in subdirectories (e.g., `testing/app-offline/`). Run against a separate `docreview_test` database on port 3010. Not part of the pre-commit hook (slower). Run with:
  ```bash
  scripts/run-test.sh testing/app-offline/labels.spec.ts           # one test file
  scripts/run-test.sh testing/app-offline/                         # whole suite
  scripts/run-test.sh testing/app-offline/labels.spec.ts --headed  # visible browser
  pnpm test:e2e                                                    # all suites
  ```
  See `testing/README.md` for setup and details.
- **Live Google tests**: `testing/app-live/`, `testing/app-multiuser/` and `testing/extension-google/` call real Google APIs as real test accounts, so they are not part of `pnpm test:e2e`. Run them on demand, one file at a time while iterating. Never script the Google sign-in: sessions come from a manual login (see `testing/app-multiuser/README.md`). Reuse the fixture docs from `testing/setup-fixtures.ts` instead of creating documents.
- **E2E tests for new behavior**: When adding or changing user-facing behavior, add or update an e2e test for it in the same change, whenever that is practical. Pick the suite by what the behavior needs:
    - `testing/app-offline/` for UI that needs no Google data.
    - `testing/app-multiuser/` for behavior that depends on real comments, suggestions, sharing or a second user.
    - `testing/extension-google/` for behavior of the Chrome extension on Google pages.
  Run the new test and see it pass before reporting the work as done. Unit tests alone don't show that a feature works in the app.
- **Check your own work in the running app**: While developing a feature or a fix, try it in the app yourself with the `test-ui` skill (the test server, the test users and the fixture docs) before handing it over. Don't ask the user to test by hand what you can check this way. Report what you checked and what you could not.
- **Test coverage tracking**: `testing/TODO.md` lists user-facing behaviors with their e2e coverage. Check an item off when a test covers it, and name the spec in the section's "Files:" line. Add an unchecked entry only for behavior that a test can't practically cover in the same change, with the reason (for example, it needs a Gmail notification, or a failure that real Google can't be made to produce).

### UI Controls
- **Tooltips**: All buttons, filter controls, and column headings should have a `title` attribute providing a brief description of what the control does. When adding new controls, always include a tooltip. For toggle buttons with two states (e.g., Archive/Unarchive), use a dynamic title that reflects the current action.

### Cross-Tab Live Sync
- **Every page** must use `useCrossTabListener` from `src/lib/cross-tab.ts` to stay in sync when other tabs broadcast changes (label edits, doc adds, etc.).
- When a page mutates shared data (docs, labels, comments), call `broadcastChange()` so other open tabs refresh.
- The listener callback should re-fetch the data the page depends on (e.g., `/api/labels` for the add page, both `/api/docs` and `/api/labels` for the doc list).
- When adding a new page, verify cross-tab sync works: open the page in two tabs, make a change in one, and confirm the other updates.

### Google Drive API Error Handling
- **API routes**: Every catch block around Drive API calls must check `invalidGrantResponse(err)` from `google-drive.ts` before returning a generic 502. This returns a 401 with a clear reauth message when the OAuth token has expired.
- **HTTP status checks**: Use `isDriveErrorCode(err, 404)` / `isDriveErrorCode(err, 403)` from `google-drive.ts` instead of raw `err.code === 404` — handles both numeric and string `err.code` and falls back to `err.status`. Use `getDriveErrorCode(err)` when you need the numeric code for logging. Avoid `catch (err: any)`; use plain `catch (err)` with these helpers.
- **403/404 are expected outcomes** (file deleted, trashed, or access revoked), not failures: handle them explicitly in every catch block around a Drive/Docs call, log with `logWarning` (never `logError`), and return an empty-but-successful result on read paths / the real 403 or 404 status on write paths, never a blanket 502. A 404 is ambiguous — Drive returns it for both "deleted" and "you can't see this" — so only the refresh route infers `Doc.accessState` from it (see `docs/access-states.md`). Write routes should use `writeErrorResponse()` from `src/lib/write-errors.ts`, which handles these cases with per-route messages.
- **Client components**: Use `apiFetch()` from `src/lib/api-fetch.ts` instead of raw `fetch()` for any request to a Drive-backed API route. It intercepts 401 responses, shows a single deduplicated reauth toast, and throws `ApiAuthError`.
- **Catch blocks**: When a catch block shows a `toast.error`, guard it with `if (!isAuthError(err))` so generic error toasts are suppressed when the real cause is an expired token — otherwise the user sees duplicate/confusing toasts.

### Logging
- **Errors:** Use `logError(message, ...args)` from `src/lib/log.ts` — prints red with `ERROR:` prefix via `console.error`.
- **Warnings:** Use `logWarning(message, ...args)` from `src/lib/log.ts` — prints yellow with `WARNING:` prefix via `console.warn`.
- **Info:** Use `logInfo(message, ...args)` from `src/lib/log.ts` — wraps `console.log` and writes to daily log files.
- **Never** use raw `console.log()`, `console.error()`, or `console.warn()` in application code; always use the helpers in `log.ts`.
- **Prefix** every log message with a bracketed tag: `[Drive]`, `[Gmail]`, `[Sync]`, `[Comments]`, `[Suggestions]`, `[Scan]`, `[Refresh]`, `[Prisma]`, `[Auth]`, `[API]`, `[GmailRefresh]`, `[Docs]`, `[Metadata]`, `[ViewedPin]`.
- **Include timing** for external API calls: `(${Date.now() - t0}ms)`.
- **No PII in logs**: Never log document titles, user/owner names, email subjects, or comment content. Use Google Doc IDs instead of titles. The logged-in user's own email is the only exception (e.g., auth denial logs).
- Client-side toasts don't need corresponding `console.log` — the server-side API route already logs the operation or error.
- **File logging:** All log calls also write to `logs/docreview-YYYY-MM-DD.log` (PST dates). Each line has format: `TIMESTAMP REQUEST_ID LEVEL MESSAGE args`. Log files auto-rotate daily and are cleaned up after 14 days. `logSilent(message, ...args)` writes to the file only (no console output).
- **Request IDs:** Every API route handler must be wrapped in `runWithRequestId("METHOD", req, async () => { ... })` from `src/lib/request-context.ts`. This extracts the URL and client context ID from the request, assigns an 8-char hex ID that tags all log lines within that request, and logs the status of any 4xx or 5xx response. When adding a new route handler, always add this wrapper.
- **Reading logs for debugging:** Use `tail -50 logs/docreview-*.log` to see recent log messages. To trace a single request, find its 8-char ID and `grep` for it: `grep 'a1b2c3d4' logs/docreview-*.log`. To find errors: `grep 'ERROR' logs/docreview-*.log`. To see all activity for a tag: `grep '\[Sync\]' logs/docreview-*.log`.

### Code Logic
- **Documentation**: Where code has subtle or surprising logic, add comments to explain the "why" and intended behavior.
- **Enums over strings**: Use Prisma-generated enum types (`DocStatus`, `CommentStatus`, `DocRole`, etc.) in function signatures instead of `string`. This catches invalid values at compile time.

## Planning vs Implementation
When the user asks you to implement something, start coding quickly. Do NOT
spend the entire session planning unless explicitly asked for a plan. If a plan
is needed, keep it concise (bullet points, not paragraphs) and confirm with the
user before elaborating further. Default to action over planning.

## Git & Commits
- When committing, include ALL relevant changed files — check `git status` before committing to avoid missing files like TODO.md, documentation, or new files.
- Always update the file index (if one exists) when adding or renaming files.

## Code Changes
- Use the file index to help find relevant files.
- When changing behavior, read existing design docs to understand previous designs and intentions.  Ask questions if unsure if we should change those requirements.
- When the user asks for a change, apply it consistently to ALL similar patterns (e.g., if optimizing bulk inserts for comments, also apply to suggestions).
- Do NOT drop or overwrite existing content in files like README.md — preserve what's there and add to it.
- When similar logic occurs on multiple parallel paths, use common helper methods when possible, to ensure the logic stays consistent.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
