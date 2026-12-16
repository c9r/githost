// What each Worker serves once a deploy says it's done. The instance is one system, and a Worker left
// on an earlier version, or split across two, answers in a shape its neighbors can't read: every
// sign-in failing as a 500 until someone notices. Each upload carries the commit as its tag, so a
// Worker is on this deploy when all of its traffic goes to one version with that tag.
//
// A pass doesn't mean requests can't fail on version skew. Tonight (2026-12-16) every Worker read
// 100% on one version while the earlier code kept answering for about five minutes. It can't see that: for some minutes after a deploy, Durable Objects and isolates
// still on the earlier code answer beside the new. Only both versions reading each other's seals and
// wire covers that; this catches the deploy that didn't finish.
import { jsonOf, said, type CfResult } from "./cf.ts";

/** One version a Worker's traffic goes to. */
export interface ServedVersion {
  id: string;
  percentage: number;
  /** Its `workers/tag` annotation: the commit it was uploaded from. */
  tag: string | null;
  /** Its `workers/triggered_by` annotation: `upload`, `secret`, … */
  triggeredBy: string | null;
  /** ISO time it was made. */
  createdOn: string;
}

export interface Serving {
  worker: string;
  versions: ServedVersion[];
}

/**
 * What's wrong with what the Workers serve after deploying `tag`, which started at `since` (ISO): one
 * line per Worker that isn't wholly on it. A version made by a secret change after the deploy began
 * counts as the deploy's: it's the same code, and something that keeps a secret current (a token
 * renewed) may set one at any time.
 */
export function servingProblems(
  serving: readonly Serving[],
  tag: string,
  since: string,
): string[] {
  const problems: string[] = [];
  for (const { worker, versions } of serving) {
    const live = versions.filter((v) => v.percentage > 0);
    if (live.length !== 1) {
      problems.push(
        live.length === 0
          ? `${worker}: no version serves`
          : `${worker} is split: ${live.map((v) => `${v.id} ${v.percentage}%${v.tag !== null ? ` (${v.tag})` : ""}`).join(", ")}`,
      );
      continue;
    }
    const v = live[0]!;
    const ours =
      v.tag === tag ||
      (v.triggeredBy === "secret" &&
        Date.parse(v.createdOn) >= Date.parse(since));
    if (!ours)
      problems.push(
        `${worker} serves ${v.id}, ${v.tag !== null ? `uploaded from ${v.tag}` : "with no commit tag"} (${v.triggeredBy ?? "made"} at ${v.createdOn}), not ${tag}`,
      );
  }
  return problems;
}

/** A command's JSON, or what it said instead. */
function answer<T>(r: CfResult, what: string): T {
  if (r.code !== 0) throw new Error(`${what}: ${said(r).trim()}`);
  return jsonOf<T>(r, what);
}

interface Annotated {
  annotations?: Record<string, string>;
  created_on?: string;
}

/** What `worker` serves now, from its newest deployment: one `cf` call, and one per version in it. */
export async function readServing(
  run: (args: string[]) => Promise<CfResult>,
  worker: string,
): Promise<Serving> {
  const list = answer<{
    deployments?: { versions: { version_id: string; percentage: number }[] }[];
  }>(
    await run(["workers", "deployments", "list", "--worker", worker]),
    `${worker}'s deployments`,
  );
  const newest = list.deployments?.[0];
  if (newest === undefined) return { worker, versions: [] };
  const versions: ServedVersion[] = [];
  for (const { version_id, percentage } of newest.versions) {
    const v = answer<Annotated>(
      await run(["workers", "versions", "get", version_id, "--worker", worker]),
      `${worker}'s version ${version_id}`,
    );
    versions.push({
      id: version_id,
      percentage,
      tag: v.annotations?.["workers/tag"] ?? null,
      triggeredBy: v.annotations?.["workers/triggered_by"] ?? null,
      createdOn: v.created_on ?? "",
    });
  }
  return { worker, versions };
}
