// Resources a release no longer uses (docs/selfhost/upgrading.md, "Upgrades"): D1 databases and queues the
// instance used before and the current template doesn't name. Listed after every successful run;
// deleted only with --prune, after a confirmation. Nothing is matched by prefix, so another
// instance's resources in the same account (githost-staging-* beside githost-*) are never
// candidates. Node built-ins only.
import type { GatewayResources } from "../../apps/gateway/resources.ts";
import { parseJsonc } from "./jsonc.ts";
import { resourcesOf } from "./render.ts";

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

/** The instance's names for what the gateway's resources use: { d1: [names], queues: [names] }. */
export function usedBy(
  resources: GatewayResources,
  rn: (name: string) => string,
): Names {
  const r = resourcesOf(resources);
  return { d1: r.d1.map((d) => rn(d.name)), queues: r.queues.map(rn) };
}

/** The legacy template's resources (wrangler.production.jsonc), as far as prune reads them. */
interface LegacyTemplate {
  d1_databases?: { database_name: string }[];
  queues?: {
    producers?: { queue: string }[];
    consumers?: { queue: string; dead_letter_queue?: string }[];
  };
}

/** What a legacy template used, from its text. */
function usedByLegacy(
  text: string,
  path: string,
  rn: (name: string) => string,
): Names {
  const t = parseJsonc<LegacyTemplate>(text, path);
  const queues = new Set<string>();
  for (const p of t.queues?.producers ?? []) queues.add(p.queue);
  for (const c of t.queues?.consumers ?? []) {
    queues.add(c.queue);
    if (c.dead_letter_queue !== undefined) queues.add(c.dead_letter_queue);
  }
  return {
    d1: (t.d1_databases ?? []).map((d) => rn(d.database_name)),
    queues: [...queues].map(rn),
  };
}

/** Where the template was before the gateway's resources moved to apps/gateway/resources.ts. */
export const LEGACY_TEMPLATE = "apps/gateway/wrangler.production.jsonc";

/**
 * What the instance used before: the record's own list, or, for a record from before records kept
 * one, the template at the commit it names (LEGACY_TEMPLATE in this checkout's history: every
 * such record predates the move to apps/gateway/resources.ts).
 */
export function usedBefore(
  deployed: DeployedRecord | null,
  {
    git,
    rn,
  }: {
    git: (...args: string[]) => string | null;
    rn: (name: string) => string;
  },
): Names {
  if (deployed === null) return { d1: [], queues: [] };
  if (deployed.resources !== undefined) return deployed.resources;
  const text = git("show", `${deployed.commit}:${LEGACY_TEMPLATE}`);
  return text !== null && text !== ""
    ? usedByLegacy(text, LEGACY_TEMPLATE, rn)
    : { d1: [], queues: [] };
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
