// How many stored trees hold an entry a push is now refused for (githost_commit's check_name: `.git`
// in a spelling a file system reads as one, a symlinked `.gitmodules`, a name past 255 bytes), across
// every repository on an instance: one repository at a time, through the read-only connectivity check
// (GET /api/admin/repos/:repo/check), which walks every tree the repository's refs reach in its
// Container and answers the counts by kind with the rest of its answer.
//
//   GITHOST_URL=https://githost.ai GITHOST_TOKEN=<the instance admin's token> node scripts/count-stored-names.ts
//
// It prints counts alone: how many repositories, how many hold any such entry, and the entries by kind.
// Never a repository's name or id, a path or an entry's name, not even for one that failed, so its output
// can be passed on as it is. Each call is one repository's, so nothing it asks grows with the instance.
import { setTimeout as sleep } from "node:timers/promises";

const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === "") {
    console.error(`set ${k}`);
    process.exit(2);
  }
  return v;
};
const base = env("GITHOST_URL").replace(/\/$/, "");
const token = env("GITHOST_TOKEN");

/** How long one repository's check may take before it's counted as failed, and how often it's asked. */
const CHECK_WAIT_MS = 30 * 60_000;
const POLL_MS = 5_000;
/** A check is refused while another pack job runs (409): tried again this often, this many times. */
const BUSY_WAIT_MS = 30_000;
const BUSY_TRIES = 10;

interface Names {
  readonly dot_git: number;
  readonly linked_gitmodules: number;
  readonly too_long: number;
  readonly other: number;
}
const KINDS = ["dot_git", "linked_gitmodules", "too_long", "other"] as const;

const ask = (path: string): Promise<Response> =>
  fetch(base + path, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });

/** Every ready repository's full name, a page at a time (GET /api/admin/repos, ≤500 a page). */
async function* repositories(): AsyncGenerator<string> {
  for (let path: string | null = "/api/admin/repos?limit=500"; path !== null;) {
    const r = await ask(path);
    if (r.status !== 200)
      throw new Error(
        `listing repositories answered ${String(r.status)}: is the token the instance admin's?`,
      );
    for (const repo of (await r.json()) as { full_name: string }[])
      yield repo.full_name;
    const next = /<([^>]+)>;\s*rel="next"/.exec(
      r.headers.get("link") ?? "",
    )?.[1];
    path =
      next === undefined
        ? null
        : new URL(next, base).pathname + new URL(next, base).search;
  }
}

type Outcome =
  | { readonly kind: "counted"; readonly names: Names }
  | { readonly kind: "empty" | "gone" | "failed" };

const isNames = (v: unknown): v is Names =>
  typeof v === "object" &&
  v !== null &&
  KINDS.every((k) => {
    const n: unknown = Reflect.get(v, k);
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  });

/** One repository's check, started and waited for. */
async function checked(fullName: string): Promise<Outcome> {
  const path = `/api/admin/repos/${encodeURIComponent(fullName)}/check`;
  let started: Response | undefined;
  for (let tries = 0; tries < BUSY_TRIES; tries++) {
    started = await ask(path);
    if (started.status !== 409) break;
    await sleep(BUSY_WAIT_MS);
  }
  if (started === undefined) return { kind: "failed" };
  if (started.status === 404) return { kind: "gone" };
  if (started.status !== 202 && started.status !== 200)
    return { kind: "failed" };
  let body = (await started.json()) as Record<string, unknown>;
  if (body["empty"] === true) return { kind: "empty" };
  const id = body["id"];
  if (typeof id !== "string") return { kind: "failed" };
  const until = Date.now() + CHECK_WAIT_MS;
  while (body["running"] === true || started.status === 202) {
    if (Date.now() > until) return { kind: "failed" };
    await sleep(POLL_MS);
    started = await ask(`${path}?id=${encodeURIComponent(id)}`);
    if (started.status !== 200 && started.status !== 202)
      return { kind: "failed" };
    body = (await started.json()) as Record<string, unknown>;
  }
  const names = body["names"];
  if (body["error"] !== undefined) return { kind: "failed" };
  if (names === undefined)
    throw new Error(
      "a check answered no counts: this instance's engine is from before them, so deploy first",
    );
  return isNames(names) ? { kind: "counted", names } : { kind: "failed" };
}

const totals: Record<(typeof KINDS)[number], number> = {
  dot_git: 0,
  linked_gitmodules: 0,
  too_long: 0,
  other: 0,
};
const seen = {
  listed: 0,
  counted: 0,
  empty: 0,
  gone: 0,
  failed: 0,
  holding: 0,
};
for await (const fullName of repositories()) {
  seen.listed++;
  const out = await checked(fullName);
  if (out.kind !== "counted") seen[out.kind]++;
  else {
    seen.counted++;
    if (KINDS.some((k) => out.names[k] > 0)) seen.holding++;
    for (const k of KINDS) totals[k] += out.names[k];
  }
  if (seen.listed % 25 === 0)
    console.error(`… ${String(seen.listed)} repositories so far`);
}
console.log(
  JSON.stringify(
    {
      repositories: seen.listed,
      checked: seen.counted,
      storing_nothing: seen.empty,
      gone_meanwhile: seen.gone,
      failed: seen.failed,
      holding_any: seen.holding,
      entries: totals,
    },
    null,
    2,
  ),
);
