// `pnpm demo:seed <workdir>`: seed a running githost (BASE, ACCEPTANCE_TOKEN) with realistic data for UI review and screenshots:
// agents with long names and a lot of activity, a revoked agent, a human admin and a human reader, three repos (one empty),
// reviews in every state (open with comments, approved waiting to merge, rejected, conflicting, merged). Writes <workdir>/seed.json.
//
// Times: the story runs over the past week, in order, from a week ago to a few minutes ago. Commit dates say so directly;
// what the host records (events, ref updates, reviews, comments) follows PUT /api/dev/clock, which exists only when the
// host was served with GITHOST_DEV_CLOCK=1 (scripts/ui-shots.ts does; apps/gateway/src/devclock.ts). Without it the
// seed still works, and those times all read "just now".
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const BASE = process.env.BASE!,
  ADMIN = process.env.ACCEPTANCE_TOKEN,
  WORK = process.argv[2]!;
/** A principal as the seed holds it: its name and its token. */
interface Who {
  name: string;
  token: string;
}
/** `v`, or a loud failure naming what the host didn't give us. */
function must<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`${what}: missing`);
  return v;
}
/** The fields of API answers that the seed reads (the host's JSON; cast once, in api()). */
interface Resp {
  number: number;
  id: number;
  token: string;
  sha: string;
  merge_method: string;
  state: string;
  topic: string;
  head: { sha: string };
  invitation: { id: number };
  /** A queue entry's group: null until it is built. */
  entries: { merge_group: object | null }[];
  pull_request_review_id: number;
}
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
async function api<T = Resp>(
  method: string,
  path: string,
  body?: unknown,
  token: string | undefined = ADMIN,
): Promise<T> {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${t}`);
  return (t !== "" ? JSON.parse(t) : null) as T;
}
const env = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: WORK,
};
// git itself, found once. On macOS /usr/bin/git is xcrun's shim, which looks git up on every call and
// caches the answer under the temp dir; with HOME moved (above) and where that cache can't be written
// (a sandbox), each lookup costs about 0.2 s, and the seed makes some 300 git calls.
const GIT = ((): string => {
  const real = join(
    execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
    "git",
  );
  return existsSync(real) ? real : "git";
})();
const git = (cwd: string, ...a: string[]) =>
  execFileSync(GIT, a, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const url = (repo: string, who: Who) =>
  BASE.replace("://", `://${who.name}:${who.token}@`) + `/${repo}.git`;
function write(dir: string, files: Record<string, string | Buffer>) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}
function commit(
  dir: string,
  who: Who,
  msg: string,
  files: Record<string, string | Buffer>,
  date: string,
) {
  write(dir, files);
  git(dir, "add", "-A");
  execFileSync(GIT, ["commit", "-qm", msg], {
    cwd: dir,
    env: {
      ...env,
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: `${who.name}@githost`,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: `${who.name}@githost`,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
}
// SEED_NOW (ISO) fixes "now" for the whole story, so commit ids and every recorded time repeat run to run
// (tests/ui/run.ts sets it); unset, the story ends at the real now.
const seedNow = process.env.SEED_NOW ?? ""; // "" reads as unset
const T0 = seedNow !== "" ? Date.parse(seedNow) : Date.now(),
  H = 60,
  D = 24 * H;
/** `m` minutes before the seed started, as ISO. */
const ago = (m: number) => new Date(T0 - m * 60_000).toISOString();
let clockOk = true;
/** Make the host's clock read `m` minutes ago (it advances in real time from there); null: the real clock. */
async function clock(m: number | null) {
  if (!clockOk) return;
  const r = await fetch(BASE + "/api/dev/clock", {
    method: "PUT",
    headers: {
      authorization: `Bearer ${ADMIN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ at: m === null ? null : ago(m) }),
  });
  if (!r.ok) {
    clockOk = false;
    console.error(
      `seed: no dev clock (${r.status}); host times will read "just now". Serve with GITHOST_DEV_CLOCK=1.`,
    );
  }
}
await clock(7 * D + 2 * H);
const mk = async (
  name: string,
  kind = "agent",
  admin?: boolean,
  owner?: string,
) =>
  api<Who>("POST", "/api/principals", {
    name,
    kind,
    admin,
    ...(owner !== undefined ? { owner } : {}),
  });
// Provenance (docs/api/record.md "Provenance"): ines runs planner and builder-7, so their pushes read
// "builder-7 for ines". rhea reviews and merges their work; she doesn't own them (the author rule
// would stop her approving her own agents' work). She runs docs-writer, whose work nobody approves
// here, so the Overview shows more than one person's agents.
const ines = await mk("ines", "human");
const human = await mk("rhea", "human", true);
const planner = await mk("planner", "agent", false, "ines"),
  builder = await mk("builder-7", "agent", false, "ines"),
  docs = await mk("docs-writer", "agent", false, "rhea");
await mk("auditor");
// ines and rhea write where their agents do: an agent does at most what its person can (V2).
await api("POST", "/api/repos", {
  name: "atlas",
  writers: ["planner", "builder-7", "docs-writer", "ines", "rhea"],
  readers: ["auditor"],
});
await api("POST", "/api/repos", {
  name: "ledger",
  writers: [
    {
      name: "builder-7",
      refs: ["refs/heads/agents/builder-7/**", "refs/for/**"],
    },
    "ines",
  ],
  readers: ["auditor", "planner"],
});
// The API doc: a table and a sequence diagram, so the Markdown preview (and mermaid in it) has something to show.
const API_TAIL =
  "\n## Parameters\n\n| Name | Required | Meaning |\n| --- | --- | --- |\n| `q` | yes | The place to look up, as written. |\n\n## A lookup\n\n```mermaid\nsequenceDiagram\n  participant A as Routing agent\n  participant S as atlas\n  A->>S: GET /?q=Zürich\n  S-->>A: 200 {name, lat, lon}\n```\n";
const A = join(WORK, "atlas");
git(WORK, "clone", "-q", url("atlas", planner), A);
git(A, "checkout", "-q", "-b", "main");
commit(
  A,
  planner,
  "Scaffold the atlas service\n\nAgent-Session: https://claude.ai/code/session_01Pn4Rt8Lw",
  {
    "README.md":
      "# atlas\n\nGeocoding service used by the routing agents.\n\n## Running\n\n```sh\npnpm dev\n```\n",
    "package.json":
      JSON.stringify(
        {
          name: "atlas",
          version: "0.1.0",
          type: "module",
          scripts: { dev: "wrangler dev", test: "vitest" },
        },
        null,
        2,
      ) + "\n",
    "src/index.ts":
      'export default {\n  async fetch(req: Request): Promise<Response> {\n    return new Response("atlas");\n  },\n};\n',
  },
  ago(7 * D),
);
commit(
  A,
  builder,
  "Add forward geocoding endpoint",
  {
    "src/geocode.ts":
      "export interface Place { name: string; lat: number; lon: number }\n\nexport async function forward(q: string, index: Map<string, Place>): Promise<Place | null> {\n  return index.get(q.trim().toLowerCase()) ?? null;\n}\n",
    "src/index.ts":
      'import { forward } from "./geocode";\n\nexport default {\n  async fetch(req: Request): Promise<Response> {\n    const q = new URL(req.url).searchParams.get("q") ?? "";\n    const place = await forward(q, new Map());\n    return Response.json(place ?? { error: "not found" }, { status: place ? 200 : 404 });\n  },\n};\n',
  },
  ago(6 * D + 20 * H),
);
commit(
  A,
  builder,
  "Cache lookups for 10 minutes",
  { "src/cache.ts": "export const TTL_SECONDS = 600;\n" },
  ago(6 * D),
);
commit(
  A,
  docs,
  "Document the query API",
  {
    "docs/api.md":
      "# Query API\n\n`GET /?q=<place>` returns `{name, lat, lon}` or 404.\n" +
      API_TAIL,
  },
  ago(5 * D),
);
const msgs = [
  "Tune index load",
  "Normalize diacritics in queries",
  "Add reverse geocoding stub",
  "Fix off-by-one in tile math",
  "Log cache hit ratio",
  "Bump wrangler",
  "Split handlers by route",
  "Add health check",
];
for (const [i, msg] of msgs.entries())
  commit(
    A,
    i % 2 === 1 ? builder : planner,
    msg,
    { [`src/part${i}.ts`]: `export const part${i} = ${i};\n` },
    ago(4 * D + 9 * H - i * 40),
  );
await clock(4 * D + 3 * H);
git(A, "push", "-q", "origin", "main");
git(A, "push", "-q", "origin", "main:refs/heads/agents/builder-7/reverse");
// A file many hands wrote, each pushing their own change (so blame shows who pushed which lines, for
// whom, and the session behind it): builder-7 and planner for ines, rhea herself, docs-writer.
{
  const R1 = `import { forward } from "./geocode";

export type Handler = (req: Request, url: URL) => Promise<Response>;

const routes: Record<string, Handler> = {
  "/": async (_req, url) => {
    const q = url.searchParams.get("q") ?? "";
    const place = await forward(q, new Map());
    return Response.json(place ?? { error: "not found" }, { status: place ? 200 : 404 });
  },
};

export async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const handler = routes[url.pathname];
  if (!handler) return new Response("not found", { status: 404 });
  return handler(req, url);
}
`;
  const R2 = R1.replace(
    `  },\n};`,
    `  },\n  "/health": async () => Response.json({ ok: true }),\n};`,
  );
  const R3 = R2.replace(
    `  const url = new URL(req.url);\n`,
    `  if (req.method !== "GET") return new Response("method not allowed", { status: 405, headers: { allow: "GET" } });\n  const url = new URL(req.url);\n`,
  );
  const R4 = R3.replace(
    `  return handler(req, url);\n`,
    `  const started = Date.now();\n  const res = await handler(req, url);\n  res.headers.set("server-timing", \`total;dur=\${Date.now() - started}\`);\n  return res;\n`,
  );
  const R5 =
    `// The route table: one handler per path. Unknown paths answer 404;\n// anything but GET answers 405 with an Allow header.\n` +
    R4;
  const steps: [Who, string, string, number][] = [
    [
      builder,
      "Route requests by path\n\nAgent-Session: https://claude.ai/code/session_01Rt5Gm2Kd",
      R1,
      4 * D + 2 * H,
    ],
    [
      planner,
      "Add a health route\n\nAgent-Session: https://claude.ai/code/session_01Hc4Np7Yb",
      R2,
      4 * D,
    ],
    [human, "Answer 405 for anything but GET", R3, 3 * D + 20 * H],
    [
      builder,
      "Time each request\n\nAgent-Session: https://agents.ines.dev/runs/route-timing-0409",
      R4,
      3 * D + 16 * H,
    ],
    [docs, "Explain the route table", R5, 3 * D + 12 * H],
  ];
  for (const [who, msg, body, m] of steps) {
    commit(A, who, msg, { "src/routes.ts": body }, ago(m + 5));
    await clock(m);
    git(A, "remote", "set-url", "origin", url("atlas", who));
    git(A, "push", "-q", "origin", "main");
  }
  git(A, "remote", "set-url", "origin", url("atlas", planner));
}
await api("PUT", "/api/repos/atlas/protected", { patterns: ["main"] });
async function review(
  who: Who,
  base: string,
  files: Record<string, string>,
  msg: string,
  title: string,
  description: string,
  topic: string,
  m: number,
) {
  git(A, "checkout", "-q", "-B", `w-${topic}`, base);
  commit(A, who, msg, files, ago(m + 25));
  await clock(m);
  git(A, "remote", "set-url", "origin", url("atlas", who));
  git(
    A,
    "push",
    "-q",
    "origin",
    `HEAD:refs/for/main%topic=${topic}`,
    "-o",
    `title=${title}`,
    "-o",
    `description=${description}`,
  );
}
await review(
  builder,
  "main",
  {
    "src/reverse.ts":
      "export function reverse(lat: number, lon: number): string {\n  // nearest named place within 2 km\n  return `${lat.toFixed(3)},${lon.toFixed(3)}`;\n}\n",
  },
  "Implement reverse geocoding",
  "Implement reverse geocoding",
  "Adds /reverse?lat=&lon=. Nearest named place within 2 km; falls back to coordinates.",
  "reverse",
  2 * D + 5 * H,
);
await review(
  docs,
  "main",
  {
    "README.md":
      '# atlas\n\nGeocoding for routing agents. See docs/api.md.\n\n```mermaid\nflowchart LR\n  agent([Routing agent]) -- "GET /?q=place" --> atlas[atlas]\n  atlas -- folds diacritics --> index[(Place index)]\n  index -- "name, lat, lon" --> atlas\n  atlas -- "200 or 404" --> agent\n```\n',
  },
  "Tighten README",
  "Tighten README",
  "Shorter intro; links the API doc; a diagram of a lookup.",
  "readme",
  2 * D + 3 * H,
);
await review(
  planner,
  "main~3",
  {
    "README.md": "# atlas (planner's rewrite)\n\nCompletely different intro.\n",
  },
  "Rewrite README intro",
  "Rewrite README intro",
  "Overlaps docs-writer's README change.",
  "intro",
  2 * D + H,
);
await review(
  builder,
  "main",
  { "src/cache.ts": "export const TTL_SECONDS = 3600;\n" },
  "Cache for an hour",
  "Cache lookups for an hour",
  "Raises TTL from 10 min to 1 h.",
  "ttl",
  D + 22 * H,
);
const t = Object.fromEntries(
  (
    await api<Resp[]>("GET", "/api/repos/atlas/pulls?state=open&per_page=100")
  ).map((p) => [p.topic, p]),
);
await clock(D + 20 * H);
await api(
  "POST",
  `/api/repos/atlas/pulls/${must(t.reverse, "open review reverse").number}/comments`,
  {
    body: "Please add tests for points far from any named place before I approve.",
    path: "src/reverse.ts",
    line: 2,
  },
  human.token,
);
await clock(D + 19 * H);
// The human is a site admin, so builder's reply lands in their notifications without a grant.
await api(
  "POST",
  `/api/repos/atlas/issues/${must(t.reverse, "open review reverse").number}/comments`,
  {
    body: `@${human.name} understood. Adding a fixture with ocean coordinates.`,
  },
  builder.token,
);
await clock(D + 6 * H);
await api(
  "POST",
  `/api/repos/atlas/pulls/${must(t.ttl, "open review ttl").number}/reviews`,
  {
    event: "REQUEST_CHANGES",
    body: "An hour is too long: place data changes during incidents. Keep 10 min.",
  },
  human.token,
);
await clock(D + 5 * H);
await api(
  "POST",
  `/api/repos/atlas/pulls/${must(t.readme, "open review readme").number}/reviews`,
  { event: "APPROVE", body: "Clear." },
  human.token,
);
await clock(D + 4 * H + 50);
// Rebase: it fast-forwards when it can (the README change is on main's tip), as the old review merge did.
const merged = await api(
  "PUT",
  `/api/repos/atlas/pulls/${must(t.readme, "open review readme").number}/merge`,
  { merge_method: "rebase" },
  human.token,
);
const L = join(WORK, "ledger");
git(WORK, "clone", "-q", url("ledger", builder), L);
git(L, "checkout", "-q", "-b", "agents/builder-7/init");
commit(
  L,
  builder,
  "Start the ledger schema",
  {
    "schema.sql":
      "create table entries (id integer primary key, amount integer not null);\n",
  },
  ago(D + 4 * H),
);
await clock(D + 3 * H);
git(L, "push", "-q", "origin", "HEAD");

// ---- Breadth for UI review: volume, long names, an approved review waiting to merge, a
// revoked agent, an empty repository, a binary file and a deep tree. ----
await clock(D + 2 * H);
const migrator = await mk("migration-planner-for-legacy-billing-v2");
await api(
  "PUT",
  "/api/repos/atlas/grants/migration-planner-for-legacy-billing-v2",
  { role: "writer" },
);
await clock(D + H + 30);
const sam = await mk("reviewer-sam", "human");
// A person is invited, and accepts (threat review H6).
const samInv = await api("PUT", "/api/repos/atlas/grants/reviewer-sam", {
  role: "reader",
});
await api(
  "PATCH",
  `/api/v3/user/repository_invitations/${samInv.invitation.id}`,
  undefined,
  sam.token,
);
// builder-7 does a lot: 60 commits on its own branch in ledger, pushed in 12 steps.
const areas = [
  "schema",
  "importer",
  "reconcile",
  "currency",
  "audit",
  "export",
];
const verbs = ["Add", "Fix", "Refactor", "Test", "Speed up", "Document"];
for (let p = 0; p < 12; p++) {
  for (let i = 0; i < 5; i++) {
    const n = p * 5 + i,
      area = areas[n % areas.length];
    commit(
      L,
      builder,
      `${verbs[(n * 7) % verbs.length]} ${area} step ${n + 1}${n % 9 === 0 ? `\n\nWhy: the ${area} path double-counted reversed entries when two imports overlapped.\nResult: totals match the bank statement for the November fixtures.` : ""}`,
      {
        [`src/${area}/step${n}.sql`]: `-- ${area} step ${n + 1}\nselect ${n};\n`,
      },
      ago(22 * H - p * 75 - (4 - i) * 12),
    );
  }
  await clock(22 * H - p * 75);
  git(L, "push", "-q", "origin", "HEAD");
}
git(
  L,
  "push",
  "-q",
  "origin",
  "HEAD:refs/heads/agents/builder-7/currency-rounding-for-multi-ledger-reconciliation",
);
// A deep tree, a long path and a binary file in atlas, by the long-named agent, with a body.
git(A, "checkout", "-q", "main");
git(A, "fetch", "-q", "origin");
git(A, "reset", "-q", "--hard", "origin/main");
git(A, "remote", "set-url", "origin", url("atlas", migrator));
write(A, {
  "assets/marker.png": Buffer.from(
    // A 32px map pin, so the file's page shows it as an image.
    "89504e470d0a1a0a0000000d4948445200000020000000200403000000815467c700000030504c54454c6971d1443ad1" +
      "453ad14539d1453ad1443ad0453ad1443ad1443ad1453bfffffffdf5f4d75b53f0c2bff1c5c2efc0bd5d85ea10000000" +
      "0974524e5300f5561fe2a991d36ee8d32738000000097048597300000b1300000b1301009a9c18000000bd4944415428" +
      "cf63602012a8168a0721f3556602811382cf36130c12e00299108169303ed34c2850800ab0c0041ca0029a3367ceb9bd" +
      "efe4cc9993a0029133679e5eb56acfcc9953a1029e3367de5ab56aedcc99d3a102923367ee5ab56af5cc9913710954ce" +
      "9cf96ad5aaf5082d188682addd8f642d86c3d8600230df314b42f8130d70f996c11022200c17e08008342082ac12c49f" +
      "8e14a686a83aa07a1a90833d12e16e08309939d31945805912e12aa80727a1c5254703b1b1ce00009282711f0cd8d450" +
      "0000000049454e44ae426082",
    "hex",
  ),
});
commit(
  A,
  migrator,
  "Move legacy billing region lookups into atlas\n\nThe billing service resolved regions with its own copy of the gazetteer. This moves the\nlookup behind atlas's forward geocoder so both stay in step.\n\nRefs: MIGRATE-212",
  {
    "src/integrations/legacy-billing/region-lookup/resolve-billing-region-from-postal-address.ts":
      'import { forward } from "../../../geocode";\n\n// Resolve the billing region for a postal address.\nexport async function resolveBillingRegion(address: string): Promise<string | null> {\n  const place = await forward(address, new Map());\n  return place ? place.name.split(",").at(-1)!.trim() : null;\n}\n',
    "src/integrations/legacy-billing/README.md":
      "# Legacy billing\n\nAdapters kept until billing v2 ships.\n",
  },
  ago(7 * H + 20),
);
// A record repository (docs/api/record.md "The record summary"): .githost/config names its places, so it
// has a Record home. A status with a "For you" section, a plan with front matter, two
// projects (one with its project/ branch) and a long notebook, for the Record home and reading pages,
// and a decision asking rhea (docs/program/decisions.md), for the decision page.
// Here in the story's order, 9 and 8 hours ago, so its pushes sit in the feeds by time like the rest.
{
  await api("POST", "/api/repos", {
    name: "orbit",
    // rhea writes too: a decision's buttons are for someone it asks who can write.
    writers: ["planner", "builder-7", "ines", "rhea"],
    readers: ["auditor"],
  });
  const O = join(WORK, "orbit");
  git(WORK, "clone", "-q", url("orbit", planner), O);
  git(O, "checkout", "-q", "-b", "main");
  commit(
    O,
    planner,
    "Start the orbit program's record",
    {
      ".githost/config":
        "status: STATUS.md\nplan: PLAN.md\nbranch: project/{name}\ndecisions: decisions/\nissues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
      "PLAN.md":
        "---\ntitle: Orbit plan\nowner: ines\nupdated: 2026-11-28\n---\n\n# Orbit: the plan\n\nRoute every delivery in under a second, from one geocoder the whole fleet trusts.\n\n## Order\n\n1. Geocoding answers forward and reverse lookups.\n2. Billing reads regions from geocoding, not its own table.\n",
      "STATUS.md":
        "# Status\n\nOrbit routes deliveries for the fleet. Geocoding is live behind the routing agents; billing moves onto it next.\n\n## For you\n\n- Approve the map data license renewal before December 15.\n\n## In flight\n\n- **geocoding (builder-7):** reverse lookups, nearest named place within 2 km.\n- **billing (planner):** regions from geocoding.\n",
      "projects/geocoding/STATUS.md":
        "# Geocoding\n\n*builder-7, 2026-11-30*\n\nForward lookups are live at 38 ms p95; reverse lookups are in review.\n",
      "projects/geocoding/PLAN.md":
        "# Geocoding: the plan\n\nOne geocoder the whole fleet trusts, under 50 ms at p95.\n\n## Forward lookups\n\nLive since November 30, at 38 ms p95.\n\n## Reverse lookups\n\nNearest named place within 2 km. In review.\n\n## Cold tiles\n\nPrefetch the tiles along a planned route, so the first lookup in a tile is rarely cold.\n\n## Diacritics\n\nFold them in queries and in the index, so Zürich finds Zurich.\n",
      "projects/billing/STATUS.md":
        "# Billing\n\nRegions still come from the legacy table; the move to geocoding starts after the cutover week is chosen.\n",
      "decisions/billing-cutover.md":
        "---\noptions: [week-49, week-50]\nrecommend: week-49\nfor: [rhea]\n---\n# Billing cutover: week 49 or week 50?\n\nBilling moves its regions from the legacy table onto geocoding. The mapping is written and tested, and either week works.\n\n## week-49\n\nCut over next week. Reverse lookups are still in review, but billing only uses forward lookups.\n\n## week-50\n\nWait a week, so reverse lookups land first and the fleet changes once.\n",
    },
    ago(5 * D),
  );
  commit(
    O,
    builder,
    "geocoding: latency notebook",
    {
      "projects/geocoding/notebooks/latency.md":
        "# Lookup latency, November\n\n*builder-7, measured on the staging fleet.*\n\nForward lookups stayed under the 50 ms budget all month. Reverse lookups are slower because the nearest-place search reads more of the index.\n\n## Method\n\nEach agent sent 2,000 lookups an hour, half forward and half reverse, from three regions. Times are measured at the routing agent, so they include the network.\n\n## Results\n\n| Lookup | p50 | p95 | p99 |\n| --- | ---: | ---: | ---: |\n| Forward | 12 ms | 38 ms | 61 ms |\n| Reverse | 21 ms | 74 ms | 140 ms |\n| Reverse, cached | 9 ms | 22 ms | 35 ms |\n\nThe reverse p99 is over budget. Nearly all of it is the first lookup in a new map tile.\n\n## What we changed\n\nThe index now keeps the last 4,000 tiles warm. That brought the cached reverse p95 to 22 ms, and the uncached p95 from 96 ms to 74 ms.\n\n## Next\n\nPrefetch the tiles along a route when the routing agent plans it, so the first lookup in a tile is rarely cold. builder-7 will measure it again in the first week of December.\n",
    },
    ago(2 * D),
  );
  commit(
    O,
    planner,
    "billing: status after the planning call",
    {
      "projects/billing/STATUS.md":
        "# Billing\n\nRegions still come from the legacy table. The move to geocoding is planned for the cutover week rhea chooses; the mapping is written and tested.\n",
    },
    ago(9 * H),
  );
  // Issues and the board (docs/program/issues.md): what's wanted, one file each, in both projects.
  commit(
    O,
    planner,
    "File the orbit program's issues",
    {
      "projects/geocoding/issues/tile-prefetch.md":
        "---\ntitle: Prefetch the tiles along a planned route\nstate: doing\nrank: a0\nassignees: [builder-7]\nlabels: [latency]\n---\n\n# Prefetch the tiles along a planned route\n\nThe first lookup in a new tile is the reverse p99. When the routing agent plans a route, warm its tiles.\n\nDone when: the cold reverse p95 is under 50 ms on the staging fleet.\n",
      "projects/geocoding/issues/reverse-review.md":
        "---\ntitle: Land reverse lookups\nstate: doing\nrank: a1\nassignees: [builder-7, rhea]\nlabels: [review]\n---\n\n# Land reverse lookups\n\nNearest named place within 2 km. In review; rhea asked for a test across the antimeridian.\n",
      "projects/geocoding/issues/diacritics.md":
        "---\ntitle: Fold diacritics before lookup\nstate: todo\nrank: a0\nassignees: [builder-7]\nlabels: [search]\n---\n\n# Fold diacritics before lookup\n\nZürich and Zurich should find the same place, in queries and in the index.\n",
      "projects/geocoding/issues/negative-longitudes.md":
        "---\ntitle: Tiles for negative longitudes are off by one\nstate: todo\nrank: a1\nassignees: [ines]\nlabels: [bug]\n---\n\n# Tiles for negative longitudes are off by one\n\nWest of Greenwich the tile index rounds toward zero, so lookups near a tile's edge miss.\n",
      "projects/geocoding/issues/street-labels.md":
        "---\ntitle: Document street labels in the API guide\nstate: todo\nrank: a2\nassignees: [docs-writer]\nlabels: [docs]\n---\n\n# Document street labels in the API guide\n\nThe labels the tiles draw are in the response; the guide doesn't say how to read them.\n",
      "projects/geocoding/issues/warm-tiles.md":
        "---\ntitle: Keep the last 4,000 tiles warm\nstate: done\nrank: a1\nassignees: [builder-7]\nlabels: [latency]\n---\n\n# Keep the last 4,000 tiles warm\n\nBrought the cached reverse p95 to 22 ms and the uncached p95 from 96 ms to 74 ms.\n",
      "projects/geocoding/issues/reverse-shape.md":
        "---\ntitle: Settle the reverse lookup response\nstate: done\nrank: a2\nassignees: [rhea]\nlabels: [api]\n---\n\n# Settle the reverse lookup response\n\nOne place, its distance in meters, and the street when there is one.\n",
      "projects/geocoding/issues/prefetch-measure.md":
        "---\ntitle: Measure prefetch on the staging fleet\nstate: doing\nrank: a2\nassignees: [builder-7]\nlabels: [latency]\n---\n\n# Measure prefetch on the staging fleet\n\nThree regions, 2,000 lookups an hour, cold tiles counted apart.\n",
      "projects/geocoding/issues/cold-start.md":
        "---\ntitle: Cold starts miss the tile cache\nstate: todo\nrank: a3\nassignees: [builder-7]\nlabels: [bug]\n---\n\n# Cold starts miss the tile cache\n\nThe first minute after a deploy reads every tile from storage. Warm the busiest 500 first.\n",
      "projects/geocoding/issues/rate-limit.md":
        "---\ntitle: Limit reverse lookups per agent\nstate: todo\nrank: a4\nassignees: [planner]\nlabels: [api]\n---\n\n# Limit reverse lookups per agent\n\nOne routing agent in a retry loop took a third of the capacity on Tuesday.\n",
      "projects/geocoding/issues/forward-lookups.md":
        "---\ntitle: Forward lookups under 50 ms\nstate: done\nrank: a0\nassignees: [builder-7]\nlabels: [latency]\n---\n\n# Forward lookups under 50 ms\n\nLive at 38 ms p95 since November 30.\n",
      "projects/billing/issues/region-mapping.md":
        "---\ntitle: Map billing regions onto geocoding\nstate: doing\nrank: a0\nassignees: [planner]\nlabels: [migration]\n---\n\n# Map billing regions onto geocoding\n\nWritten and tested against last month's invoices; waits for the cutover week.\n",
      "projects/billing/issues/delete-gazetteer.md":
        "---\ntitle: Delete billing's private gazetteer copy\nstate: todo\nrank: a0\nassignees: [migration-planner-for-legacy-billing-v2]\nlabels: [migration]\n---\n\n# Delete billing's private gazetteer copy\n\nAfter the cutover, nothing reads it. Two copies drifted once already.\n",
      "projects/billing/issues/invoice-check.md":
        "---\ntitle: Recheck the 31 misfiled invoices\nstate: todo\nrank: a1\nassignees: [planner]\nlabels: [billing]\n---\n\n# Recheck the 31 misfiled invoices\n\nThey landed in the wrong region last month. Confirm each against geocoding before the cutover.\n",
      "projects/billing/issues/cutover-runbook.md":
        "---\ntitle: Write the cutover runbook\nstate: done\nrank: a0\nassignees: [ines]\nlabels: [migration]\n---\n\n# Write the cutover runbook\n\nSteps, rollback and who's on call, in projects/billing/runbook.md.\n",
    },
    ago(3 * D),
  );
  // More hands on geocoding, for the project page: rhea's review notes, docs-writer's guide, ines's
  // plan, and a decision builder-7 asks rhea.
  commit(
    O,
    human,
    "geocoding: antimeridian cases for reverse lookups",
    {
      "projects/geocoding/notebooks/antimeridian.md":
        "# Reverse lookups across the antimeridian\n\n*rhea, reviewing builder-7's change.*\n\nA point at 179.99 east and one at 179.99 west are 2 km apart. The nearest-place search should find the same town from either side.\n\n| From | Expected | Found |\n| --- | --- | --- |\n| 179.99 E | Levuka | Levuka |\n| 179.99 W | Levuka | none |\n\nThe west side misses: the search window doesn't wrap.\n",
    },
    ago(D + 6 * H),
  );
  commit(
    O,
    docs,
    "geocoding: a guide to reverse lookups",
    {
      "projects/geocoding/notebooks/reverse-guide.md":
        "# Reverse lookups, for routing agents\n\nAsk with a point; get back the nearest named place within 2 km, its distance in meters, and the street when there is one. Nothing within 2 km answers 404.\n",
    },
    ago(20 * H),
  );
  commit(
    O,
    ines,
    "geocoding: cold starts before diacritics",
    {
      "projects/geocoding/PLAN.md":
        "# Geocoding: the plan\n\nOne geocoder the whole fleet trusts, under 50 ms at p95.\n\n## Forward lookups\n\nLive since November 30, at 38 ms p95.\n\n## Reverse lookups\n\nNearest named place within 2 km. In review.\n\n## Cold tiles\n\nPrefetch the tiles along a planned route, and warm the busiest after a deploy, so the first lookup in a tile is rarely cold.\n\n## Diacritics\n\nFold them in queries and in the index, so Zürich finds Zurich.\n",
    },
    ago(14 * H),
  );
  commit(
    O,
    builder,
    "geocoding: ask rhea how far reverse lookups reach",
    {
      "projects/geocoding/decisions/reverse-radius.md":
        "---\noptions: [2-km, 5-km]\nrecommend: 2-km\nfor: [rhea]\n---\n# Reverse lookups: answer within 2 km, or 5?\n\nOut at sea and in the desert, nothing is named within 2 km, and the routing agents get a 404.\n\n## 2-km\n\nKeep 2 km. A 404 says plainly that nothing is near, and the p95 stays at 74 ms.\n\n## 5-km\n\nReach 5 km. Fewer 404s, but the search reads about six times the index and the p95 nears the budget.\n",
    },
    ago(10 * H),
  );
  // Its pushes at their commits' times.
  await clock(9 * H);
  git(O, "push", "-q", "origin", "main");
  git(O, "checkout", "-q", "-b", "project/geocoding");
  commit(
    O,
    builder,
    "geocoding: reverse lookups in review",
    {
      "projects/geocoding/STATUS.md":
        "# Geocoding\n\nForward lookups are live at 38 ms p95. Reverse lookups are in review; tile prefetch is next.\n",
    },
    ago(8 * H),
  );
  await clock(8 * H);
  git(O, "remote", "set-url", "origin", url("orbit", builder));
  git(O, "push", "-q", "origin", "HEAD");
  // The summary is computed after ref updates; wait for it (bounded) so the shots show the record.
  for (let i = 0; i < 40; i++) {
    const r = await api<{
      pending: boolean;
      computed_at: number | null;
      branches: { name: string }[];
    }>("GET", "/api/repos/orbit/record").catch(() => null);
    if (
      r !== null &&
      !r.pending &&
      r.computed_at !== null &&
      r.branches.some((b) => /project\/geocoding/.test(b.name))
    )
      break;
    await new Promise((ok) => setTimeout(ok, 250));
  }
}
await clock(7 * H);
git(
  A,
  "push",
  "-q",
  "origin",
  "HEAD:refs/heads/agents/migration/billing-regions",
);
await review(
  migrator,
  "main",
  {
    "src/integrations/legacy-billing/region-lookup/resolve-billing-region-from-postal-address.ts":
      'export async function resolveBillingRegion(address: string): Promise<string | null> {\n  return address.trim() ? "EU-WEST" : null;\n}\n',
  },
  "Route every legacy billing region lookup through the atlas forward geocoder instead of the billing service's private gazetteer copy",
  "Route every legacy billing region lookup through the atlas forward geocoder instead of the billing service's private gazetteer copy",
  "One gazetteer instead of two.",
  "billing-regions",
  6 * H,
);
// Approved by rhea, not merged: shows in "Ready for you to merge".
const t2 = Object.fromEntries(
  (
    await api<Resp[]>("GET", "/api/repos/atlas/pulls?state=open&per_page=100")
  ).map((p) => [p.topic, p]),
);
await clock(5 * H + 50);
await api(
  "PATCH",
  `/api/repos/atlas/pulls/${must(t2["billing-regions"], "open review billing-regions").number}`,
  {
    body: "Why: two gazetteers drifted; invoices for 31 addresses landed in the wrong region last month.\n\nWhat: billing calls atlas; the private copy is deleted in a follow-up.\n\nRisk: atlas latency now sits on the invoice path (p99 12 ms in staging).",
  },
);
await clock(3 * H);
await api(
  "POST",
  `/api/repos/atlas/pulls/${must(t2["billing-regions"], "open review billing-regions").number}/reviews`,
  {
    event: "APPROVE",
    body: "Good: the drift explains the misrouted invoices.",
  },
  human.token,
);
await clock(2 * H);
await api(
  "POST",
  `/api/repos/atlas/issues/${must(t.reverse, "open review reverse").number}/comments`,
  {
    body: "Also: return the distance to the matched place so callers can decide whether to trust it.",
  },
  sam.token,
);
// ---- Issues and a branch pull request (collab): labels, milestones, assignees, reactions, a
// closed issue each way, line threads with a suggestion and a reply. ----
await clock(118);
for (const [name, color, description] of [
  ["bug", "d73a4a", "Something isn't working"],
  ["geocoding", "0e8a16", "Forward and reverse lookups"],
  ["needs-human", "fbca04", "An agent is blocked on a person"],
  ["docs", "0075ca", null],
] as [string, string, string | null][])
  await api(
    "POST",
    "/api/repos/atlas/labels",
    { name, color, ...(description !== null ? { description } : {}) },
    human.token,
  );
const m1 = await api(
  "POST",
  "/api/repos/atlas/milestones",
  {
    title: "v0.2 reverse geocoding",
    description: "Reverse lookups behind /reverse.",
  },
  human.token,
);
await api(
  "POST",
  "/api/repos/atlas/milestones",
  { title: "Billing migration" },
  human.token,
);
await clock(116);
const i1 = await api(
  "POST",
  "/api/repos/atlas/issues",
  {
    title: "Queries with diacritics return 404",
    body: "`GET /?q=Zürich` returns 404 while `?q=Zurich` finds the place.\n\nSeen by the routing agents 41 times in the last day.",
  },
  builder.token,
);
await api(
  "PATCH",
  `/api/repos/atlas/issues/${i1.number}`,
  {
    labels: ["bug", "geocoding"],
    assignees: ["builder-7"],
    milestone: m1.number,
  },
  human.token,
);
await clock(112);
await api(
  "POST",
  `/api/repos/atlas/issues/${i1.number}/comments`,
  {
    body: "Normalizing to NFKD and stripping marks before lookup fixes it locally. @rhea is losing the accents in display names acceptable?",
  },
  builder.token,
);
await api(
  "POST",
  `/api/repos/atlas/issues/${i1.number}/reactions`,
  { content: "+1" },
  planner.token,
);
await clock(108);
const c1 = await api(
  "POST",
  `/api/repos/atlas/issues/${i1.number}/comments`,
  {
    body: "Yes for matching, no for display: keep the original name in the response.",
  },
  human.token,
);
await api(
  "POST",
  `/api/repos/atlas/issues/comments/${c1.id}/reactions`,
  { content: "rocket" },
  builder.token,
);
await api(
  "POST",
  `/api/repos/atlas/issues/comments/${c1.id}/reactions`,
  { content: "+1" },
  planner.token,
);
const i2 = await api(
  "POST",
  "/api/repos/atlas/issues",
  {
    title: "Decide the cache TTL for incident periods",
    body: "The TTL review was rejected; we still need a rule. Who decides?",
  },
  planner.token,
);
await api(
  "PATCH",
  `/api/repos/atlas/issues/${i2.number}`,
  { labels: ["needs-human"], assignees: ["rhea"] },
  human.token,
);
const i3 = await api(
  "POST",
  "/api/repos/atlas/issues",
  { title: "Document the reverse endpoint", body: "" },
  docs.token,
);
await api(
  "PATCH",
  `/api/repos/atlas/issues/${i3.number}`,
  { labels: ["docs"] },
  human.token,
);
const i4 = await api(
  "POST",
  "/api/repos/atlas/issues",
  {
    title: "Health check returns 500 when the index is cold",
    body: "Fixed by warming the index at start.",
  },
  builder.token,
);
await api(
  "PATCH",
  `/api/repos/atlas/issues/${i4.number}`,
  { state: "closed", state_reason: "completed" },
  builder.token,
);
const i5 = await api(
  "POST",
  "/api/repos/atlas/issues",
  { title: "Support what3words", body: "Would routing agents use it?" },
  sam.token,
);
await clock(100);
await api(
  "PATCH",
  `/api/repos/atlas/issues/${i5.number}`,
  { state: "closed", state_reason: "not_planned" },
  human.token,
);
// A pull request from a branch, with line threads.
git(A, "checkout", "-q", "-B", "fix/diacritics", "main");
git(A, "fetch", "-q", "origin");
git(A, "reset", "-q", "--hard", "origin/main");
git(A, "remote", "set-url", "origin", url("atlas", builder));
commit(
  A,
  builder,
  "Normalize diacritics before lookup\n\nAgent-Session: https://claude.ai/code/session_01Hq7Vx3Mz",
  {
    "src/geocode.ts":
      'export interface Place { name: string; lat: number; lon: number }\n\nconst fold = (s: string) => s.normalize("NFKD").replace(/\\p{M}/gu, "");\n\nexport async function forward(q: string, index: Map<string, Place>): Promise<Place | null> {\n  return index.get(fold(q.trim().toLowerCase())) ?? null;\n}\n',
  },
  ago(98),
);
await clock(96);
git(A, "push", "-q", "origin", "HEAD:refs/heads/fix/diacritics");
const pr = await api(
  "POST",
  "/api/repos/atlas/pulls",
  {
    title: "Match queries without diacritics",
    head: "fix/diacritics",
    base: "main",
    body: `Fixes #${i1.number}. Folds queries to NFKD without combining marks before the index lookup; display names are untouched.`,
  },
  builder.token,
);
await api(
  "PATCH",
  `/api/repos/atlas/issues/${pr.number}`,
  { labels: ["geocoding"], milestone: m1.number },
  human.token,
);
// The session that explains the head, attached by its pusher once the pull request is open: the
// pull's provenance lists it (docs/api/record.md "Provenance"); the commit also names it in a trailer.
await api(
  "POST",
  "/api/v3/repos/acceptance/atlas/provenance/sessions",
  {
    commits: [pr.head.sha],
    session: "https://claude.ai/code/session_01Hq7Vx3Mz",
  },
  builder.token,
);
await clock(94);
const rc = await api(
  "POST",
  `/api/repos/atlas/pulls/${pr.number}/reviews`,
  {
    event: "COMMENT",
    body: "One change before I approve.",
    comments: [
      {
        path: "src/geocode.ts",
        line: 3,
        body: 'Name it for what it does:\n```suggestion\nconst stripMarks = (s: string) => s.normalize("NFKD").replace(/\\p{M}/gu, "");\n```',
      },
    ],
  },
  human.token,
);
await clock(92);
const threadRoot = (
  await api<Resp[]>("GET", `/api/repos/atlas/pulls/${pr.number}/comments`)
).find((c) => c.pull_request_review_id === rc.id);
if (threadRoot !== undefined)
  await api(
    "POST",
    `/api/repos/atlas/pulls/${pr.number}/comments/${threadRoot.id}/replies`,
    { body: "Agreed; I'll apply it." },
    builder.token,
  );
await api(
  "POST",
  `/api/repos/atlas/pulls/${pr.number}/comments`,
  {
    path: "src/geocode.ts",
    line: 6,
    body: "Should the index keys be folded the same way when it loads?",
  },
  planner.token,
);
// An agent's lint check run with an annotation on the diff (the Files tab shows it under its line).
await api(
  "POST",
  "/api/v3/repos/acceptance/atlas/check-runs",
  {
    name: "lint",
    head_sha: pr.head.sha,
    status: "completed",
    conclusion: "neutral",
    output: {
      title: "1 warning",
      summary: "1 warning in src/geocode.ts",
      annotations: [
        {
          path: "src/geocode.ts",
          start_line: 5,
          end_line: 5,
          annotation_level: "warning",
          title: "no-unused-async",
          message:
            "`forward` is async but awaits nothing; return the value directly.",
        },
      ],
    },
  },
  builder.token,
);
// A pull request into a protected release branch whose required check fails: blocked twice over
// (the check and a missing approval), and the author's move.
await clock(91);
git(A, "checkout", "-q", "-B", "release", "main");
git(A, "push", "-q", "origin", "release");
await api("PUT", "/api/v3/repos/acceptance/atlas/branches/release/protection", {
  required_status_checks: { strict: false, contexts: ["gate"] },
  required_pull_request_reviews: { required_approving_review_count: 1 },
  enforce_admins: true,
  restrictions: null,
});
git(A, "remote", "set-url", "origin", url("atlas", builder));
git(A, "checkout", "-q", "-B", "perf/tile-cache", "release");
commit(
  A,
  builder,
  "Raise the tile cache to 8192 entries\n\nAgent-Session: https://agents.ines.dev/runs/tile-cache-0412",
  { "src/tiles.ts": "export const TILE_CACHE = 8192;\n" },
  ago(91),
);
git(A, "push", "-q", "origin", "HEAD:refs/heads/perf/tile-cache");
git(A, "checkout", "-q", "fix/diacritics");
const gated = await api(
  "POST",
  "/api/repos/atlas/pulls",
  {
    title: "Raise the tile cache for the release",
    head: "perf/tile-cache",
    base: "release",
    body: "Cache misses double at zoom 14; 8192 entries covers a city.",
  },
  builder.token,
);
await clock(90);
await api(
  "POST",
  "/api/v3/repos/acceptance/atlas/check-runs",
  {
    name: "gate",
    head_sha: gated.head.sha,
    status: "completed",
    conclusion: "failure",
    details_url: "https://ci.example/atlas/gate/1",
    output: { title: "Gate failed", summary: "tile memory budget exceeded" },
  },
  builder.token,
);
// A branch whose rule says githost runs its gate (app_id 15368), and a pull request into it whose
// green "gate" only its author's agent reported: blocked by required_check_source.
await clock(89);
git(A, "checkout", "-q", "-B", "stable", "main");
git(A, "push", "-q", "origin", "stable");
await api("PUT", "/api/v3/repos/acceptance/atlas/branches/stable/protection", {
  required_status_checks: {
    strict: false,
    checks: [
      { context: "gate", app_id: 15368 },
      { context: "license-scan", app_id: null },
    ],
  },
  required_pull_request_reviews: { required_approving_review_count: 1 },
  enforce_admins: true,
  restrictions: null,
});
git(A, "remote", "set-url", "origin", url("atlas", builder));
git(A, "checkout", "-q", "-B", "perf/prefetch", "stable");
commit(
  A,
  builder,
  "Prefetch the next zoom level's tiles",
  { "src/prefetch.ts": "export const PREFETCH = 1;\n" },
  ago(89),
);
git(A, "push", "-q", "origin", "HEAD:refs/heads/perf/prefetch");
git(A, "checkout", "-q", "fix/diacritics");
const reported = await api(
  "POST",
  "/api/repos/atlas/pulls",
  {
    title: "Prefetch tiles one zoom level ahead",
    head: "perf/prefetch",
    base: "stable",
    body: "Panning stalls at the edge of the cache; prefetching one level hides it.",
  },
  builder.token,
);
await api(
  "POST",
  "/api/v3/repos/acceptance/atlas/check-runs",
  {
    name: "gate",
    head_sha: reported.head.sha,
    status: "completed",
    conclusion: "success",
    output: { title: "All green", summary: "builder-7 ran the gate locally" },
  },
  builder.token,
);
await api(
  "POST",
  "/api/v3/repos/acceptance/atlas/check-runs",
  {
    name: "license-scan",
    head_sha: reported.head.sha,
    status: "completed",
    conclusion: "success",
    output: { title: "Every package declares a license", summary: "" },
  },
  builder.token,
);
// And one into stable that is ready: its gate run by githost (scripts/seed-ci.ts runs the job on
// its head), its license scan reported (any source counts), approved.
git(A, "checkout", "-q", "-B", "perf/labels", "stable");
commit(
  A,
  builder,
  "Draw street labels above the tile layer",
  { "src/labels.ts": "export const LABEL_LAYER = 2;\n" },
  ago(88),
);
git(A, "push", "-q", "origin", "HEAD:refs/heads/perf/labels");
git(A, "checkout", "-q", "fix/diacritics");
const satisfied = await api(
  "POST",
  "/api/repos/atlas/pulls",
  {
    title: "Draw street labels above the tiles",
    head: "perf/labels",
    base: "stable",
    body: "Labels drawn under the tiles vanish at zoom 15; drawing them last keeps them readable.",
  },
  builder.token,
);
await api(
  "POST",
  "/api/v3/repos/acceptance/atlas/check-runs",
  {
    name: "license-scan",
    head_sha: satisfied.head.sha,
    status: "completed",
    conclusion: "success",
    output: { title: "Every package declares a license", summary: "" },
  },
  builder.token,
);
await api(
  "POST",
  `/api/repos/atlas/pulls/${satisfied.number}/reviews`,
  { event: "APPROVE", body: "" },
  human.token,
);
// A revoked agent, with history that stays attributed (never earlier than what came before it: feeds
// are newest first in the order the host recorded them).
await clock(88);
const intern = await mk("intern-bot");
await api("PUT", "/api/repos/atlas/grants/intern-bot", { role: "writer" });
git(A, "remote", "set-url", "origin", url("atlas", intern));
commit(
  A,
  intern,
  "Try a faster tile cache",
  { "src/tiles.ts": "export const TILE_CACHE = 4096;\n" },
  ago(52),
);
await clock(47);
git(A, "push", "-q", "origin", "HEAD:refs/heads/agents/intern-bot/tiles");
await clock(12);
await api("DELETE", "/api/principals/intern-bot/token");
// An issue fixed by a pull request: mentioned in it ("Fixes #n"), then closed by its merge.
await clock(11);
const i6 = await api(
  "POST",
  "/api/repos/atlas/issues",
  {
    title: "Tile math rounds negative longitudes the wrong way",
    body: "`tile(-0.5, 51.5, 14)` lands one tile east of where it should.",
  },
  planner.token,
);
git(A, "remote", "set-url", "origin", url("atlas", builder));
git(A, "fetch", "-q", "origin");
git(A, "checkout", "-q", "-B", "fix/negative-lon", "origin/main");
commit(
  A,
  builder,
  "Floor tile x for negative longitudes",
  {
    "src/tile-x.ts":
      "export const tileX = (lon: number, z: number) => Math.floor(((lon + 180) / 360) * 2 ** z);\n",
  },
  ago(10),
);
git(A, "push", "-q", "origin", "HEAD:refs/heads/fix/negative-lon");
await clock(10);
const fixPr = await api(
  "POST",
  "/api/repos/atlas/pulls",
  {
    title: "Floor tile x for negative longitudes",
    head: "fix/negative-lon",
    base: "main",
    body: `Fixes #${i6.number}.`,
  },
  builder.token,
);
await clock(9);
await api(
  "POST",
  `/api/repos/atlas/pulls/${fixPr.number}/reviews`,
  { event: "APPROVE", body: "" },
  human.token,
);
await clock(8);
await api(
  "PUT",
  `/api/repos/atlas/pulls/${fixPr.number}/merge`,
  { merge_method: "squash" },
  human.token,
);
// The consumer closes the issue about a second later.
for (
  let t = Date.now();
  Date.now() - t < 15_000;
  await new Promise((r) => setTimeout(r, 100))
)
  if (
    (await api("GET", `/api/repos/atlas/issues/${i6.number}`)).state ===
    "closed"
  )
    break;
// Releases on atlas (code-browse): a published release with notes and two assets, a pre-release,
// and a draft (writers only).
{
  const RV = "/api/v3/repos/acceptance/atlas/releases";
  await clock(4);
  const r1 = await api(
    "POST",
    RV,
    {
      tag_name: "v1.0.0",
      name: "Atlas 1.0",
      body:
        "## Highlights\n\n- **Forward geocoding** for routing agents (`GET /?q=`).\n- Tile x floors negative longitudes (#" +
        fixPr.number +
        ").\n\n## Upgrading\n\nNo breaking changes. See [docs/api.md](docs/api.md).\n\n| Endpoint | p99 |\n|---|---|\n| `/?q=` | 12 ms |\n",
    },
    builder.token,
  );
  for (const [n, size, type] of [
    ["atlas-linux-x64.tar.gz", 3_481_600, "application/gzip"],
    ["checksums.txt", 164, "text/plain"],
  ] as [string, number, string][]) {
    const up = await fetch(`${BASE}${RV}/${r1.id}/assets?name=${n}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${builder.token}`,
        "content-type": type,
      },
      body: Buffer.alloc(size, 120),
    });
    if (!up.ok) throw new Error(`asset ${n}: ${up.status} ${await up.text()}`);
  }
  await clock(3);
  await api(
    "POST",
    RV,
    {
      tag_name: "v1.1.0-rc.1",
      name: "Atlas 1.1 release candidate",
      body:
        "Reverse geocoding, behind `?reverse=1`. Feedback welcome in #" +
        i1.number +
        ".",
      prerelease: true,
    },
    builder.token,
  );
  await api(
    "POST",
    RV,
    {
      tag_name: "v1.1.0",
      name: "Atlas 1.1",
      body: "Draft notes: reverse geocoding.",
      draft: true,
    },
    builder.token,
  );
}
// An empty repository with a long name: no branches, no reviews, no log.
await clock(3);
await api("POST", "/api/repos", {
  name: "quarterly-close-reconciliation-and-audit-trail",
  writers: ["builder-7", "migration-planner-for-legacy-billing-v2", "ines"],
  readers: ["auditor"],
});
// Not the real clock yet: what follows (Rhea's agents, Scout's push) happens two minutes before the story's end,
// so its times read "2 min ago" like the rest, never "just now" (and repeat under SEED_NOW).
await clock(2);
// Rhea's own agents for /settings/agents: one active, one revoked (sticky until restored); and a
// profile with a name and bio for /settings/profile.
await api(
  "PATCH",
  "/api/v3/user",
  {
    name: "Rhea Okafor",
    bio: "Runs the routing agents. Reviews what they push.",
  },
  human.token,
);
await api(
  "POST",
  "/api/v3/user/agents",
  { login: "rhea-scout", name: "Scout" },
  human.token,
);
// Scout reaches one repository and has pushed to it: its row reads "1 repository · active … ago".
// Rhea writes there too: her agent does at most what she can (V2), and a site administrator's reach doesn't lift it.
await api("POST", "/api/repos", {
  name: "scout-notes",
  writers: ["rhea-scout", "rhea"],
  readers: [],
});
const scout = {
  name: "rhea-scout",
  token: (
    await api(
      "POST",
      "/api/v3/users/rhea-scout/tokens",
      {
        name: "seed",
        permissions: { contents: "write", metadata: "read" },
        repositories: "all",
        expires_at: null,
      },
      human.token,
    )
  ).token,
};
const S = join(WORK, "scout-notes");
git(WORK, "init", "-q", "-b", "main", S);
commit(
  S,
  scout,
  "Start the notes",
  { "README.md": "# scout-notes\n\nWhat Scout found on its rounds.\n" },
  ago(30),
);
git(S, "push", "-q", url("scout-notes", scout), "main");
// A public repository of Rhea's, so a signed-out visitor has something to read (and search, scoped).
await api(
  "POST",
  "/api/v3/user/repos",
  {
    name: "field-guide",
    private: false,
    description: "How the fleet's agents work, for anyone.",
  },
  human.token,
);
const FG = join(WORK, "field-guide");
git(WORK, "init", "-q", "-b", "main", FG);
commit(
  FG,
  human,
  "Write the field guide",
  {
    "README.md":
      "# field-guide\n\nHow the fleet's agents work: who does what, where the record lives, and how to ask them for something.\n",
  },
  ago(40),
);
git(FG, "push", "-q", url("rhea/field-guide", human), "main");
await api(
  "POST",
  "/api/v3/user/agents",
  { login: "rhea-nightly" },
  human.token,
);
await api("DELETE", "/api/v3/user/agents/rhea-nightly", undefined, human.token);
// An org Rhea owns, with agents of its own for /orgs/routing/agents: one live, one revoked.
await api("POST", "/api/orgs", { login: "routing", owners: [human.name] });
await api(
  "PATCH",
  "/api/v3/user/memberships/orgs/routing",
  { state: "active" },
  human.token,
);
await api(
  "POST",
  "/api/v3/orgs/routing/agents",
  { login: "routing-triage", name: "Triage" },
  human.token,
);
await api(
  "POST",
  "/api/v3/orgs/routing/agents",
  { login: "routing-deploy", name: "Deploys" },
  human.token,
);
await api(
  "DELETE",
  "/api/v3/orgs/routing/agents/routing-deploy",
  undefined,
  human.token,
);
// Compute mergeability for every open review so lists show it.
for (const p of await api<Resp[]>(
  "GET",
  "/api/repos/atlas/pulls?state=open&per_page=100",
))
  await api("GET", `/api/repos/atlas/pulls/${p.number}`);
