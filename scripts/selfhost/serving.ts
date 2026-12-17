// What each Worker serves once a deploy says it's done. The instance is one system, and a Worker left
// on an earlier version, or split across two, answers in a shape its neighbors can't read: every
// sign-in failing as a 500 until someone notices. Each upload carries the commit as its tag, so a
// Worker is on this deploy when all of its traffic goes to one version with that tag.
//
// A pass doesn't mean requests can't fail on version skew. On 2026-12-16, every Worker of two
// instances read 100% on one version while the earlier code kept answering for about five minutes:
// isolates and Durable Objects still on it answer beside the new until they're replaced. A busy
// object (an organization's Tenant) is the slowest to go, answering 404 to routes only the new code
// has. So after that check, the deploy asks the objects themselves: web's `/healthz/version` reports
// its own tag and a Tenant's (GET /version on the object, which earlier code answers 404, read as
// null), and the deploy polls it for every organization's Tenant until each runs this commit
// (waitForObjects). Only versions that read each other's seals and wire cover the rest of the window.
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

/** web's `GET /healthz/version` answer: each tag, null where there's none or the code predates it. */
export interface ProbeAnswer {
  web: string | null;
  tenant: string | null;
  repo: string | null;
}

/** One Tenant's probe: its answer, or what went wrong asking (a status, a network failure). */
export interface Probed {
  tenant: number;
  answer: ProbeAnswer | string;
}

/** The organizations' Tenants the wait probes, at most this many: the busiest objects, and bounded. */
export const PROBED_TENANTS = 10;

/** How long the wait lasts, and how often it asks. */
export const OBJECTS_WAIT_MS = 10 * 60_000;
export const OBJECTS_EVERY_MS = 15_000;

/** The query for the organizations' Tenants, oldest first, as `cf d1 query` takes it. */
export const ORG_TENANTS_SQL = `SELECT DISTINCT t.tenant AS tenant FROM accounts a JOIN account_tenants t ON t.id = a.id WHERE a.type = 'Organization' ORDER BY t.tenant LIMIT ${PROBED_TENANTS}`;

/** The Tenant ids from `cf d1 query`'s answer (one result per statement, each with its rows). */
export function orgTenantsOf(answer: unknown): number[] {
  const results: unknown[] = Array.isArray(answer) ? answer : [answer];
  const ids: number[] = [];
  for (const r of results) {
    const rows: unknown =
      typeof r === "object" && r !== null ? Reflect.get(r, "results") : [];
    if (!Array.isArray(rows))
      throw new Error("the directory's answer has no rows");
    const rowList: unknown[] = rows;
    for (const row of rowList) {
      const id: unknown =
        typeof row === "object" && row !== null
          ? Reflect.get(row, "tenant")
          : undefined;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)
        throw new Error(
          `the directory answered a tenant that isn't an id: ${String(id)}`,
        );
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids.slice(0, PROBED_TENANTS);
}

/** Which answers must be on the tag: both for a whole deploy, one for `--only web` or `--only repo`. */
export interface Watched {
  web: boolean;
  tenant: boolean;
}
const BOTH: Watched = { web: true, tenant: true };

/** Why one probe isn't on `tag` yet, or undefined when what's watched (web and the Tenant) runs it. */
export function behind(
  p: Probed,
  tag: string,
  watch: Watched = BOTH,
): string | undefined {
  if (typeof p.answer === "string") return `t${p.tenant}: ${p.answer}`;
  const { web, tenant } = p.answer;
  const webOff = watch.web && web !== tag;
  const tenantOff = watch.tenant && tenant !== tag;
  if (!webOff && !tenantOff) return undefined;
  const off: string[] = [];
  if (webOff) off.push(`web on ${web ?? "no tag"}`);
  if (tenantOff)
    off.push(
      tenant === null
        ? "the Tenant on earlier code (no /version)"
        : `the Tenant on ${tenant}`,
    );
  return `t${p.tenant}: ${off.join(", ")}`;
}

/** web's answer for one Tenant, or what went wrong asking. */
async function probe(
  fetchFn: typeof fetch,
  host: string,
  tenant: number,
): Promise<Probed> {
  try {
    const r = await fetchFn(
      `https://${host}/healthz/version?tenant=${tenant}`,
      { signal: AbortSignal.timeout(20_000) },
    );
    if (r.status === 404) {
      // web's own code predates the probe: as good as an earlier version.
      await r.body?.cancel();
      return {
        tenant,
        answer: { web: null, tenant: null, repo: null },
      };
    }
    if (!r.ok) {
      await r.body?.cancel();
      return { tenant, answer: `web answered ${r.status}` };
    }
    const body: unknown = await r.json();
    const tagOf = (k: string): string | null => {
      const v: unknown =
        typeof body === "object" && body !== null
          ? Reflect.get(body, k)
          : undefined;
      return typeof v === "string" ? v : null;
    };
    return {
      tenant,
      answer: {
        web: tagOf("web"),
        tenant: tagOf("tenant"),
        repo: tagOf("repo"),
      },
    };
  } catch (e) {
    return {
      tenant,
      answer: `no answer (${e instanceof Error ? e.message : String(e)})`,
    };
  }
}

export interface WaitOptions {
  host: string;
  tag: string;
  tenants: readonly number[];
  say: (line: string) => void;
  fetch?: typeof fetch | undefined;
  /** The clock and the wait between rounds, so a test needn't take ten minutes. */
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  waitMs?: number | undefined;
  everyMs?: number | undefined;
  /** What must be on `tag`: web and the Tenants unless said. */
  watch?: Watched | undefined;
}

/**
 * Asks web about each Tenant until web and the Tenant both answer `tag`, every `everyMs`, for at most
 * `waitMs`. A Tenant once seen on it isn't asked again: an object replaced by the new code doesn't go
 * back. Answers what's still behind when time runs out, one line each; [] when all are on it.
 */
export async function waitForObjects(o: WaitOptions): Promise<string[]> {
  const fetchFn = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const sleep =
    o.sleep ??
    ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  const waitMs = o.waitMs ?? OBJECTS_WAIT_MS;
  const everyMs = o.everyMs ?? OBJECTS_EVERY_MS;
  const end = now() + waitMs;
  let left = [...o.tenants];
  let lines: string[] = [];
  let said = "";
  for (;;) {
    const probed = await Promise.all(
      left.map((t) => probe(fetchFn, o.host, t)),
    );
    lines = [];
    const still: number[] = [];
    for (const p of probed) {
      const why = behind(p, o.tag, o.watch);
      if (why === undefined) continue;
      lines.push(why);
      still.push(p.tenant);
    }
    left = still;
    const on = o.tenants.length - left.length;
    const progress = `  ${on} of ${o.tenants.length} on ${o.tag}${lines.length > 0 ? `; waiting on ${lines.join("; ")}` : ""}`;
    if (progress !== said) o.say(progress);
    said = progress;
    if (left.length === 0) return [];
    if (now() + everyMs > end) return lines;
    await sleep(everyMs);
  }
}
