// What a push's updates are checked against once the engine has answered: the checks that need the
// pushed objects (ported from the gateway's pulls/push.ts and git.ts pathRefusal). can() decided, at
// start, everything that doesn't: the role, ref scopes, a lock, deletion, the merge queue's refs.
// Pure: no I/O.
import type {
  PathsOutside,
  ProtectCheck,
  TipInfo,
} from "@githost/engine/contract";
import type * as Protection from "../protection/protection.ts";
import { pathsAllowed, type PathScope } from "../repo/path-gate.ts";
import { mostSpecific, normalizePattern } from "../repo/patterns.ts";
import { ZERO_OID } from "../refs/refs.ts";
import type { Command } from "../packs/packs.ts";

/**
 * Why `c` may not move its protected ref, or null. Creations and deletions are can()'s. `bypass`:
 * can() let this caller bypass the rule, which covers force pushes as can()'s own `force` check
 * does (plat-actors); linear history holds for everyone.
 */
function protectedPush(
  c: Command,
  rule: Protection.Summary,
  check: ProtectCheck | undefined,
  bypass = false,
): string | null {
  if (c.old === ZERO_OID || c.new === ZERO_OID) return null;
  // The engine checks every update within one budget per push; past it, a protected ref is
  // refused rather than moved unchecked.
  if (check === undefined)
    return "protected: too many updates in one push to check; push this branch on its own";
  if (check.forced && !rule.forcePushes && !bypass)
    return "protected: force pushes are not allowed (allow_force_pushes); fetch it, rebase your work onto it, and push again";
  // Fails closed: anything but a definite "no merges" refuses.
  if (rule.linearHistory && check.merges !== false)
    return check.merges === null
      ? `protected: couldn't verify linear history${check.limit !== undefined ? ` within ${String(check.limit)} commits` : ""} (required_linear_history); push in smaller steps or ask an admin`
      : "protected: merge commits are not allowed (required_linear_history); rebase instead of merging";
  return null;
}

/**
 * A branch update's refusal under path grants, or null. `check` missing means the engine didn't
 * answer for the ref: refused, as unknown is (fail closed).
 */
function pathRefusal(
  scopes: readonly PathScope[],
  check: PathsOutside | undefined,
): string | null {
  if (check === undefined || check.unknown === true) {
    const r = pathsAllowed(scopes, [], false);
    return r.ok ? null : r.reason;
  }
  const first = check.outside?.[0];
  if (first === undefined) return null;
  const r = pathsAllowed(scopes, [first], true);
  if (r.ok) return null;
  const more = (check.count ?? 1) - 1;
  return more > 0 ? `${r.reason} (and ${String(more)} more)` : r.reason;
}

/** What the engine said about a push, by ref and by tip: what the checks read. */
interface PushFacts {
  readonly tips: ReadonlyMap<string, TipInfo>;
  readonly protect: ReadonlyMap<string, ProtectCheck>;
  readonly outside: ReadonlyMap<string, PathsOutside>;
}

/**
 * Why `c` may not apply, given the engine's answer, or null: a branch must point to a commit, a
 * protected ref's force and merge rules hold, and a path-limited writer's branch stays in its
 * scopes. `rules`: the repository's protection rules, most specific wins. `bypass`: can()'s answer
 * for this ref.
 */
function updateRefusal(
  c: Command,
  facts: PushFacts,
  rules: readonly Protection.Summary[],
  scopes: readonly PathScope[],
  bypass = false,
): string | null {
  const branch = c.ref.startsWith("refs/heads/");
  if (branch && c.new !== ZERO_OID && facts.tips.get(c.new)?.kind !== "commit")
    return "branch must point to a commit";
  const rule = mostSpecific(normalizePattern(c.ref), rules);
  if (rule !== null) {
    const refused = protectedPush(c, rule, facts.protect.get(c.ref), bypass);
    if (refused !== null) return refused;
  }
  if (scopes.length > 0 && branch && c.new !== ZERO_OID)
    return pathRefusal(scopes, facts.outside.get(c.ref));
  return null;
}

export type { PushFacts };
export { pathRefusal, protectedPush, updateRefusal };
