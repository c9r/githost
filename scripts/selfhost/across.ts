// Across a deploy (ARCHITECTURE.md "Across a deploy"): after `pnpm selfhost` uploads, the new
// gateway talks to engines still running the image of the commit it replaced, and a rollback
// pairs them the other way. So before anything is built, the deploy runs scripts/contract.ts
// both ways against the commit the instance last deployed (its own record, never a tag: every
// instance has its own), and refuses to go out if either pairing fails. After a deploy it adds a
// tag naming what the instance now runs, `deployed/<host>/<YYYYMMDD-HHMM>-<short sha>`, which
// CI's contract check reads for githost.ai. Tags are only ever added, never moved.

import type { DeployedRecord } from "./prune.ts";
import type { Git, Version } from "./stops.ts";

export type ContractPlan =
  | { run: true; other: string }
  | { run: false; why: string };

/**
 * Whether this deploy runs the contract check, and against what. It is skipped, with the reason,
 * on a first deploy (no record), on a redeploy of the commit already running, on a dry run
 * (nothing goes out), when this checkout predates scripts/contract.ts (a rollback to an older
 * release), and with --no-contract (a rollback that can't wait for the check).
 */
export function contractPlan(o: {
  deployed: DeployedRecord | null;
  target: Version;
  dryRun: boolean;
  hasScript: boolean;
  skipFlag: boolean;
}): ContractPlan {
  if (o.deployed === null)
    return {
      run: false,
      why: "no deploy record: a first deploy has nothing running to pair with",
    };
  if (o.deployed.commit === o.target.commit)
    return {
      run: false,
      why: "the instance already runs this commit",
    };
  if (o.dryRun)
    return {
      run: false,
      why: `a dry run (a deploy pairs with ${o.deployed.commit.slice(0, 12)})`,
    };
  if (!o.hasScript)
    return {
      run: false,
      why: "this checkout has no scripts/contract.ts (it predates the check)",
    };
  if (o.skipFlag)
    return {
      run: false,
      why: `--no-contract: not checked against ${o.deployed.commit.slice(0, 12)}`,
    };
  return { run: true, other: o.deployed.commit };
}

/** Why the deployed commit can't be paired with, or undefined when this checkout has it. */
export function missingCommit(git: Git, commit: string): string | undefined {
  return git("cat-file", "-e", `${commit}^{commit}`) === null
    ? `the commit the instance runs, ${commit.slice(0, 12)}, isn't in this checkout: \`git fetch\` it (or pass --no-contract for a rollback that can't wait).`
    : undefined;
}

/** The tag a deploy adds: deployed/<host>/<YYYYMMDD-HHMM>-<9-character sha>, in UTC. */
export function deployTag(host: string, commit: string, at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}-${p(at.getUTCHours())}${p(at.getUTCMinutes())}`;
  return `deployed/${host}/${stamp}-${commit.slice(0, 9)}`;
}
