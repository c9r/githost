// Required stops, and the version `pnpm selfhost` deployed (docs/selfhost/upgrading.md, "Upgrades").
//
// A required stop is a release every instance must run before it goes past it: one whose deploy
// migrates what a later release, its contract, stops being able to read (docs/selfhost/upgrading.md, expand
// then contract). The contract also can't be undone by deploying older code: it deletes or changes
// what that code needs (a Durable Object class, say), and Cloudflare can't roll back across a class
// deletion. So both ways are refused: up past the stop without running it, and down from the
// contract or later to anything before it. Add the entry in the release that contracts.
//
// What an instance runs is recorded in its own R2 bucket, at RECORD_KEY, after every successful
// run: { version, commit, at }. `version` is the release tag when HEAD was exactly on one, else the
// commit. Node built-ins only.
import { execFileSync } from "node:child_process";
import type { DeployedRecord } from "./prune.ts";

/** git in a checkout: its trimmed output, or null when it fails. */
export type Git = (...args: string[]) => string | null;

/** A required stop and the release that contracts it (absent until it is tagged). */
export interface Stop {
  stop: string;
  contract: string | undefined;
}

/** A release's tag (or commit) and its commit. */
export interface Version {
  version: string;
  commit: string;
}

/** The latest contract an instance's record says it was past. */
export interface Floor {
  version: string;
  commit: string;
}

export type StopsVerdict =
  | { ok: true; notes: string[] }
  | { ok: false; message: string; notes?: undefined };

export const REQUIRED_STOPS: Stop[] = [
  // v0.2.0 deletes the Index Durable Object class: an instance must have run v0.1.0, which moves
  // what the Index held, before it goes past it (platform's tenant step 4, expand then contract).
  { stop: "v0.1.0", contract: "v0.2.0" },
  // v0.3.0 drops the Registry's copy of direct grants and private repositories' search facts in
  // the accounts database: v0.2.0 moves every reader of them to tenants, and its fill reads the
  // facts (platform's tenant contracts, 4b and facts).
  { stop: "v0.2.0", contract: "v0.3.0" },
];

/** "v0.1.0" or "v0.1.0:v0.2.0" (tests) to { stop, contract }; "v0.1.0:" has no contract. */
export const parseStop = (x: string | Stop): Stop => {
  if (typeof x !== "string") return x;
  // split always yields a first element; the default is never taken.
  const [stop = "", contract] = x.split(":");
  return { stop, contract: contract === "" ? undefined : contract };
};

export const RECORD_KEY = "selfhost/deployed.json";

/** git in `cwd`; null when it fails (an unknown revision, say). */
export function gitIn(cwd: string): Git {
  return (...args) => {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return null;
    }
  };
}

/**
 * What this checkout would deploy: its release tag if HEAD is exactly on one, and its commit.
 * Undefined outside a git checkout.
 */
export function currentVersion(git: Git): Version | undefined {
  const commit = git("rev-parse", "HEAD");
  if (commit === null) return undefined;
  const tag = git(
    "describe",
    "--tags",
    "--exact-match",
    "--match",
    "v[0-9]*",
    "HEAD",
  );
  return { version: tag ?? commit, commit };
}

/**
 * May an instance go from `deployed` (its record, or null) to `target`? `exists`: the instance has
 * been deployed before (its gateway Worker exists). Returns { ok: true, notes } or
 * { ok: false, message }. A stop that isn't a revision in this checkout is skipped, with a note.
 */
