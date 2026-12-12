// Required stops on the way up, and the version `pnpm selfhost` deployed (docs/SELFHOST.md, "Upgrades").
//
// A required stop is a release every instance must run before it goes past it: one whose deploy
// migrates what a later release stops being able to read (docs/UPGRADING.md, expand then contract).
// Add the stop's tag here in the release that contracts; nothing else needs to change.
//
// What an instance runs is recorded in its own R2 bucket, at RECORD_KEY, after every successful
// run: { version, commit, at }. `version` is the release tag when HEAD was exactly on one, else the
// commit. Node built-ins only.
import { execFileSync } from "node:child_process";

export const REQUIRED_STOPS = [
  // v0.2.0 deletes the Index Durable Object class: an instance must have run v0.1.0, which moves
  // what the Index held, before it goes past it (platform's tenant step 4, expand then contract).
  "v0.1.0",
];

export const RECORD_KEY = "selfhost/deployed.json";

/** git in `cwd`; null when it fails (an unknown revision, say). */
export function gitIn(cwd) {
  return (...args) => {
    try {
      return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
}

/** What this checkout would deploy: its release tag if HEAD is exactly on one, and its commit. */
export function currentVersion(git) {
  const commit = git("rev-parse", "HEAD");
  const tag = git("describe", "--tags", "--exact-match", "--match", "v[0-9]*", "HEAD");
  return { version: tag || commit, commit };
}

/**
 * May an instance go from `deployed` (its record, or null) to `target`? `exists`: the instance has
 * been deployed before (its gateway Worker exists). Returns { ok: true, notes } or
 * { ok: false, message }. A stop that isn't a revision in this checkout is skipped, with a note.
 */
export function checkStops({ deployed, target, exists, stops = REQUIRED_STOPS, git }) {
  const notes = [];
  if (!exists) return { ok: true, notes };
  const isAncestor = (a, b) => git("merge-base", "--is-ancestor", a, b) !== null;
  for (const stop of stops) {
    const s = git("rev-parse", "--verify", "--quiet", `${stop}^{commit}`);
    if (!s) {
      notes.push(`required stop ${stop} isn't in this checkout (\`git fetch --tags\`); not checked`);
      continue;
    }
    // Only a target past the stop can skip it.
    if (!(isAncestor(s, target.commit) && s !== target.commit)) continue;
    if (!deployed)
      return {
        ok: false,
        message:
          `this instance has no record of the version it runs (it was last deployed before \`pnpm selfhost\` recorded versions), and ${target.version} is past the required stop ${stop}.\n` +
          `  Check out ${stop}, run \`pnpm selfhost\` with the same settings, then come back to ${target.version} and run it again.\n` +
          `  If the instance already runs ${stop} or later, say so once: \`pnpm selfhost --deployed ${stop}\`.`,
      };
    const d = git("rev-parse", "--verify", "--quiet", `${deployed.commit}^{commit}`);
    if (!d)
      return {
        ok: false,
        message: `this instance runs ${deployed.version}, a commit this checkout doesn't have, so it can't tell whether it has passed the required stop ${stop}. Run \`git fetch --tags origin\` and rerun.`,
      };
    if (!isAncestor(s, d))
      return {
        ok: false,
        message:
          `this instance runs ${deployed.version}, and ${target.version} is past ${stop}, a required stop: ${stop} migrates data that later releases can no longer read.\n` +
          `  Upgrade in two steps: \`git checkout ${stop}\` and run \`pnpm selfhost\` with the same settings, then \`git checkout ${target.version}\` and run it again.`,
      };
  }
  return { ok: true, notes };
}
