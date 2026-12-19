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
import { ENDED, ZERO_OID } from "../refs/refs.ts";
import type { RefusalCode } from "@githost/lib/http-error";
import type { Command } from "../packs/packs.ts";
import type * as Refs from "../refs/refs.ts";

/**
 * Why `c` may not move its protected ref, or null. Creations and deletions are can()'s. `admin`:
 * the writer is an admin, who may force-push past a rule that doesn't enforce admins, as on GitHub
 * and as can()'s own `force` check allows; a pull request bypass doesn't cover force pushes, and
 * linear history holds for everyone.
 */
function protectedPush(
  c: Command,
  rule: Protection.Summary,
  check: ProtectCheck | undefined,
  admin = false,
): string | null {
  if (c.old === ZERO_OID || c.new === ZERO_OID) return null;
  // The engine checks every update within one budget per push; past it, a protected ref is
  // refused rather than moved unchecked.
  if (check === undefined)
    return "protected: more updates than this host checks in one push";
  if (check.forced && !rule.forcePushes && !(admin && !rule.enforceAdmins))
    return "protected: force pushes are not allowed (allow_force_pushes)";
  // Fails closed: anything but a definite "no merges" refuses.
  if (rule.linearHistory && check.merges !== false)
    return check.merges === null
      ? `protected: couldn't verify linear history${check.limit !== undefined ? ` within ${String(check.limit)} commits` : ""} (required_linear_history)`
      : "protected: merge commits are not allowed (required_linear_history)";
  return null;
}

/**
 * The parts of its branch's rule an allowed update was let past, by GitHub's rule names: the pull
 * request requirement when can() let the pusher bypass it (for a new branch, that the rule refuses
 * its creation), and a force push an admin may make where
 * the rule doesn't enforce admins (protectedPush).
 */
function skippedRules(
  c: Command,
  facts: PushFacts,
  rules: readonly Protection.Summary[],
  bypassed: boolean,
  admin: boolean,
): string[] {
  // Ended work an administrator moved (can's only bypass there): audited as that, not a rule's.
  if (bypassed && c.ref.startsWith(ENDED) && c.old !== ZERO_OID)
    return ["ended_work"];
  if (bypassed && c.old === ZERO_OID) return ["creation"];
  const skipped = bypassed ? ["pull_request"] : [];
  const rule = mostSpecific(normalizePattern(c.ref), rules);
  if (
    rule !== null &&
    admin &&
    !rule.enforceAdmins &&
    !rule.forcePushes &&
    c.old !== ZERO_OID &&
    c.new !== ZERO_OID &&
    facts.protect.get(c.ref)?.forced === true
  )
    skipped.push("non_fast_forward");
  return skipped;
}

/**
 * A branch's, tag's or proposal's refusal under path grants, or null. `check` missing means the
 * engine didn't answer for the ref: refused, as unknown is (fail closed). What the engine excused
 * because an older commit of the default branch has it stands, for someone held to some folders, only
 * when that commit was a tip here: one in the middle of a push was never checked, and may hold what
 * its pusher couldn't change. For someone who only may not change workflows or githost's own files it
 * always stands: a run whose workflow file isn't the default branch's gets no secrets.
 */
function pathRefusal(
  scopes: readonly PathScope[],
  check: PathsOutside | undefined,
  wasTip: (oid: string) => { readonly ok: boolean },
): UpdateRefusal | null {
  if (check === undefined || check.unknown === true) {
    const r = pathsAllowed(scopes, [], false);
    return r.ok ? null : { error: r.reason, code: r.code ?? "path_limit" };
  }
  const first = check.outside?.[0];
  if (first === undefined) {
    const { excused } = check;
    if (
      excused === undefined ||
      wasTip(excused.base).ok ||
      scopes.every((s) => s.needs !== undefined)
    )
      return null;
    return {
      error:
        "this starts from " +
        excused.base.slice(0, 7) +
        ", a commit in the default branch's history that was never a branch's tip here, and takes " +
        excused.path +
        " from it, which is outside the paths you may change: rebase onto the default branch's latest commit and push again",
      code: "path_limit",
    };
  }
  const r = pathsAllowed(scopes, [first], true);
  if (r.ok) return null;
  const more = (check.count ?? 1) - 1;
  return {
    error: more > 0 ? `${r.reason} (and ${String(more)} more)` : r.reason,
    code: r.code ?? "path_limit",
  };
}

/** What the engine said about a push, by ref and by tip: what the checks read. */
interface PushFacts {
  readonly tips: ReadonlyMap<string, TipInfo>;
  readonly protect: ReadonlyMap<string, ProtectCheck>;
  readonly outside: ReadonlyMap<string, PathsOutside>;
  /** The default branch, when the push changes its `.githost/`; else null. */
  readonly githost: string | null;
  /** Per pushed branch, what it changes (null: unknown). */
  readonly changed: ReadonlyMap<string, Refs.Changed | null>;
}

/** Why one ref is refused: git's words for it, and which refusal it is where a program can act on it. */
interface UpdateRefusal {
  readonly error: string;
  readonly code?: RefusalCode | undefined;
}

/**
 * Why `c` may not apply, given the engine's answer, or null: a branch must point to a commit, a
 * protected ref's force and merge rules hold, and a path-limited writer's branch or tag stays in
 * its scopes (a tag's commit runs CI too, and needn't be on any branch). A new branch or tag at a
 * commit that was a tip here brings nothing in, so it needs no such check; moving one there may
 * undo someone's changes, so it does. `rules`: the repository's protection rules, most specific
 * wins. `admin`: the writer is an admin (protectedPush).
 */
function updateRefusal(
  c: Command,
  facts: PushFacts,
  rules: readonly Protection.Summary[],
  scopes: readonly PathScope[],
  wasTip: (oid: string) => { readonly ok: boolean },
  admin = false,
): UpdateRefusal | null {
  const branch = c.ref.startsWith("refs/heads/");
  if (branch && c.new !== ZERO_OID && facts.tips.get(c.new)?.kind !== "commit")
    return { error: "branch must point to a commit" };
  const rule = mostSpecific(normalizePattern(c.ref), rules);
  if (rule !== null) {
    const refused = protectedPush(c, rule, facts.protect.get(c.ref), admin);
    if (refused !== null) return { error: refused, code: "branch_protected" };
  }
  if (
    scopes.length > 0 &&
    (branch || c.ref.startsWith("refs/tags/")) &&
    c.new !== ZERO_OID
  ) {
    const there =
      c.old === ZERO_OID && wasTip(facts.tips.get(c.new)?.peeled ?? c.new).ok;
    const refused = there
      ? null
      : pathRefusal(scopes, facts.outside.get(c.ref), wasTip);
    if (refused !== null) return refused;
  }
  return null;
}

export type { PushFacts, UpdateRefusal };
export { pathRefusal, protectedPush, skippedRules, updateRefusal };
