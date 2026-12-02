/**
 * Small Docs and Drive REST helpers for live tests and fixture setup.
 *
 * These call the REST endpoints directly because the comment and suggestion
 * requests (`insertComment`, `addCommentReply`, `acceptSuggestion`, suggest-mode
 * writes) are newer than the pinned `@googleapis/docs` types.
 *
 * All calls go through `call()`, which spaces requests out so a test run never
 * sends Google a burst of machine traffic.
 */

import type { OAuth2Client } from 'google-auth-library';

const DOCS = 'https://docs.googleapis.com/v1/documents';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';

/** Minimum gap between two Google API calls made by tests. */
const MIN_CALL_GAP_MS = 300;
let lastCallAt = 0;

async function call<T>(auth: OAuth2Client, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, data?: unknown): Promise<T> {
  const wait = lastCallAt + MIN_CALL_GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCallAt = Date.now();
  const res = await auth.request<T>({ url, method, data });
  return res.data;
}

// ── Response shapes (only the fields the tests read) ──

export interface ApiPost {
  postId: string;
  content?: string;
  author?: { displayName?: string; me?: boolean };
  suggestionAction?: string;
  commentAction?: string;
  deleted?: boolean;
}

export interface ApiSuggestionThread {
  suggestionId: string;
  status: 'OPEN' | 'ACCEPTED' | 'REJECTED';
  summaryText?: string;
  headPost: ApiPost;
  replies?: ApiPost[];
}

export interface ApiCommentThread {
  commentId: string;
  status: 'OPEN' | 'RESOLVED';
  headPost: ApiPost;
  replies?: ApiPost[];
}

interface ApiTextRun { startIndex?: number; textRun?: { content?: string } }
interface ApiTabProperties { tabId?: string; title?: string }
interface ApiBodyElement {
  paragraph?: { elements?: ApiTextRun[] };
  table?: { tableRows?: { tableCells?: { content?: ApiBodyElement[] }[] }[] };
}
export interface ApiTab {
  tabProperties?: ApiTabProperties;
  documentTab?: { body?: { content?: ApiBodyElement[] } };
  childTabs?: ApiTab[];
}

export interface ApiDocument {
  documentId: string;
  tabs?: ApiTab[];
  suggestions?: ApiSuggestionThread[];
  comments?: ApiCommentThread[];
}

export interface BatchUpdateResponse {
  replies?: {
    insertComment?: { commentThread?: ApiCommentThread };
    addCommentReply?: { post?: ApiPost };
    addDocumentTab?: { tabProperties?: ApiTabProperties };
  }[];
  suggestionResponses?: { createdSuggestionIds?: string[] }[];
  commentUpdateState?: string;
}

/** A range of the body text. Without `tabId` it is in the doc's first tab. */
export interface DocRange { startIndex: number; endIndex: number; tabId?: string }

// ── Drive ──

export type FileKind = 'document' | 'spreadsheet' | 'presentation';

/** Create an empty Google Doc, Sheet or Slides file owned by the caller. Returns its file ID. */
export async function createDoc(auth: OAuth2Client, title: string, kind: FileKind = 'document'): Promise<string> {
  const file = await call<{ id: string }>(auth, 'POST', `${DRIVE}?fields=id`, {
    name: title,
    mimeType: `application/vnd.google-apps.${kind}`,
  });
  return file.id;
}

/**
 * Upload a Markdown file (`text/markdown`, or the `text/x-markdown` some
 * clients send, not converted to a Google Doc) owned by the caller. Returns its file ID. The Docs editor opens it, but its
 * comments are only readable through the Docs API, and no API can add them.
 */
export async function uploadMarkdownFile(
  auth: OAuth2Client, title: string, text: string, mimeType: 'text/markdown' | 'text/x-markdown' = 'text/markdown',
): Promise<string> {
  const boundary = 'docreview-fixture';
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify({ name: title, mimeType }) +
    `\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n${text}\r\n--${boundary}--`;
  const res = await auth.request<{ id: string }>({
    url: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    data: body,
  });
  return res.data.id;
}

