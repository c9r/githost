// Resources a release no longer uses (docs/selfhost/upgrading.md, "Upgrades"): D1 databases and queues the
// instance used before and the current template doesn't name. Listed after every successful run;
// deleted only with --prune, after a confirmation. Nothing is matched by prefix, so another
// instance's resources in the same account (githost-staging-* beside githost-*) are never
// candidates. Node built-ins only.
import { parseJsonc } from "./jsonc.ts";
import { resourcesOf, type Template } from "./render.ts";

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

/** The instance's names for what a template uses: { d1: [names], queues: [names] }. */
export function usedBy(
  template: Template,
  rn: (name: string) => string,
): Names {
  const r = resourcesOf(template);
  return { d1: r.d1.map((d) => rn(d.name)), queues: r.queues.map(rn) };
}

/**
 * What the instance used before: the record's own list, or, for a record from before records kept
 * one, the template at the commit it names (`templatePath` in this checkout's history).
 */
export function usedBefore(
  deployed: DeployedRecord | null,
  {
    git,
    templatePath,
    rn,
  }: {
    git: (...args: string[]) => string | null;
    templatePath: string;
    rn: (name: string) => string;
  },
): Names {
  if (deployed === null) return { d1: [], queues: [] };
  if (deployed.resources !== undefined) return deployed.resources;
  const text = git("show", `${deployed.commit}:${templatePath}`);
  return text !== null && text !== ""
    ? usedBy(parseJsonc<Template>(text, templatePath), rn)
    : { d1: [], queues: [] };
}

/** Before minus now, plus what earlier runs left unpruned, minus what now uses again. */
export function unused(
  before: Names,
  now: Names,
  carried: Names = { d1: [], queues: [] },
): Names {
  const pick = (k: keyof Names): string[] =>
    [...new Set([...before[k], ...(carried[k] ?? [])])]
      .filter((n) => !now[k].includes(n))
      .sort();
  return { d1: pick("d1"), queues: pick("queues") };
}