export function checkStops({
  deployed,
  target,
  exists,
  stops = REQUIRED_STOPS,
  git,
}: {
  deployed: DeployedRecord | null;
  target: Version;
  exists: boolean;
  stops?: (string | Stop)[];
  git: Git;
}): StopsVerdict {
  const notes: string[] = [];
  if (!exists) return { ok: true, notes };
  const isAncestor = (a: string, b: string) =>
    git("merge-base", "--is-ancestor", a, b) !== null;
  const rev = (r: string) =>
    git("rev-parse", "--verify", "--quiet", `${r}^{commit}`);
  const d = deployed === null ? null : rev(deployed.commit);
  if (deployed !== null && d === null)
    return {
      ok: false,
      message: `this instance runs ${deployed.version}, a commit this checkout doesn't have, so it can't tell whether going to ${target.version} crosses a required stop. Run \`git fetch --tags origin\` and rerun.`,
    };
  // The floor the record carries: the latest contract the deployed release was past, as that
  // release knew it. It refuses going below a contract this older checkout doesn't list.
  // Records from before floors were kept have none (absent); later ones say null.
  const recorded = deployed?.floor ?? null;
  if (deployed !== null && recorded !== null) {
    const floor = rev(recorded.commit);
    if (floor === null)
      return {
        ok: false,
        message: `this instance's record names ${recorded.version}, a contract this checkout doesn't have. Run \`git fetch --tags origin\` and rerun.`,
      };
    if (!isAncestor(floor, target.commit))
      return {
        ok: false,
        message: downMessage(deployed, target, recorded.version),
      };
  }
  for (const entry of stops) {
    const { stop, contract } = parseStop(entry);
    const s = rev(stop);
    if (s === null) {
      notes.push(
        `required stop ${stop} isn't in this checkout (\`git fetch --tags\`); not checked`,
      );
      continue;
    }
    // Down: from the contract (or, before it's tagged here, anything past the stop) to before it.
    const c = contract === undefined ? null : rev(contract);
    const past = (x: string) =>
      c !== null ? isAncestor(c, x) : isAncestor(s, x) && s !== x;
    if (deployed !== null && d !== null && past(d) && !past(target.commit))
      return {
        ok: false,
        message: downMessage(
          deployed,
          target,
          contract ?? `the release after ${stop}`,
        ),
      };
    // Only a target past the stop can skip it.
    if (!(isAncestor(s, target.commit) && s !== target.commit)) continue;
    if (deployed === null)
      return {
        ok: false,
        message:
          `this instance has no record of the version it runs (it was last deployed before \`pnpm selfhost\` recorded versions), and ${target.version} is past the required stop ${stop}.\n` +
          `  Check out ${stop}, run \`pnpm selfhost\` with the same settings, then come back to ${target.version} and run it again.\n` +
          `  If the instance already runs ${stop} or later, say so once: \`pnpm selfhost --deployed ${stop}\`.`,
      };
    if (!isAncestor(s, d!))
      return {
        ok: false,
        message:
          `this instance runs ${deployed.version}, and ${target.version} is past ${stop}, a required stop: ${stop} migrates data that later releases can no longer read.\n` +
          `  Upgrade in two steps: \`git checkout ${stop}\` and run \`pnpm selfhost\` with the same settings, then \`git checkout ${target.version}\` and run it again.`,
      };
  }
  return { ok: true, notes };
}

function downMessage(
  deployed: DeployedRecord,
  target: Version,
  contract: string,
): string {
  return (
    `this instance runs ${deployed.version}, and ${target.version} is before ${contract}, which removed what older releases need (a Durable Object class, a table). Deploying older code can't undo that, and Cloudflare can't roll back across it.\n` +
    `  To go back, restore from a point in time before the upgrade (docs/selfhost/upgrading.md, "If an upgrade goes wrong"; docs/selfhost/backup.md). To stay, check out ${deployed.version} or later.`
  );
}

/**
 * The floor to record for `target`: the latest contract in `stops` that it is at or past, or the
 * deployed record's floor if that is later (a release that knows fewer contracts keeps the floor
 * a newer one wrote). null before any contract. Older setups that read the record refuse a target
 * below it, including contracts newer than they list.
 */
export function floorFor({
  deployed,
  target,
  stops = REQUIRED_STOPS,
  git,
}: {
  deployed: DeployedRecord | null;
  target: Version;
  stops?: (string | Stop)[];
  git: Git;
}): Floor | null {
  const isAncestor = (a: string, b: string) =>
    git("merge-base", "--is-ancestor", a, b) !== null;
  const rev = (r: string) =>
    git("rev-parse", "--verify", "--quiet", `${r}^{commit}`);
  let floor: Floor | null = null;
  const consider = (version: string, commit: string | null) => {
    if (
      commit !== null &&
      isAncestor(commit, target.commit) &&
      (floor === null || isAncestor(floor.commit, commit))
    )
      floor = { version, commit };
  };
  for (const entry of stops) {
    const { contract } = parseStop(entry);
    if (contract !== undefined) consider(contract, rev(contract));
  }
  const recorded = deployed?.floor ?? null;
  if (recorded !== null) consider(recorded.version, rev(recorded.commit));
  return floor;
}