/** Every comment thread of a doc or Markdown file, from the Docs API (open and resolved). */
export async function listDocComments(auth: OAuth2Client, docId: string): Promise<ApiCommentThread[]> {
  const doc = await call<{ comments?: ApiCommentThread[] }>(auth, 'GET',
    `${DOCS}/${docId}?includeTabsContent=true&suggestionsViewMode=SUGGESTIONS_INLINE&commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED` +
    '&fields=comments(commentId,status,headPost(postId,content,author(displayName,me),commentAction),replies(postId,content,commentAction))');
  return doc.comments ?? [];
}

/** Share a doc with another user. Google sends no notification email. */
export async function shareDoc(
  auth: OAuth2Client, docId: string, email: string, role: 'reader' | 'commenter' | 'writer',
): Promise<void> {
  await call(auth, 'POST', `${DRIVE}/${docId}/permissions?sendNotificationEmail=false&fields=id`, {
    type: 'user', role, emailAddress: email,
  });
}

/**
 * Give another user exactly this role on a doc the caller owns, whether or not
 * the doc is shared with them now. Unlike sharing again, this also lowers a
 * higher role. Google sends no notification email.
 */
export async function setShareRole(
  auth: OAuth2Client, docId: string, email: string, role: 'reader' | 'commenter' | 'writer',
): Promise<void> {
  const { permissions } = await call<{ permissions?: { id: string; emailAddress?: string; role?: string }[] }>(
    auth, 'GET', `${DRIVE}/${docId}/permissions?fields=permissions(id,emailAddress,role)`,
  );
  const permission = permissions?.find((p) => p.emailAddress?.toLowerCase() === email.toLowerCase());
  if (!permission) return shareDoc(auth, docId, email, role);
  if (permission.role !== role) {
    await call(auth, 'PATCH', `${DRIVE}/${docId}/permissions/${permission.id}?fields=id`, { role });
  }
}

/**
 * Remove another user's access to a doc the caller owns. Returns false if the
 * doc wasn't shared with them.
 */
export async function unshareDoc(auth: OAuth2Client, docId: string, email: string): Promise<boolean> {
  const { permissions } = await call<{ permissions?: { id: string; emailAddress?: string }[] }>(
    auth, 'GET', `${DRIVE}/${docId}/permissions?fields=permissions(id,emailAddress)`,
  );
  const permission = permissions?.find((p) => p.emailAddress?.toLowerCase() === email.toLowerCase());
  if (!permission) return false;
  await call(auth, 'DELETE', `${DRIVE}/${docId}/permissions/${permission.id}`);
  return true;
}

/**
 * As a user the doc is shared with, wait until Google reports that they can
 * (or can't) comment on it. A change of role takes a moment to apply, and a
 * write that comes before it is judged by the old role.
 */
export async function waitForCommentAccess(auth: OAuth2Client, docId: string, canComment: boolean): Promise<void> {
  await waitForCapability(auth, docId, 'canComment', canComment);
}

/** The same wait for edit access, which a commenter doesn't have and an editor does. */
export async function waitForEditAccess(auth: OAuth2Client, docId: string, canEdit: boolean): Promise<void> {
  await waitForCapability(auth, docId, 'canEdit', canEdit);
}

