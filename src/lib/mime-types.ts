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

/** Every type that can be added as a doc. */
export const SUPPORTED_MIME_TYPES: ReadonlySet<string> = new Set(Object.values(GoogleMimeType));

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
  return mimeType === GoogleMimeType.Markdown;
}

/** Why a thread on such a file can't be changed from docreview. Shown in the
 *  thread panel and returned by the write routes. */
export const DOCS_API_COMMENTS_READ_ONLY =
  "Google doesn't allow apps to change comments on Markdown files. Reply to them, resolve them or edit them in Google Docs.";
