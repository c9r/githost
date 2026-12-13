// Branch protection on the push path (projects/collab branch-protection.md, increment 3): the
// one hook git.ts calls for an update can() allowed to a ref under a rule. can() (auth/can.ts)
// already decided the pull request requirement, bypass, lock and deletion; what needs the
// pushed objects is decided here, from the engine's answer in the same receive-pack call.
import type { ProtectionSummary } from "../auth/can";
import { ZERO_ID } from "../wire";

/** The engine's per-update answer (crates/engine/src/protect.rs). */
/** The engine's protect::Check. `limit`: with merges null, the commit cap the check stopped at. */
export type PushCheck = {
  ref: string;
  forced: boolean;
  merges: boolean | null;
  limit?: number | undefined;
};

/** Why `u` may not move its protected ref, or null. Creations and deletions are can()'s. */
export function protectedPush(
  u: { ref: string; old: string; new: string },
  p: ProtectionSummary,
  check: PushCheck | undefined,
): string | null {
  if (u.old === ZERO_ID || u.new === ZERO_ID) return null;
  // The engine checks every update within one budget per push; past it, a protected ref is
  // refused rather than moved unchecked.
  if (check === undefined)
    return "protected: too many updates in one push to check; push this branch on its own";
  if (check.forced && !p.forcePushes)
    return "protected: force pushes are not allowed (allow_force_pushes); fetch it, rebase your work onto it, and push again";
  // Fails closed: anything but a definite "no merges" refuses.
  if (p.linearHistory && check.merges !== false)
    return check.merges === null
      ? `protected: couldn't verify linear history${check.limit !== undefined ? ` within ${check.limit} commits` : ""} (required_linear_history); push in smaller steps or ask an admin`
      : "protected: merge commits are not allowed (required_linear_history); rebase instead of merging";
  return null;
}
