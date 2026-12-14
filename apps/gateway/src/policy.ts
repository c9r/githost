// Push policy on top of transport: writer ref scoping, protected refs, review refs.
import type { Authorized } from "./auth/authorize";
import { ZERO_ID } from "./wire";

/** `refs/for/<branch>[%topic=<t>]` → the review's target branch and topic. */
export function reviewTarget(
  ref: string,
): { target: string; topic: string | null } | null {
  if (!ref.startsWith("refs/for/")) return null;
  let rest = ref.slice("refs/for/".length);
  let topic: string | null = null;
  const pct = rest.indexOf("%");
  if (pct >= 0) {
    for (const kv of rest.slice(pct + 1).split(","))
      if (kv.startsWith("topic=")) topic = kv.slice(6);
    rest = rest.slice(0, pct);
  }
  if (rest === "") return null;
  return {
    target: rest.startsWith("refs/") ? rest : `refs/heads/${rest}`,
    topic,
  };
}

/** Why `c` may not be applied as a direct ref update, or null. Reviews are checked here too. */
export function pushPolicy(
  c: { ref: string; new: string; old?: string },
  auth: Pick<Authorized, "can">,
  kind: string | undefined,
): string | null {
  return pushCheck(c, auth, kind).error;
}

/** pushPolicy, and the protected pattern the subject bypassed to get through (or null). */
export function pushCheck(
  c: { ref: string; new: string; old?: string },
  auth: Pick<Authorized, "can">,
  kind: string | undefined,
): { error: string | null; bypass: string | null } {
  if (c.ref.startsWith("refs/for/")) {
    if (reviewTarget(c.ref) === null)
      return {
        error: "bad pull request ref; push to refs/for/<branch>",
        bypass: null,
      };
    if (c.new === ZERO_ID)
      return {
        error: "nothing to delete: refs/for/* is not stored",
        bypass: null,
      };
    if (kind !== "commit")
      return { error: "a pull request must point to a commit", bypass: null };
  }
  const d = auth.can("contents:write", c.ref, {
    delete: c.new === ZERO_ID,
    create: c.old === ZERO_ID,
  });
  return d.ok
    ? { error: null, bypass: d.bypass ?? null }
    : { error: d.reason, bypass: null };
}
