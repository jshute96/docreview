import { cn, formatDateFriendly, isUnparseableDateString } from "@/lib/utils";

/**
 * Renders a timestamp using the app-wide friendly format (see formatDateFriendly).
 *
 * This is the one place free-form date strings are dealt with: `date` accepts a
 * `Date` (a Prisma/DB column) or a `string` (a timestamp that crossed a JSON
 * boundary, where `Date` doesn't survive — e.g. CommentThread.createdTime,
 * an ISO string on every path except an unresolvable scraped timestamp), and
 * the string is screened and converted here so the
 * formatting helpers in utils.ts only ever see real Dates. `null` (or "")
 * renders an em dash. The span never wraps; `className` adds classes to it.
 */
export function FriendlyDate({ date, className }: { date: Date | string | null; className?: string }) {
  // whitespace-nowrap: in an auto-layout table a narrow column would otherwise
  // wrap the date at the hyphen ("2026-11-" / "25") or the space ("Sun," / "18:50").
  const cls = cn("whitespace-nowrap", className);
  let parsed: Date | null = null;
  if (typeof date === "string") {
    // Backstop, expected never to fire: every timestamp source we use gives real
    // dates (the DOM-scraped relative times this guarded against are no longer
    // displayed). A string that arrives here still unresolved is shown as-is
    // rather than converted — an unparseable one would make Intl throw, and a
    // year-less one like "6:29 PM Feb 21" would silently format as year 2001
    // (how V8 parses it).
    if (date && isUnparseableDateString(date)) {
      return <span className={cls}>{date}</span>;
    }
    parsed = date ? new Date(date) : null; // "" means no date, same as null
  } else {
    parsed = date;
  }
  const { text, tooltip } = formatDateFriendly(parsed);
  // suppressHydrationWarning: formatDateFriendly compares the date against "now",
  // so a server render just before midnight ("18:47") and a client hydration just
  // after it ("Thu, 18:47") legitimately disagree. Without this, React treats the
  // difference as a hydration failure and re-renders the whole page tree on the
  // client, which also breaks the pre-hydration inline scripts (see HideUntilTitles).
  // Note React does not repair a suppressed mismatch: the server's text stays on
  // screen until something re-renders this span, so on the rare load that straddles
  // midnight the date reads as it did a moment earlier. It also silences any other
  // mismatch inside this span — acceptable because "now" is the only thing that can
  // differ here, the timezone being pinned to America/Los_Angeles on both sides.
  return <span suppressHydrationWarning className={cls} title={tooltip || undefined}>{text}</span>;
}
