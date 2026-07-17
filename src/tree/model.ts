export interface Frame {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type NodeState = "disabled" | "focused" | "selected" | "checked";

export interface UINode {
  /** Stable within a device session via RefMap ("e12"). Empty until assignRefs runs. */
  ref: string;
  /** Identity key used for ref stability and diff alignment. Set by assignRefs. */
  key: string;
  role: string;
  label?: string;
  text?: string;
  identifier?: string;
  frame: Frame;
  states?: NodeState[];
  children?: UINode[];
}

export const INTERACTIVE_ROLES = new Set([
  "button",
  "textfield",
  "switch",
  "checkbox",
  "slider",
  "link",
  "cell",
  "tab",
  "picker",
]);

export function makeNode(partial: Omit<UINode, "ref" | "key">): UINode {
  return { ref: "", key: "", ...partial };
}

/** Depth-first walk over a tree. */
export function walk(node: UINode, fn: (node: UINode, depth: number) => void, depth = 0): void {
  fn(node, depth);
  for (const child of node.children ?? []) walk(child, fn, depth + 1);
}

/** Flatten a tree into a key → node map (assignRefs must have run). */
export function byKey(root: UINode): Map<string, UINode> {
  const map = new Map<string, UINode>();
  walk(root, (n) => map.set(n.key, n));
  return map;
}
