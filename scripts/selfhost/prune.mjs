// Resources a release no longer uses (docs/SELFHOST.md, "Upgrades"): D1 databases and queues the
// instance used before and the current template doesn't name. Listed after every successful run;
// deleted only with --prune, after a confirmation. Nothing is matched by prefix, so another
// instance's resources in the same account (githost-staging-* beside githost-*) are never
// candidates. Node built-ins only.
import { parseJsonc } from "./jsonc.mjs";
import { resourcesOf } from "./render.mjs";

/** The instance's names for what a template uses: { d1: [names], queues: [names] }. */
export function usedBy(template, rn) {
  const r = resourcesOf(template);
  return { d1: r.d1.map((d) => rn(d.name)), queues: r.queues.map(rn) };
}

/**
 * What the instance used before: the record's own list, or, for a record from before records kept
 * one, the template at the commit it names (`templatePath` in this checkout's history).
 */
export function usedBefore(deployed, { git, templatePath, rn }) {
  if (!deployed) return { d1: [], queues: [] };
  if (deployed.resources) return deployed.resources;
  const text = git("show", `${deployed.commit}:${templatePath}`);
  return text ? usedBy(parseJsonc(text, templatePath), rn) : { d1: [], queues: [] };
}

/** Before minus now, plus what earlier runs left unpruned, minus what now uses again. */
export function unused(before, now, carried = { d1: [], queues: [] }) {
  const pick = (k) => [...new Set([...before[k], ...(carried[k] ?? [])])].filter((n) => !now[k].includes(n)).sort();
  return { d1: pick("d1"), queues: pick("queues") };
}