async function waitForCapability(auth: OAuth2Client, docId: string, capability: 'canComment' | 'canEdit', wanted: boolean): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const file = await call<{ capabilities?: Record<string, boolean> }>(auth, 'GET', `${DRIVE}/${docId}?fields=capabilities(${capability})`)
      .catch(() => ({ capabilities: {} as Record<string, boolean> })); // no access at all
    if ((file.capabilities?.[capability] ?? false) === wanted) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Google still reports ${capability}=${!wanted} for the doc after the role change`);
}

/** When the caller last viewed the file, as Drive records it. Undefined if never. */
export async function viewedByMeTime(auth: OAuth2Client, docId: string): Promise<string | undefined> {
  return (await call<{ viewedByMeTime?: string }>(auth, 'GET', `${DRIVE}/${docId}?fields=viewedByMeTime`)).viewedByMeTime;
}

/** Move a doc the caller owns to the trash. */
export async function trashDoc(auth: OAuth2Client, docId: string): Promise<void> {
  await call(auth, 'PATCH', `${DRIVE}/${docId}?fields=id`, { trashed: true });
}

/** Take a doc the caller owns back out of the trash. */
export async function untrashDoc(auth: OAuth2Client, docId: string): Promise<void> {
  await call(auth, 'PATCH', `${DRIVE}/${docId}?fields=id`, { trashed: false });
}

// ── Drive comments ──
//
// Sheets and Slides have no API for anchored comments, so tests add theirs
// through the Drive API. Such a comment has no anchor in the file. Docreview
// reads and writes it the same way as an anchored one.

export interface DriveComment {
  id: string;
  content?: string;
  resolved?: boolean;
  replies?: { id: string; content?: string; action?: string; deleted?: boolean }[];
}

const DRIVE_COMMENT_FIELDS = 'id,content,resolved,replies(id,content,action,deleted)';

/** Add an unanchored comment to a file. Returns the comment ID. */
export async function addDriveComment(auth: OAuth2Client, fileId: string, content: string): Promise<string> {
  return (await call<{ id: string }>(auth, 'POST', `${DRIVE}/${fileId}/comments?fields=id`, { content })).id;
}

/** Reply on a comment, optionally resolving it with the same reply. */
export async function addDriveReply(
  auth: OAuth2Client, fileId: string, commentId: string, content: string, opts: { resolve?: boolean } = {},
): Promise<void> {
  await call(auth, 'POST', `${DRIVE}/${fileId}/comments/${commentId}/replies?fields=id`, {
    content, ...(opts.resolve ? { action: 'resolve' } : {}),
  });
}

/**
 * Change the text of a reply the caller wrote. `replyId` is the reply's post ID
 * from the Docs API: the Drive API uses the same ID for it.
 */
export async function editDriveReply(
  auth: OAuth2Client, fileId: string, commentId: string, replyId: string, content: string,
): Promise<void> {
  await call(auth, 'PATCH', `${DRIVE}/${fileId}/comments/${commentId}/replies/${replyId}?fields=id`, { content });
}

/** Read one comment with its replies. */
export function getDriveComment(auth: OAuth2Client, fileId: string, commentId: string): Promise<DriveComment> {
  return call<DriveComment>(auth, 'GET', `${DRIVE}/${fileId}/comments/${commentId}?fields=${DRIVE_COMMENT_FIELDS}`);
}

/** A file's comments that haven't been deleted (the first 100), with their text. */
export async function listDriveComments(auth: OAuth2Client, fileId: string): Promise<{ id: string; content?: string }[]> {
  const res = await call<{ comments?: { id: string; content?: string }[] }>(
    auth, 'GET', `${DRIVE}/${fileId}/comments?pageSize=100&fields=comments(id,content)`,
  );
  return res.comments ?? [];
}

/** Delete a comment the caller wrote, with its replies. (A file's owner can't delete another user's comment this way.) */
export async function deleteDriveComment(auth: OAuth2Client, fileId: string, commentId: string): Promise<void> {
  await call(auth, 'DELETE', `${DRIVE}/${fileId}/comments/${commentId}`);
}

// ── Docs: reading ──

/** Read a doc with its body (suggestions inline), suggestion threads and comment threads. */
export function getDoc(auth: OAuth2Client, docId: string): Promise<ApiDocument> {
  return call<ApiDocument>(
    auth, 'GET',
    `${DOCS}/${docId}?includeTabsContent=true&suggestionsViewMode=SUGGESTIONS_INLINE` +
    '&commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED',
  );
}

/**
 * Options for `expect.poll` on a read from Google that follows a write: Google
 * can return the old state for a second or two.
 */
export const GOOGLE_POLL = { intervals: [1000, 2000, 3000], timeout: 20_000 };

/**
 * The first tab's body text, with suggested insertions and deletions inline.
 * `base` is the document index of the first character, so the index of
 * `text[i]` is `base + i`. That holds for bodies made only of plain paragraphs.
 * The `rich` fixture doc has a table, so use `rangeInDoc` there.
 */
export function docText(doc: ApiDocument): { text: string; base: number } {
  const runs = (doc.tabs?.[0]?.documentTab?.body?.content ?? [])
    .flatMap((el) => el.paragraph?.elements ?? []);
  return {
    text: runs.map((r) => r.textRun?.content ?? '').join(''),
    base: runs[0]?.startIndex ?? 1,
  };
}

/**
 * The document range of the first occurrence of `needle` in `text`. Pass
 * `tabId` when `text` is the text of a tab other than the first.
 */
export function rangeOf(text: string, needle: string, base = 1, tabId?: string): DocRange {
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`"${needle}" not found in the document text`);
  return { startIndex: base + at, endIndex: base + at + needle.length, ...(tabId ? { tabId } : {}) };
}

/** Every tab of a doc, child tabs included, in reading order. */
export function allTabs(doc: ApiDocument): ApiTab[] {
  const walk = (tabs: ApiTab[] | undefined): ApiTab[] => (tabs ?? []).flatMap((t) => [t, ...walk(t.childTabs)]);
  return walk(doc.tabs);
}

/** The text runs of a tab's body, including those inside tables. */
function textRuns(tab: ApiTab): ApiTextRun[] {
  const walk = (content: ApiBodyElement[] | undefined): ApiTextRun[] => (content ?? []).flatMap((el) => [
    ...(el.paragraph?.elements ?? []),
    ...(el.table?.tableRows ?? []).flatMap((row) => (row.tableCells ?? []).flatMap((cell) => walk(cell.content))),
  ]);
  return walk(tab.documentTab?.body?.content);
}

/**
 * The document range of `needle`, searched in every tab and inside tables.
 * `needle` must lie within one run of text. The range names its tab.
 */
export function rangeInDoc(doc: ApiDocument, needle: string): DocRange {
  for (const tab of allTabs(doc)) {
    for (const run of textRuns(tab)) {
      const at = run.textRun?.content?.indexOf(needle) ?? -1;
      if (at >= 0 && run.startIndex !== undefined) {
        const start = run.startIndex + at;
        return { startIndex: start, endIndex: start + needle.length, tabId: tab.tabProperties?.tabId };
      }
    }
  }
  throw new Error(`"${needle}" not found in the document`);
}

/** The index where each cell of the first tab's first table starts, in reading order. */
export function tableCellStarts(doc: ApiDocument): number[] {
  const table = (doc.tabs?.[0]?.documentTab?.body?.content ?? []).find((el) => el.table)?.table;
  if (!table) throw new Error('the first tab has no table');
  return (table.tableRows ?? []).flatMap((row) => (row.tableCells ?? []).map((cell) => {
    const start = cell.content?.[0]?.paragraph?.elements?.[0]?.startIndex;
    if (start === undefined) throw new Error('a table cell has no paragraph to write in');
    return start;
  }));
}

// ── Docs: writing ──

/**
 * Send one `documents.batchUpdate`. With `suggest`, every edit in the batch is
 * made as a suggestion instead of a direct edit. Throws if Google reports that
 * a comment or suggestion in the batch was not saved.
 */
export async function batchUpdate(
  auth: OAuth2Client, docId: string, requests: object[], opts: { suggest?: boolean } = {},
): Promise<BatchUpdateResponse> {
  const res = await call<BatchUpdateResponse>(auth, 'POST', `${DOCS}/${docId}:batchUpdate`, {
    requests,
    ...(opts.suggest ? { writeControl: { writeMode: 'SUGGEST' } } : {}),
  });
  if (res.commentUpdateState?.startsWith('ALL_FAILED')) {
    throw new Error(`batchUpdate on ${docId}: comment update failed (${res.commentUpdateState})`);
  }
  return res;
}

// Request builders, to be passed to batchUpdate().

/** Insert text at an index, in the first tab unless `tabId` is given. */
export const insertTextReq = (index: number, text: string, tabId?: string) =>
  ({ insertText: { location: { index, ...(tabId ? { tabId } : {}) }, text } });

/** Add a tab to the doc. The response's reply has the new tab's ID (see `createdTabId`). */
export const addTabReq = (title: string, parentTabId?: string) =>
  ({ addDocumentTab: { tabProperties: { title, ...(parentTabId ? { parentTabId } : {}) } } });

/** Add a table at the end of the first tab's body. */
export const insertTableReq = (rows: number, columns: number) =>
  ({ insertTable: { rows, columns, endOfSegmentLocation: {} } });

export const deleteRangeReq = (range: DocRange) =>
  ({ deleteContentRange: { range } });

/** Make a range bold. In a suggest-mode batch this is a formatting suggestion. */
export const boldReq = (range: DocRange) =>
  ({ updateTextStyle: { range, textStyle: { bold: true }, fields: 'bold' } });

export const insertCommentReq = (range: DocRange, content: string) =>
  ({ insertComment: { range, content } });

/** Reply on a comment thread (`commentId`) or a suggestion thread (`suggestionId`). */
export const replyReq = (
  thread: { commentId: string } | { suggestionId: string },
  content?: string,
  commentAction?: 'RESOLVE' | 'REOPEN',
) => ({
  addCommentReply: {
    ...thread,
    post: { ...(content ? { content } : {}), ...(commentAction ? { commentAction } : {}) },
  },
});

/** Delete a reply the caller wrote, on a comment thread or a suggestion thread. */
export const deleteReplyReq = (thread: { commentId: string } | { suggestionId: string }, postId: string) =>
  ({ deleteCommentReply: { ...thread, postId } });

export const acceptSuggestionReq = (suggestionId: string) => ({ acceptSuggestion: { suggestionId } });
export const rejectSuggestionReq = (suggestionId: string) => ({ rejectSuggestion: { suggestionId } });
/** Withdraw a suggestion. Only its author can do this. */
export const deleteSuggestionReq = (suggestionId: string) => ({ deleteSuggestion: { suggestionId } });

/** The suggestion IDs a suggest-mode batch created, one per request in the batch. */
export function createdSuggestionIds(res: BatchUpdateResponse): string[] {
  return (res.suggestionResponses ?? []).map((r) => {
    const ids = r.createdSuggestionIds ?? [];
    if (ids.length !== 1) throw new Error(`expected one new suggestion per request, got ${ids.length}`);
    return ids[0];
  });
}

/**
 * Every suggestion ID a suggest-mode batch created, without duplicates. Use
 * this when the requests in a batch may fold into one suggestion, as a deletion
 * and an insertion at the same place do.
 */
export function allCreatedSuggestionIds(res: BatchUpdateResponse): string[] {
  return [...new Set((res.suggestionResponses ?? []).flatMap((r) => r.createdSuggestionIds ?? []))];
}

/** The ID of the tab a batch with one `addDocumentTab` request created. */
export function createdTabId(res: BatchUpdateResponse): string {
  const tabId = (res.replies ?? []).map((r) => r.addDocumentTab?.tabProperties?.tabId).find(Boolean);
  if (!tabId) throw new Error('the batch created no tab');
  return tabId;
}

/** The comment thread IDs a batch of `insertComment` requests created, in request order. */
export function createdCommentIds(res: BatchUpdateResponse): string[] {
  return (res.replies ?? [])
    .map((r) => r.insertComment?.commentThread?.commentId)
    .filter((id): id is string => !!id);
}
