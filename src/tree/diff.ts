import { byKey, type UINode } from "./model.js";
import { describeNode } from "./render.js";

/** Frame moves smaller than this (px) are jitter, not changes. */
const FRAME_JITTER_PX = 2;

export interface NodeChange {
  key: string;
  ref: string;
  node: UINode;
  what: ("text" | "label" | "states" | "frame")[];
  before: { text?: string; label?: string; states?: string[] };
  after: { text?: string; label?: string; states?: string[] };
}

export interface TreeDiff {
  appeared: UINode[];
  disappeared: UINode[];
  changed: NodeChange[];
}

export function diffTrees(oldRoot: UINode | null, newRoot: UINode): TreeDiff {
  const oldMap = oldRoot ? byKey(oldRoot) : new Map<string, UINode>();
  const newMap = byKey(newRoot);

  const appeared: UINode[] = [];
  const disappeared: UINode[] = [];
  const changed: NodeChange[] = [];

  for (const [key, node] of newMap) {
    const prev = oldMap.get(key);
    if (!prev) {
      appeared.push(node);
      continue;
    }
    const what: NodeChange["what"] = [];
    if ((prev.text ?? "") !== (node.text ?? "")) what.push("text");
    if ((prev.label ?? "") !== (node.label ?? "")) what.push("label");
    if ((prev.states ?? []).join(",") !== (node.states ?? []).join(",")) what.push("states");
    if (
      Math.abs(prev.frame.x - node.frame.x) > FRAME_JITTER_PX ||
      Math.abs(prev.frame.y - node.frame.y) > FRAME_JITTER_PX
    )
      what.push("frame");
    if (what.length) {
      changed.push({
        key,
        ref: node.ref,
        node,
        what,
        before: { text: prev.text, label: prev.label, states: prev.states },
        after: { text: node.text, label: node.label, states: node.states },
      });
    }
  }
  for (const [key, node] of oldMap) {
    if (!newMap.has(key)) disappeared.push(node);
  }

  return { appeared, disappeared, changed };
}

export function isEmptyDiff(diff: TreeDiff): boolean {
  return diff.appeared.length === 0 && diff.disappeared.length === 0 && diff.changed.length === 0;
}

/** Keys touched by a diff — the volatility tracker's input. */
export function touchedKeys(diff: TreeDiff): Set<string> {
  const keys = new Set<string>();
  for (const n of diff.appeared) keys.add(n.key);
  for (const n of diff.disappeared) keys.add(n.key);
  for (const c of diff.changed) keys.add(c.key);
  return keys;
}

/** Drop changes to volatile elements (clocks, spinners) from a diff. */
export function filterDiff(diff: TreeDiff, isVolatile: (key: string) => boolean): TreeDiff {
  return {
    appeared: diff.appeared.filter((n) => !isVolatile(n.key)),
    disappeared: diff.disappeared.filter((n) => !isVolatile(n.key)),
    changed: diff.changed.filter((c) => !isVolatile(c.key)),
  };
}

/** Render a diff as short human/agent-readable sentences. */
export function renderDiff(diff: TreeDiff): string {
  // Only report top-level lines: a node whose ancestor also appeared (or
  // disappeared) is implied by the ancestor's line.
  const descendantsOf = (nodes: UINode[]): Set<string> => {
    const keys = new Set<string>();
    const stack = nodes.flatMap((n) => n.children ?? []);
    while (stack.length) {
      const child = stack.pop()!;
      keys.add(child.key);
      stack.push(...(child.children ?? []));
    }
    return keys;
  };

  const rendered: string[] = [];
  const appearedDescendants = descendantsOf(diff.appeared);
  for (const node of diff.appeared) {
    if (appearedDescendants.has(node.key)) continue;
    const childCount = (node.children ?? []).length;
    rendered.push(`+ ${describeNode(node)} appeared${childCount ? " (with children)" : ""}`);
  }

  const disappearedDescendants = descendantsOf(diff.disappeared);
  for (const node of diff.disappeared) {
    if (disappearedDescendants.has(node.key)) continue;
    rendered.push(`- ${describeNode(node)} disappeared`);
  }
  for (const c of diff.changed) {
    const parts: string[] = [];
    if (c.what.includes("text")) parts.push(`text: ${JSON.stringify(c.before.text ?? "")} → ${JSON.stringify(c.after.text ?? "")}`);
    if (c.what.includes("label")) parts.push(`label: ${JSON.stringify(c.before.label ?? "")} → ${JSON.stringify(c.after.label ?? "")}`);
    if (c.what.includes("states")) parts.push(`states: [${(c.before.states ?? []).join(",")}] → [${(c.after.states ?? []).join(",")}]`);
    if (c.what.includes("frame")) parts.push("moved");
    rendered.push(`~ ${describeNode(c.node)} ${parts.join("; ")}`);
  }
  return rendered.length ? rendered.join("\n") : "(no changes)";
}
