/**
 * The MIME types this app tracks: Google Workspace types plus Markdown.
 * Client-safe (no Drive imports), so both server code and components can use
 * the same constants instead of repeating the literal strings.
 */
export const GoogleMimeType = {
  Doc: "application/vnd.google-apps.document",
  Sheet: "application/vnd.google-apps.spreadsheet",
  Slides: "application/vnd.google-apps.presentation",
  Markdown: "text/markdown",
} as const;

export type GoogleMimeType = (typeof GoogleMimeType)[keyof typeof GoogleMimeType];

/**
 * Other MIME types Drive stores for a kind of file docreview tracks, each with
 * the type docreview records instead. Drive keeps whatever type the uploader
 * declared: some clients send `text/x-markdown` for a `.md` file, and the Docs
 * editor opens it as Markdown, the same as `text/markdown`.
 */
const MIME_TYPE_ALIASES: Readonly<Record<string, GoogleMimeType>> = {
  "text/x-markdown": GoogleMimeType.Markdown,
};

/** The type docreview records for a Drive MIME type: an alias becomes its main type. */
export function normalizeMimeType(mimeType: string): string;
export function normalizeMimeType(mimeType: string | null | undefined): string | null | undefined;
export function normalizeMimeType(mimeType: string | null | undefined): string | null | undefined {
  return (mimeType && MIME_TYPE_ALIASES[mimeType]) || mimeType;
}

/** Every Drive MIME type that can be added as a doc, aliases included. Drive
 *  queries list these. */
export const SUPPORTED_MIME_TYPES: ReadonlySet<string> = new Set([
  ...Object.values(GoogleMimeType),
  ...Object.keys(MIME_TYPE_ALIASES),
]);

/** Short label shown in the UI ("Docs", "Sheets", "Slides", "Markdown"). */
export const MIME_TYPE_LABELS = {
  [GoogleMimeType.Doc]: "Docs",
  [GoogleMimeType.Sheet]: "Sheets",
  [GoogleMimeType.Slides]: "Slides",
  [GoogleMimeType.Markdown]: "Markdown",
} as const satisfies Record<GoogleMimeType, string>;

/** Label for a MIME type that may be anything — falls back to the raw value. */
export function mimeTypeLabel(mimeType: string): string {
  return (MIME_TYPE_LABELS as Record<string, string>)[mimeType] ?? mimeType;
}

/**
 * Whether a file's comments come from the Docs API's `comments[]` instead of
 * Drive's comments API. True for Markdown files: Drive's comments API doesn't
 * see the comments made on them in the Docs editor (see docs-api-comments.ts).
 * No API can change those comments, so docreview shows them read-only.
 */
export function commentsFromDocsApi(mimeType: string | null | undefined): boolean {
  return normalizeMimeType(mimeType) === GoogleMimeType.Markdown;
}

/** Why a thread on such a file can't be changed from docreview. Shown in the
 *  thread panel and returned by the write routes. */
export const DOCS_API_COMMENTS_READ_ONLY =
  "Google doesn't allow apps to change comments on Markdown files. Reply, resolve or edit them in Google Docs.";

/**
 * Whether the comments page asks the browser extension, from an open tab of
 * the file, whether each thread's text was deleted and which tab it's in. True
 * for Sheets and Slides, the types Google's APIs give no anchor state for.
 * Docs and Markdown files get it from the Docs API (see `fetchDocData`).
 */
export function threadStateFromExtension(mimeType: string | null | undefined): boolean {
  return mimeType === GoogleMimeType.Sheet || mimeType === GoogleMimeType.Slides;
}