const byTopic = Object.fromEntries(
  (
    await api<Resp[]>("GET", "/api/repos/atlas/pulls?state=all&per_page=100")
  ).map((p) => [p.topic, p.number]),
);
await clock(null);
// A pull request that waits on a reviewer's view (the Overview's "Open questions"): docs-writer's
// note on folded lookups, an hour ago. The relay's queue follows, its pull requests 20, 14 and 2
// minutes ago, so the Overview's agents read as a real morning, not all at once.
await clock(60);
git(A, "remote", "set-url", "origin", url("atlas", docs));
git(A, "fetch", "-q", "origin", "main");
git(A, "checkout", "-q", "-B", "docs/folding", "FETCH_HEAD");
commit(
  A,
  docs,
  "Say that lookups ignore diacritics\n\nAgent-Session: https://claude.ai/code/session_01Dw2Fk8Qa",
  {
    "docs/api.md":
      "# Query API\n\n`GET /?q=<place>` returns `{name, lat, lon}` or 404. Queries match without diacritics: `Zurich` finds Zürich.\n" +
      API_TAIL,
  },
  ago(8),
);
git(A, "push", "-q", "origin", "HEAD:refs/heads/docs/folding");
await api(
  "POST",
  "/api/repos/atlas/pulls",
  {
    title: "Say in the API doc that lookups ignore diacritics",
    head: "docs/folding",
    base: "main",
    body: "One sentence in docs/api.md, for #6.",
  },
  docs.token,
);
// A merge queue on relay's main (docs/api/pulls.md "Merge queue"): three of builder-7's and planner's
// pull requests in line, the first's merge group built and its check running, for the queue page
// and a queued pull request's merge box. Nobody posts the groups' checks, so they stay in line.
{
  await api("POST", "/api/repos", {
    name: "relay",
    writers: ["planner", "builder-7", "ines"],
    readers: ["auditor"],
  });
  const Q = join(WORK, "relay");
  git(WORK, "clone", "-q", url("relay", planner), Q);
  git(Q, "checkout", "-q", "-b", "main");
  commit(
    Q,
    planner,
    "Start the relay",
    { "README.md": "# relay\n\nForwards routing requests between regions.\n" },
    ago(60),
  );
  git(Q, "push", "-q", "origin", "main");
  await api("PUT", "/api/v3/repos/acceptance/relay/branches/main/protection", {
    required_status_checks: { strict: true, contexts: ["ci"] },
    required_pull_request_reviews: null,
    enforce_admins: true,
    restrictions: null,
    merge_queue: {
      check_response_timeout_minutes: 60,
      grouping_strategy: "ALLGREEN",
      max_entries_to_build: 5,
      max_entries_to_merge: 5,
      min_entries_to_merge: 1,
      min_entries_to_merge_wait_minutes: 0,
      merge_method: "MERGE",
    },
  });
  const qs: [Who, string, string, Record<string, string>, number][] = [
    [
      builder,
      "retry-backoff",
      "Back off between relay retries",
      { "src/retry.ts": "export const BACKOFF_MS = [100, 400, 1600];\n" },
      20,
    ],
    [
      planner,
      "region-map",
      "Map eu-west to the Dublin relay",
      { "src/regions.ts": 'export const REGIONS = { "eu-west": "dub" };\n' },
      14,
    ],
    [
      builder,
      "health-route",
      "Answer /healthz from the relay",
      { "src/health.ts": 'export const health = () => new Response("ok");\n' },
      2,
    ],
  ];
  for (const [who, branch, title, files, minutes] of qs) {
    await clock(minutes);
    git(Q, "remote", "set-url", "origin", url("relay", who));
    git(Q, "checkout", "-q", "-B", branch, "main");
    commit(Q, who, title, files, ago(minutes + 5));
    git(Q, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    const p = await api(
      "POST",
      "/api/repos/relay/pulls",
      { title, head: branch, base: "main" },
      who.token,
    );
    await api(
      "POST",
      `/api/v3/repos/acceptance/relay/statuses/${p.head.sha}`,
      { state: "success", context: "ci" },
      who.token,
    );
    await api("GET", `/api/repos/relay/pulls/${p.number}`); // mergeability computed, as atlas's are
    await api(
      "PUT",
      `/api/v3/repos/acceptance/relay/pulls/${p.number}/queue`,
      {},
      who.token,
    );
  }
  // Until the first group is built (the collab queue builds it), so the shots show it.
  for (let i = 0; i < 40; i++) {
    const q = await api(
      "GET",
      "/api/v3/repos/acceptance/relay/merge-queue?branch=main",
    );
    if (q.entries.length > 0 && q.entries.every((e) => e.merge_group !== null))
      break;
    await new Promise((ok) => setTimeout(ok, 250));
  }
}
// The Overview checks a few unindexed reviews per view (a fixed number, for its budget), so the first
// views after seeding say "unchecked" for the rest. Look at it as the viewer until it has them all
// (bounded), so every shot shows the settled page, not whichever view came first.
{
  const { session } = await fetch(`${BASE}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: human.name, token: human.token }),
  }).then((r) => r.json() as Promise<{ session: string }>);
  for (let i = 0; i < 8; i++) {
    const html = await fetch(`${BASE}/`, {
      headers: { cookie: `githost_session=${session}` },
    }).then((r) => r.text());
    if (!html.includes("unchecked")) break;
    await new Promise((ok) => setTimeout(ok, 250));
  }
}
writeFileSync(
  join(WORK, "seed.json"),
  JSON.stringify(
    {
      human: human.name,
      token: human.token,
      reviews: byTopic,
      issues: {
        diacritics: i1.number,
        ttl: i2.number,
        docs: i3.number,
        health: i4.number,
        w3w: i5.number,
        fixed: i6.number,
      },
      pulls: {
        diacritics: pr.number,
        gated: gated.number,
        reported: reported.number,
        satisfied: satisfied.number,
      },
      merged: { oid: merged.sha, method: merged.merge_method },
    },
    null,
    2,
  ),
);
console.log("SEEDED", human.name, human.token);
