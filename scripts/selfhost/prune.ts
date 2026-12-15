// Resources a release no longer uses (docs/selfhost/upgrading.md, "Upgrades"): D1 databases and queues the
// instance used before and its Workers' resources no longer name. Listed after every successful run;
// deleted only with --prune, after a confirmation. Nothing is matched by prefix, so another
// instance's resources in the same account (githost-staging-* beside githost-*) are never
// candidates. Node built-ins only.
import type { Provision } from "./render.ts";

/** Names of the D1 databases and queues an instance uses. */
export interface Names {
  d1: string[];
  queues: string[];
}

/** The record `pnpm selfhost` writes to the instance's bucket after a run. */
export interface DeployedRecord {
  version: string;
  commit: string;
  floor?: { version: string; commit: string } | null;
  at?: string;
  resources?: Names | undefined;
  unused?: Names;
}

/** The instance's names for what its Workers use: { d1: [names], queues: [names] }. */
export function usedBy(p: Provision, rn: (name: string) => string): Names {
  return { d1: p.d1.map((d) => rn(d.name)), queues: p.queues.map(rn) };
}

/** What the instance used before: the record's own list (none before a first deploy). */
export function usedBefore(deployed: DeployedRecord | null): Names {
  return deployed?.resources ?? { d1: [], queues: [] };
}

/** Before minus now, plus what earlier runs left unpruned, minus what now uses again. */
export function unused(
  before: Names,
  now: Names,
  carried: Names = { d1: [], queues: [] },
): Names {
  const pick = (k: keyof Names): string[] =>
    [...new Set([...before[k], ...carried[k]])]
      .filter((n) => !now[k].includes(n))
      .sort();
  return { d1: pick("d1"), queues: pick("queues") };
}
