// /agents as the team (program#393 journey 9, design-head): the agents the viewer answers for as
// auth keeps their tree, each under the one that leads it. What's ready for the person stands out on
// its own row wherever it is, and a folded level says how many below it are ready, so folding never
// hides one. Pure: test/agent-tree.test.ts.
import type { TreeNode } from "./tree";

/** Every node of `nodes` and below, depth first. */
export function flatten(nodes: readonly TreeNode[]): TreeNode[] {
  return nodes.flatMap((n) => [n, ...flatten(n.below)]);
}

/** How many of those below `n` (not `n` itself) `is` holds for. */
export function countBelow(
  n: TreeNode,
  is: (node: TreeNode) => boolean,
): number {
  return flatten(n.below).filter(is).length;
}

/**
 * The tree cut to the nodes `keep` holds for and the path down to each, so a filtered tree still
 * reads as a tree: a leader that isn't kept stays when one below it is.
 */
export function prune(
  nodes: readonly TreeNode[],
  keep: (node: TreeNode) => boolean,
): TreeNode[] {
  return nodes.flatMap((n) => {
    const below = prune(n.below, keep);
    return keep(n) || below.length > 0 ? [{ ...n, below }] : [];
  });
}

/** The tree without revoked agents; one revoked agent's reports move up to its place. */
export function withoutRevoked(nodes: readonly TreeNode[]): TreeNode[] {
  return nodes.flatMap((n) => {
    const below = withoutRevoked(n.below);
    return n.revoked ? below : [{ ...n, below }];
  });
}
