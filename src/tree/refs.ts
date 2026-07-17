import type { UINode } from "./model.js";

/**
 * Assigns identity keys and stable refs to every node in a freshly normalized tree.
 *
 * Identity key precedence (per plan):
 *   1. role + identifier          — survives reordering and text changes
 *   2. role + label/text          — survives reordering
 *   3. role + structural path     — positional fallback
 * Duplicate keys within one snapshot get a "|n" occurrence suffix in DFS order,
 * so the nth duplicate in one snapshot aligns with the nth in the next.
 *
 * RefMap persists across snapshots for a device session: a node whose key was
 * seen before keeps its ref, so `tap(ref)` remains valid across polls.
 */
export class RefMap {
  private refsByKey = new Map<string, string>();
  private counter = 0;

  refFor(key: string): string {
    let ref = this.refsByKey.get(key);
    if (!ref) {
      ref = `e${++this.counter}`;
      this.refsByKey.set(key, ref);
    }
    return ref;
  }
}

export function assignRefs(root: UINode, refMap: RefMap): Map<string, UINode> {
  const seen = new Map<string, number>();
  const byRef = new Map<string, UINode>();

  const visit = (node: UINode, path: string) => {
    let base: string;
    if (node.identifier) {
      base = `${node.role}#${node.identifier}`;
    } else if (node.label || node.text) {
      base = `${node.role}@${node.label ?? node.text}`;
    } else {
      base = `${node.role}:${path}`;
    }
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    node.key = count === 0 ? base : `${base}|${count}`;
    node.ref = refMap.refFor(node.key);
    byRef.set(node.ref, node);
    node.children?.forEach((child, i) => visit(child, `${path}/${i}`));
  };

  visit(root, "0");
  return byRef;
}
