// Push policy on top of transport: writer ref scoping, protected refs, review refs.
import { matchesAny } from "./patterns";
import type { Access } from "./registry";
import { ZERO_ID } from "./wire";

/** `refs/for/<branch>[%topic=<t>]` → the review's target branch and topic. */
export function reviewTarget(ref: string): { target: string; topic: string | null } | null {
  if (!ref.startsWith("refs/for/")) return null;
  let rest = ref.slice("refs/for/".length);
  let topic: string | null = null;
  const pct = rest.indexOf("%");
  if (pct >= 0) {
    for (const kv of rest.slice(pct + 1).split(",")) if (kv.startsWith("topic=")) topic = kv.slice(6);
    rest = rest.slice(0, pct);
  }
  if (!rest) return null;
  return { target: rest.startsWith("refs/") ? rest : `refs/heads/${rest}`, topic };
}

/** Why `c` may not be applied as a direct ref update, or null. Reviews are checked here too. */
export function pushPolicy(c: { ref: string; new: string }, access: Access, kind: string | undefined): string | null {
  if (c.ref.startsWith("refs/for/")) {
    if (!reviewTarget(c.ref)) return "bad review ref; push to refs/for/<branch>";
    if (c.new === ZERO_ID) return "nothing to delete: refs/for/* is not stored";
    if (kind !== "commit") return "a review must point to a commit";
    return null;
  }
  if (c.ref.startsWith("refs/reviews/")) return "refs/reviews/* is managed by the server";
  if (access.refs && !matchesAny(c.ref, access.refs)) return "not permitted: outside this agent's ref scope";
  if (matchesAny(c.ref, access.protected)) {
    const short = c.ref.replace(/^refs\/heads\//, "");
    return `protected: merge a review instead (git push origin HEAD:refs/for/${short})`;
  }
  return null;
}
