import type { UINode } from "./model.js";
import { queryTree } from "./render.js";

/**
 * Button-label vocabularies for alert intents, ordered by preference.
 * Matching is case-insensitive and exact-first, then prefix ("Allow While
 * Using App" matches "allow"). Covers iOS system dialogs, Android permission
 * dialogs (often ALL-CAPS), and common in-app patterns.
 */
const ACCEPT_LABELS = [
  "allow",
  "ok",
  "open",
  "yes",
  "accept",
  "agree",
  "continue",
  "confirm",
  "save",
  "install",
  "update",
];
const DISMISS_LABELS = [
  "cancel",
  "don't allow",
  "dont allow",
  "deny",
  "no",
  "not now",
  "dismiss",
  "close",
  "later",
  "no thanks",
  "skip",
];

export type AlertAction = "accept" | "dismiss";

export interface AlertMatch {
  button: UINode;
  /** Buttons that were considered (for the "which alert?" report). */
  candidates: UINode[];
}

function label(node: UINode): string {
  // Normalize typographic apostrophes: iOS renders "Don’t Allow" (U+2019).
  return (node.label ?? node.text ?? "").trim().toLowerCase().replace(/[’‘]/g, "'");
}

/**
 * Find the button to tap for an alert intent. Preference order:
 *   1. buttons inside a role:"alert" container (a real modal),
 *   2. any button on screen matching the vocabulary — system dialogs
 *      (e.g. SpringBoard's "Open in …?") don't always carry the alert role.
 * Returns null when nothing matches; the caller reports the current tree.
 */
export function findAlertButton(
  tree: UINode,
  action: AlertAction,
  buttonText?: string,
): AlertMatch | null {
  const alertContainers = queryTree(tree, { role: "alert" });
  const scopes = alertContainers.length ? alertContainers : [tree];

  for (const scope of scopes) {
    const buttons = queryTree(scope, { role: "button" }).filter((b) => label(b).length > 0);
    if (buttons.length === 0) continue;

    if (buttonText) {
      const wanted = buttonText.trim().toLowerCase();
      const exact = buttons.find((b) => label(b) === wanted);
      const partial = exact ?? buttons.find((b) => label(b).includes(wanted));
      if (partial) return { button: partial, candidates: buttons };
      continue;
    }

    const vocabulary = action === "accept" ? ACCEPT_LABELS : DISMISS_LABELS;
    for (const term of vocabulary) {
      const exact = buttons.find((b) => label(b) === term);
      const prefix = exact ?? buttons.find((b) => label(b).startsWith(term));
      if (prefix) return { button: prefix, candidates: buttons };
    }
  }
  return null;
}
