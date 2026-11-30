import { SuggestionType } from "@prisma/client";

/**
 * Google's own labels for what a suggestion does. The same strings appear in
 * Gmail notification emails and in the Docs API suggestion threads'
 * `summaryText` ("Add: “x”"), so both sources branch on this one vocabulary.
 *
 * Not a closed set at the source: anything that isn't a text change ("Format",
 * "Add link", …) is normalized to `Other`, and a suggestion whose details
 * weren't visible carries its own label, so parsed values stay `string`.
 */
export const SuggestionLabel = {
  Add: "Add",
  Delete: "Delete",
  Replace: "Replace",
  Other: "Other",
} as const;

export type SuggestionLabel = (typeof SuggestionLabel)[keyof typeof SuggestionLabel];

/** Maps a suggestion label (Gmail notification action, or the label in a Docs
 *  API `summaryText`) to the canonical `SuggestionType`. */
export function gmailActionToSuggestionType(action: string): SuggestionType {
  switch (action) {
    case SuggestionLabel.Add: return SuggestionType.INSERT;
    case SuggestionLabel.Delete: return SuggestionType.DELETE;
    case SuggestionLabel.Replace: return SuggestionType.EDIT;
    default: return SuggestionType.OTHER;
  }
}
