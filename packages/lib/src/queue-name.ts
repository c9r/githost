// Which of its queues a Workers Queue batch came from. The code and the resource lists call a queue
// `githost-<x>`; an instance's is `<prefix>-<x>` (scripts/selfhost-system.ts --prefix), and a batch
// carries the deployed name. A consumer that matched its own spelling alone would take nothing on a
// prefixed instance, and local development, which has no prefix, can't show it (githost.ai,
// 2026-12-15). Pure.

const OURS = "githost-";

/** The one of `names` (each `githost-<x>`) that `queue` is on any instance, or undefined. */
export function queueNamed<N extends string>(
  queue: string,
  names: readonly N[],
): N | undefined {
  return names.find((n) => {
    if (queue === n) return true;
    const rest = n.startsWith(OURS) ? n.slice(OURS.length) : n;
    return queue.endsWith(`-${rest}`);
  });
}
