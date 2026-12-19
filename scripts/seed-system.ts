// `pnpm demo:seed:system <workdir>`: scripts/seed-demo.ts's story, on the split system (pnpm serve:system) and
// its REST v3 alone (GitHub's paths and bodies; program repo projects/platform/notebooks/design/api.md "demo:seed
// onto REST v3"). It replaces seed-demo.ts at the switch; until then seed-demo.ts seeds the gateway, whose v3
// differs (its accounts routes, and the legacy /api/* this one doesn't use).
//
// Its center is a program's repository, orbit: a small team launching reverse geocoding with its agents, over a week
// (program repo projects/product/notebooks/demo-seed-2026-12-13.md). Code lives in atlas, where the agents' pull requests
// go; it also carries the breadth UI review needs (reviews in every state, a merge queue, long names, a busy
// agent, a revoked one, an empty repository), earlier in the week, so the last days read as the program's work.
// Writes <workdir>/seed.json.
//
// Who acts: ines, the instance's first site administrator (claimed, firstAdmin below), makes the other
// people and acts as them with GitHub Enterprise's impersonation tokens, and makes the team's org, geo,
// whose repositories she creates and opens to collaborators; each person makes their own agents. An
// agent's login is `owner/name`. Nothing goes through the acceptance interface.
//
// Times: the story runs over the past week or so, in order, to a few minutes ago. Commit dates say so; what the
// host records (events, reviews, comments) reads its own clock, and there is no dev clock (decided: test
// switches don't ship). So the seed notes its story's clock (`clock` in seed.json, from ago() below), and
// scripts/demo-system.ts moves those times onto the story afterwards with scripts/seed-team-clock.ts.
//
// Not seeded yet, until the system has them: provenance sessions, check-run annotations,
// and waiting on orbit's record summary.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { claimFirstAdminSession, signInByLink } from "../tests/signin/claim.ts";
import { seedRunners } from "./seed-runners.ts";
const BASE = process.env.BASE!,
  // Absolute: git runs with it as its working directory, and clones into paths under it.
  WORK = resolve(process.argv[2]!);
/** The team's org, where atlas and orbit live, and their REST paths. */
const ORG = "geo";
const AT = `/api/v3/repos/${ORG}/atlas`,
  OT = `/api/v3/repos/${ORG}/orbit`;
/** A principal as the seed holds it: its name and its token. */
interface Who {
  name: string;
  token: string;
}
/** The first administrator, and the session they signed in to (SEED_ADMIN_SESSION's, with SEED_ADMIN_TOKEN). */
interface FirstAdmin extends Who {
  session: string | null;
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
  state: string;
  clone_url: string;
  head: { sha: string; ref: string };
  /** A queue entry's group: null until it is built. */
  entries: { merge_group: object | null }[];
  pull_request_review_id: number;
  /** An administrator's one-time sign-in link (POST /api/admin/signin/links). */
  url: string;
}
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
/** The story's people by login, to answer for their agents (an agent's invitation is its owner's). */
const people = new Map<string, Who>();
/** The seed's site administrator, set once firstAdmin answers: api's caller unless one is named. */
let admin: Who = { name: "", token: "" };
/** Their signed-in session, which a sign-in link takes (never a token); set with `admin`. */
let adminSession = "";
async function api<T = Resp>(
  method: string,
  path: string,
  body?: unknown,
  token: string = admin.token,
): Promise<T> {
  const send = () =>
    fetch(BASE + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : null,
    });
  // One person's writes in a burst meet the secondary rate limit, as anyone's would: wait as told, and go on.
  let r = await send();
  for (let tries = 0; r.status === 429 && tries < 3; tries++) {
    await r.body?.cancel();
    const wait = Math.min(Number(r.headers.get("retry-after") ?? "5"), 60);
    await new Promise((done) => setTimeout(done, wait * 1000));
    r = await send();
  }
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
/** Each repository's git URL, as the host answered it when the seed made it. */
const gitUrls = new Map<string, string>();
/** `repo`'s git URL with `who`'s credential in it (git reads the password: the token). */
const url = (repo: string, who: Who) =>
  must(gitUrls.get(repo), `${repo}'s git URL`).replace(
    "://",
    `://${encodeURIComponent(who.name)}:${who.token}@`,
  );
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
  // An identity the host reads back as its account (apps/repo record-people.ts): a person's noreply
  // address by login, an agent's `owner/name@agents.invalid`. ("owner+name@noreply" reads as no one.)
  const email = who.name.includes("/")
    ? `${who.name}@agents.invalid`
    : `${who.name}@noreply.${new URL(BASE).hostname}`;
  execFileSync(GIT, ["commit", "-qm", msg], {
    cwd: dir,
    env: {
      ...env,
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: email,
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
// atlas's breadth happens before orbit's week: everything before orbit is SHIFT minutes earlier still, so
// the newest days (the Overview, the feeds) read as the program's work. orbit's week sets it to 0.
let SHIFT = 3 * D;
// The story's clock: what the host records reads its own clock, so scripts/demo-system.ts moves it afterwards
// (scripts/seed-team-clock.ts) from these notes of when each dated act really ran and how many minutes before
// the story's end it happened. Where the story steps back (an act the code reaches after a later one), the
// time holds until the step, so nothing recorded in between is spread across the gap. Not with SEED_NOW,
// whose runs compare times run to run.
const seedStarted = Date.now();
const clock: [number, number][] = [];
function note(m: number): void {
  const now = Date.now();
  const last = clock.at(-1);
  if (last !== undefined && m > last[1])
    clock.push([Math.max(last[0], now - 1), last[1]]);
  clock.push([now, m]);
}
/** `m` minutes (plus SHIFT) before the seed started, as ISO; the act after it happens then. */
const ago = (m: number) => {
  note(m + SHIFT);
  return new Date(T0 - (m + SHIFT) * 60_000).toISOString();
};
/**
 * The instance's first site administrator, ines, who leads the story: claimed as an operator claims
 * a fresh instance (tests/signin/claim.ts), with the OIDC provider scripts/demo-system.ts serves and
 * the setup's ADMIN_CLAIM code. Or, given SEED_ADMIN_TOKEN and SEED_ADMIN_SESSION (the value of their
 * githost_session cookie), an administrator already claimed (login SEED_ADMIN, "ines" by default).
 */
async function firstAdmin(): Promise<FirstAdmin> {
  const name = process.env.SEED_ADMIN ?? "ines";
  const given = process.env.SEED_ADMIN_TOKEN ?? "";
  if (given !== "") {
    adminSession = must(
      process.env.SEED_ADMIN_SESSION,
      "SEED_ADMIN_SESSION (with SEED_ADMIN_TOKEN)",
    );
    return { name, token: given, session: adminSession };
  }
  const code = must(
    process.env.ADMIN_CLAIM,
    "ADMIN_CLAIM (or SEED_ADMIN_TOKEN)",
  );
  const claimed = await claimFirstAdminSession(BASE, code, name);
  adminSession = claimed.session;
  return { name, token: claimed.token, session: claimed.session };
}
/**
 * A person, made by the administrator, and a full token to act as them. Only the account itself
 * makes a full-access token (auth), so they sign in as an operator hands them in: the
 * administrator's one-time link, then the mock IdP as themselves (scripts/demo-system.ts lists
 * them), then a token from their own session (tests/signin/claim.ts signInByLink).
 */
async function person(login: string, name: string): Promise<Who> {
  await api("POST", "/api/v3/admin/users", { login, name });
  const { url } = await api(
    "POST",
    "/api/admin/signin/links",
    { login },
    adminSession,
  );
  const { token } = await signInByLink(BASE, url, login, login);
  const who = { name: login, token };
  people.set(login, who);
  return who;
}
/** `owner`'s agent: its login is `owner/name`. */
async function agent(owner: Who, name: string): Promise<Who> {
  const { token } = await api(
    "POST",
    "/api/v3/user/agents",
    { name },
    owner.token,
  );
  return { name: `${owner.name}/${name}`, token };
}
/**
 * A private repository in the org, made by ines (its owner, so admin there), with its writers
 * and readers as collaborators: an agent granted at once, a person invited and accepting.
 */
async function repo(name: string, writers: Who[], readers: Who[]) {
  const made = await api("POST", `/api/v3/orgs/${ORG}/repos`, {
    name,
    private: true,
  });
  gitUrls.set(name, made.clone_url);
  const grants: [Who, string][] = [
    ...writers.map((w): [Who, string] => [w, "push"]),
    ...readers.map((r): [Who, string] => [r, "pull"]),
  ];
  for (const [who, permission] of grants) {
    if (who.name === admin.name) continue;
    const invitation = await api<Resp | null>(
      "PUT",
      `/api/v3/repos/${ORG}/${name}/collaborators/${encodeURIComponent(who.name)}`,
      { permission },
    );
    // Another owner's agent is invited, and its owner accepts for it (H6), as a person accepts.
    const answers = who.name.includes("/")
      ? must(people.get(who.name.split("/")[0] ?? ""), `${who.name}'s owner`)
      : who;
    if (invitation !== null)
      await api(
        "PATCH",
        `/api/v3/user/repository_invitations/${String(invitation.id)}`,
        undefined,
        answers.token,
      );
  }
}
// Provenance (docs/api/record.md "Provenance"): ines leads the launch and runs planner, builder-7,
// scout and old-indexer (revoked mid-week), so their pushes read "builder-7 for ines". She's the
// person the shots sign in as, a site administrator, and the one the questions ask. rhea, a
// teammate, approves ines's agents' work (the author rule stops ines approving her own agents) and
// runs docs-writer; pat runs billing, with ledger-bot. So the Overview shows a team's agents.
const human = await firstAdmin();
admin = human;
people.set(human.name, human);
const ines = human;
const rhea = await person("rhea", "Rhea Okafor");
const pat = await person("pat", "Pat Lindqvist");
const planner = await agent(ines, "planner"),
  builder = await agent(ines, "builder-7"),
  scout = await agent(ines, "scout"),
  oldIndexer = await agent(ines, "old-indexer"),
  docs = await agent(rhea, "docs-writer"),
  ledgerBot = await agent(pat, "ledger-bot");
// auditor reads, for ines: an agent of hers with read access only.
const auditor = await agent(ines, "auditor");
// The team's org: ines is its first owner, as its maker.
await api("POST", "/api/v3/admin/organizations", {
  login: ORG,
  profile_name: "Geo team",
});
// ines and rhea write where their agents do: an agent does at most what its person can (V2).
await repo(
  "atlas",
  [planner, builder, docs, oldIndexer, ines, rhea],
  [auditor],
);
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
    [rhea, "Answer 405 for anything but GET", R3, 3 * D + 20 * H],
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
    git(A, "remote", "set-url", "origin", url("atlas", who));
    git(A, "push", "-q", "origin", "main");
  }
  git(A, "remote", "set-url", "origin", url("atlas", planner));
}
// main takes changes by pull request, with an approval (GitHub's classic rule).
await api("PUT", AT + "/branches/main/protection", {
  required_status_checks: null,
  required_pull_request_reviews: { required_approving_review_count: 1 },
  enforce_admins: false,
  restrictions: null,
});
/** `who` pushes a commit on `base` to the branch `head` and opens a pull request from it into main. */
async function review(
  who: Who,
  base: string,
  files: Record<string, string>,
  msg: string,
  title: string,
  description: string,
  head: string,
  m: number,
) {
  git(A, "checkout", "-q", "-B", head, base);
  commit(A, who, msg, files, ago(m + 25));
  git(A, "remote", "set-url", "origin", url("atlas", who));
  git(A, "push", "-q", "origin", `HEAD:refs/heads/${head}`);
  await api(
    "POST",
    AT + "/pulls",
    { title, head, base: "main", body: description },
    who.token,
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
  (await api<Resp[]>("GET", AT + "/pulls?state=open&per_page=100")).map((p) => [
    p.head.ref,
    p,
  ]),
);
await api(
  "POST",
  `${AT}/pulls/${must(t.reverse, "open review reverse").number}/comments`,
  {
    body: "Please add tests for points far from any named place before I approve.",
    path: "src/reverse.ts",
    line: 2,
  },
  human.token,
);
// The human is a site admin, so builder's reply lands in their notifications without a grant.
await api(
  "POST",
  `${AT}/issues/${must(t.reverse, "open review reverse").number}/comments`,
  {
    body: `@${human.name} understood. Adding a fixture with ocean coordinates.`,
  },
  builder.token,
);
await api(
  "POST",
  `${AT}/pulls/${must(t.ttl, "open review ttl").number}/reviews`,
  {
    event: "REQUEST_CHANGES",
    body: "An hour is too long: place data changes during incidents. Keep 10 min.",
  },
  rhea.token,
);
await api(
  "POST",
  `${AT}/pulls/${must(t.readme, "open review readme").number}/reviews`,
  { event: "APPROVE", body: "Clear." },
  human.token,
);
// Rebase: it fast-forwards when it can (the README change is on main's tip), as the old review merge did.
const merged = await api(
  "PUT",
  `${AT}/pulls/${must(t.readme, "open review readme").number}/merge`,
  { merge_method: "rebase" },
  human.token,
);
// builder-7's own branch in atlas, where its busiest day goes (below).
git(A, "checkout", "-q", "-B", "agents/builder-7/currency", "main");
commit(
  A,
  builder,
  "Start the currency rounding work",
  {
    "src/currency/README.md":
      "# Currency rounding\n\nFor invoices that cross regions.\n",
  },
  ago(D + 4 * H),
);
git(A, "remote", "set-url", "origin", url("atlas", builder));
git(A, "push", "-q", "origin", "HEAD");

// ---- Breadth for UI review: volume, long names, an approved review waiting to merge, a
// revoked agent, an empty repository, a binary file and a deep tree. ----
const migrator = await agent(ines, "migration-planner-for-legacy-billing-v2");
// An agent is a collaborator at once; a person is invited, and accepts (threat review H6).
await api("PUT", `${AT}/collaborators/${encodeURIComponent(migrator.name)}`, {
  permission: "push",
});
const sam = await person("reviewer-sam", "Sam Reyes");
const samInvitation = await api("PUT", AT + "/collaborators/reviewer-sam", {
  permission: "pull",
});
await api(
  "PATCH",
  `/api/v3/user/repository_invitations/${String(samInvitation.id)}`,
  undefined,
  sam.token,
);
// builder-7 does a lot: 60 commits on its own branch in atlas, pushed in 12 steps.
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
      A,
      builder,
      `${verbs[(n * 7) % verbs.length]} ${area} step ${n + 1}${n % 9 === 0 ? `\n\nWhy: the ${area} path double-counted reversed entries when two imports overlapped.\nResult: totals match the bank statement for the November fixtures.` : ""}`,
      {
        [`src/currency/${area}/step${n}.ts`]: `// ${area} step ${n + 1}\nexport const step${n} = ${n};\n`,
      },
      ago(22 * H - p * 75 - (4 - i) * 12),
    );
  }
  git(A, "push", "-q", "origin", "HEAD");
}
git(
  A,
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
// Approved by ines, not merged: shows in "Ready for you to merge".
const t2 = Object.fromEntries(
  (await api<Resp[]>("GET", AT + "/pulls?state=open&per_page=100")).map((p) => [
    p.head.ref,
    p,
  ]),
);
await api(
  "PATCH",
  `${AT}/pulls/${must(t2["billing-regions"], "open review billing-regions").number}`,
  {
    body: "Why: two gazetteers drifted; invoices for 31 addresses landed in the wrong region last month.\n\nWhat: billing calls atlas; the private copy is deleted in a follow-up.\n\nRisk: atlas latency now sits on the invoice path (p99 12 ms in staging).",
  },
);
await api(
  "POST",
  `${AT}/pulls/${must(t2["billing-regions"], "open review billing-regions").number}/reviews`,
  {
    event: "APPROVE",
    body: "Good: the drift explains the misrouted invoices.",
  },
  human.token,
);
await api(
  "POST",
  `${AT}/issues/${must(t.reverse, "open review reverse").number}/comments`,
  {
    body: "Also: return the distance to the matched place so callers can decide whether to trust it.",
  },
  sam.token,
);
// ---- Issues and a branch pull request (collab): labels, milestones, assignees, reactions, a
// closed issue each way, line threads with a suggestion and a reply. ----
for (const [name, color, description] of [
  ["bug", "d73a4a", "Something isn't working"],
  ["geocoding", "0e8a16", "Forward and reverse lookups"],
  [
    "for-a-person",
    "fbca04",
    "Ready for a person to decide; the agent carries on meanwhile",
  ],
  ["docs", "0075ca", null],
] as [string, string, string | null][])
  await api(
    "POST",
    AT + "/labels",
    { name, color, ...(description !== null ? { description } : {}) },
    human.token,
  );
const m1 = await api(
  "POST",
  AT + "/milestones",
  {
    title: "v0.2 reverse geocoding",
    description: "Reverse lookups behind /reverse.",
  },
  human.token,
);
await api(
  "POST",
  AT + "/milestones",
  { title: "Billing migration" },
  human.token,
);
const i1 = await api(
  "POST",
  AT + "/issues",
  {
    title: "Queries with diacritics return 404",
    body: "`GET /?q=Zürich` returns 404 while `?q=Zurich` finds the place.\n\nSeen by the routing agents 41 times in the last day.",
  },
  builder.token,
);
await api(
  "PATCH",
  `${AT}/issues/${i1.number}`,
  {
    labels: ["bug", "geocoding"],
    assignees: [builder.name],
    milestone: m1.number,
  },
  human.token,
);
await api(
  "POST",
  `${AT}/issues/${i1.number}/comments`,
  {
    body: "Normalizing to NFKD and stripping marks before lookup fixes it locally. @ines is losing the accents in display names acceptable?",
  },
  builder.token,
);
await api(
  "POST",
  `${AT}/issues/${i1.number}/reactions`,
  { content: "+1" },
  planner.token,
);
const c1 = await api(
  "POST",
  `${AT}/issues/${i1.number}/comments`,
  {
    body: "Yes for matching, no for display: keep the original name in the response.",
  },
  human.token,
);
await api(
  "POST",
  `${AT}/issues/comments/${c1.id}/reactions`,
  { content: "rocket" },
  builder.token,
);
await api(
  "POST",
  `${AT}/issues/comments/${c1.id}/reactions`,
  { content: "+1" },
  planner.token,
);
const i2 = await api(
  "POST",
  AT + "/issues",
  {
    title: "Decide the cache TTL for incident periods",
    body: "The TTL review was rejected; we still need a rule. Who decides?",
  },
  planner.token,
);
await api(
  "PATCH",
  `${AT}/issues/${i2.number}`,
  { labels: ["for-a-person"], assignees: ["ines"] },
  human.token,
);
const i3 = await api(
  "POST",
  AT + "/issues",
  { title: "Document the reverse endpoint", body: "" },
  docs.token,
);
await api(
  "PATCH",
  `${AT}/issues/${i3.number}`,
  { labels: ["docs"] },
  human.token,
);
const i4 = await api(
  "POST",
  AT + "/issues",
  {
    title: "Health check returns 500 when the index is cold",
    body: "Fixed by warming the index at start.",
  },
  builder.token,
);
await api(
  "PATCH",
  `${AT}/issues/${i4.number}`,
  { state: "closed", state_reason: "completed" },
  builder.token,
);
const i5 = await api(
  "POST",
  AT + "/issues",
  { title: "Support what3words", body: "Would routing agents use it?" },
  sam.token,
);
await api(
  "PATCH",
  `${AT}/issues/${i5.number}`,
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
git(A, "push", "-q", "origin", "HEAD:refs/heads/fix/diacritics");
const pr = await api(
  "POST",
  AT + "/pulls",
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
  `${AT}/issues/${pr.number}`,
  { labels: ["geocoding"], milestone: m1.number },
  human.token,
);
// (seed-demo.ts attaches the head's session here, POST provenance/sessions: not on the system yet.
// The commit still names it in its trailer.)
const rc = await api(
  "POST",
  `${AT}/pulls/${pr.number}/reviews`,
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
const threadRoot = (
  await api<Resp[]>("GET", `${AT}/pulls/${pr.number}/comments`)
).find((c) => c.pull_request_review_id === rc.id);
if (threadRoot !== undefined)
  await api(
    "POST",
    `${AT}/pulls/${pr.number}/comments/${threadRoot.id}/replies`,
    { body: "Agreed; I'll apply it." },
    builder.token,
  );
await api(
  "POST",
  `${AT}/pulls/${pr.number}/comments`,
  {
    path: "src/geocode.ts",
    line: 6,
    body: "Should the index keys be folded the same way when it loads?",
  },
  planner.token,
);
// An agent's lint check run. (seed-demo.ts gives it an annotation on the diff; the system refuses
// annotations until it stores them.)
await api(
  "POST",
  AT + "/check-runs",
  {
    name: "lint",
    head_sha: pr.head.sha,
    status: "completed",
    conclusion: "neutral",
    output: {
      title: "1 warning",
      summary:
        "1 warning in src/geocode.ts: `forward` is async but awaits nothing; return the value directly.",
    },
  },
  builder.token,
);
// A pull request into a protected release branch whose required check fails: blocked twice over
// (the check and a missing approval), and the author's move.
git(A, "checkout", "-q", "-B", "release", "main");
git(A, "push", "-q", "origin", "release");
await api("PUT", AT + "/branches/release/protection", {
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
  AT + "/pulls",
  {
    title: "Raise the tile cache for the release",
    head: "perf/tile-cache",
    base: "release",
    body: "Cache misses double at zoom 14; 8192 entries covers a city.",
  },
  builder.token,
);
await api(
  "POST",
  AT + "/check-runs",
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
git(A, "checkout", "-q", "-B", "stable", "main");
git(A, "push", "-q", "origin", "stable");
await api("PUT", AT + "/branches/stable/protection", {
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
  AT + "/pulls",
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
  AT + "/check-runs",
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
  AT + "/check-runs",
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
  docs,
  "Draw street labels above the tile layer",
  { "src/labels.ts": "export const LABEL_LAYER = 2;\n" },
  ago(88),
);
git(A, "push", "-q", "origin", "HEAD:refs/heads/perf/labels");
git(A, "checkout", "-q", "fix/diacritics");
const satisfied = await api(
  "POST",
  AT + "/pulls",
  {
    title: "Draw street labels above the tiles",
    head: "perf/labels",
    base: "stable",
    body: "Labels drawn under the tiles vanish at zoom 15; drawing them last keeps them readable.",
  },
  docs.token,
);
await api(
  "POST",
  AT + "/check-runs",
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
  `${AT}/pulls/${satisfied.number}/reviews`,
  { event: "APPROVE", body: "" },
  rhea.token,
);
// old-indexer's work in atlas, which stays attributed after it's revoked in orbit's week.
git(A, "remote", "set-url", "origin", url("atlas", oldIndexer));
commit(
  A,
  oldIndexer,
  "Try a faster tile cache",
  { "src/tiles.ts": "export const TILE_CACHE = 4096;\n" },
  ago(52),
);
git(A, "push", "-q", "origin", "HEAD:refs/heads/agents/old-indexer/tiles");
// An issue fixed by a pull request: mentioned in it ("Fixes #n"), then closed by its merge.
const i6 = await api(
  "POST",
  AT + "/issues",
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
const fixPr = await api(
  "POST",
  AT + "/pulls",
  {
    title: "Floor tile x for negative longitudes",
    head: "fix/negative-lon",
    base: "main",
    body: `Fixes #${i6.number}.`,
  },
  builder.token,
);
await api(
  "POST",
  `${AT}/pulls/${fixPr.number}/reviews`,
  { event: "APPROVE", body: "" },
  rhea.token,
);
await api(
  "PUT",
  `${AT}/pulls/${fixPr.number}/merge`,
  { merge_method: "squash" },
  rhea.token,
);
// The consumer closes the issue about a second later.
for (
  let t = Date.now();
  Date.now() - t < 15_000;
  await new Promise((r) => setTimeout(r, 100))
)
  if ((await api("GET", `${AT}/issues/${i6.number}`)).state === "closed") break;
// Releases on atlas (code-browse): a published release with notes and two assets, a pre-release,
// and a draft (writers only). Each tag is made at main's tip.
{
  const RV = AT + "/releases";
  const r1 = await api(
    "POST",
    RV,
    {
      tag_name: "v1.0.0",
      name: "Atlas 1.0",
      body:
        "## Highlights\n\n- **Forward geocoding** for routing agents (`GET /?q=`).\n- Tile x floors negative longitudes (#" +
        String(fixPr.number) +
        ").\n\n## Upgrading\n\nNo breaking changes. See [docs/api.md](docs/api.md).\n\n| Endpoint | p99 |\n|---|---|\n| `/?q=` | 12 ms |\n",
    },
    builder.token,
  );
  for (const [n, size, type] of [
    ["atlas-linux-x64.tar.gz", 3_481_600, "application/gzip"],
    ["checksums.txt", 164, "text/plain"],
  ] as [string, number, string][]) {
    const up = await fetch(
      `${BASE}${RV}/${String(r1.id)}/assets?name=${encodeURIComponent(n)}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${builder.token}`,
          "content-type": type,
        },
        body: Buffer.alloc(size, 120),
      },
    );
    if (!up.ok) throw new Error(`asset ${n}: ${up.status} ${await up.text()}`);
  }
  await api(
    "POST",
    RV,
    {
      tag_name: "v1.1.0-rc.1",
      name: "Atlas 1.1 release candidate",
      body:
        "Reverse geocoding, behind `?reverse=1`. Feedback welcome in #" +
        String(i1.number) +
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
await repo(
  "quarterly-close-reconciliation-and-audit-trail",
  [builder, migrator, ines],
  [auditor],
);
// A profile with a name and bio for /settings/profile.
await api(
  "PATCH",
  "/api/v3/user",
  {
    name: "Ines Duarte",
    bio: "Leads the reverse geocoding launch, with five agents and a small team.",
  },
  human.token,
);
// scout reaches its own notes too: a repository it and ines write, with one push.
// ines writes there too: her agent does at most what she can (V2), and a site administrator's reach doesn't lift it.
await repo("scout-notes", [scout, ines], []);
const S = join(WORK, "scout-notes");
git(WORK, "init", "-q", "-b", "main", S);
commit(
  S,
  scout,
  "Start the notes",
  { "README.md": "# scout-notes\n\nWhat scout found on its rounds.\n" },
  ago(30),
);
git(S, "push", "-q", url("scout-notes", scout), "main");
// A public repository of rhea's, so a signed-out visitor has something to read (and search, scoped).
const fieldGuide = await api(
  "POST",
  "/api/v3/user/repos",
  {
    name: "field-guide",
    private: false,
    description: "How the fleet's agents work, for anyone.",
  },
  rhea.token,
);
const FG = join(WORK, "field-guide");
git(WORK, "init", "-q", "-b", "main", FG);
commit(
  FG,
  rhea,
  "Write the field guide",
  {
    "README.md":
      "# field-guide\n\nHow the fleet's agents work: who does what, where the record lives, and how to ask them for something.\n",
  },
  ago(40),
);
gitUrls.set("rhea/field-guide", fieldGuide.clone_url);
git(FG, "push", "-q", url("rhea/field-guide", rhea), "main");
// An org ines owns, with agents of its own for /orgs/routing/agents: one live, one revoked.
// ines is its first owner, as its maker.
await api(
  "POST",
  "/api/v3/admin/organizations",
  { login: "routing", profile_name: "Routing" },
  human.token,
);
for (const [name, display_name] of [
  ["routing-triage", "Triage"],
  ["routing-deploy", "Deploys"],
])
  await api(
    "POST",
    "/api/v3/orgs/routing/agents",
    { name, display_name },
    human.token,
  );
await api(
  "POST",
  "/api/v3/agents/routing/routing-deploy/revoke",
  undefined,
  human.token,
);
// Its people: ines owns it; rhea, pat and sam were invited and said yes. builder-7 is ines's own agent,
// and routing-triage the organization's.
for (const who of [rhea, pat, sam]) {
  await api("PUT", `/api/v3/orgs/routing/memberships/${who.name}`, {
    role: "member",
  });
  await api(
    "PATCH",
    "/api/v3/user/memberships/orgs/routing",
    { state: "active" },
    who.token,
  );
}
for (const name of [builder.name, "routing/routing-triage"])
  await api(
    "PUT",
    `/api/v3/orgs/routing/memberships/${encodeURIComponent(name)}`,
    { role: "member" },
  );
// A role from each source, for "who can reach this, and why" (/routing/dispatch/people): ines owns the
// organization; every member reads; the backend team, an agent in it, writes; sam is given a role directly.
await api("PATCH", "/api/v3/orgs/routing", {
  description: "Plans the fleet's routes, and sends them out.",
  default_repository_permission: "read",
});
await api("POST", "/api/v3/orgs/routing/repos", {
  name: "dispatch",
  private: true,
  auto_init: true,
  description: "Sends each van its route, and changes it on the way.",
});
await api("POST", "/api/v3/orgs/routing/teams", { name: "backend" });
for (const name of [rhea.name, "routing/routing-triage"])
  await api(
    "PUT",
    `/api/v3/orgs/routing/teams/backend/memberships/${encodeURIComponent(name)}`,
    { role: "member" },
  );
await api("PUT", "/api/v3/orgs/routing/teams/backend/repos/routing/dispatch", {
  permission: "push",
});
await api("PUT", "/api/v3/repos/routing/dispatch/collaborators/reviewer-sam", {
  permission: "maintain",
});
// Compute mergeability for every open review so lists show it.
for (const p of await api<Resp[]>("GET", AT + "/pulls?state=open&per_page=100"))
  await api("GET", `${AT}/pulls/${p.number}`);
const byTopic = Object.fromEntries(
  (await api<Resp[]>("GET", AT + "/pulls?state=all&per_page=100")).map((p) => [
    p.head.ref,
    p.number,
  ]),
);
// A pull request that waits on a reviewer's view (the Overview's "Open questions"): docs-writer's
// note on folded lookups. The merge queue follows, its pull requests 30, 21 and 9 minutes later.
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
const folding = await api(
  "POST",
  AT + "/pulls",
  {
    title: "Say in the API doc that lookups ignore diacritics",
    head: "docs/folding",
    base: "main",
    body: "One sentence in docs/api.md, for #6.",
  },
  docs.token,
);
// A merge queue on atlas's next branch (docs/api/pulls.md "Merge queue"): three of builder-7's and
// planner's pull requests in line, the first's merge group built and its check running, for the
// queue page and a queued pull request's merge box. Nobody posts the groups' checks, so they stay in line.
const queued: number[] = [];
{
  const Q = join(WORK, "atlas-next");
  git(WORK, "clone", "-q", url("atlas", planner), Q);
  git(Q, "checkout", "-q", "-B", "next", "origin/main");
  git(Q, "push", "-q", "origin", "HEAD:refs/heads/next");
  await api("PUT", AT + "/branches/next/protection", {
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
      "Back off between index reload retries",
      { "src/retry.ts": "export const BACKOFF_MS = [100, 400, 1600];\n" },
      30,
    ],
    [
      planner,
      "region-map",
      "Serve eu-west from the Dublin index",
      { "src/regions.ts": 'export const REGIONS = { "eu-west": "dub" };\n' },
      21,
    ],
    [
      builder,
      "health-route",
      "Answer /healthz with the index's age",
      { "src/health.ts": 'export const health = () => new Response("ok");\n' },
      9,
    ],
  ];
  for (const [who, branch, title, files, minutes] of qs) {
    git(Q, "remote", "set-url", "origin", url("atlas", who));
    git(Q, "checkout", "-q", "-B", branch, "next");
    commit(Q, who, title, files, ago(minutes + 5));
    git(Q, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    const p = await api(
      "POST",
      AT + "/pulls",
      { title, head: branch, base: "next" },
      who.token,
    );
    queued.push(p.number);
    await api(
      "POST",
      `${AT}/statuses/${p.head.sha}`,
      { state: "success", context: "ci" },
      who.token,
    );
    await api("GET", `${AT}/pulls/${p.number}`); // mergeability computed, as the others' are
    await api("PUT", `${AT}/pulls/${p.number}/queue`, {}, who.token);
  }
  // Until the first group is built (the collab queue builds it), so the shots show it.
  for (let i = 0; i < 40; i++) {
    const q = await api("GET", AT + "/merge-queue?branch=next");
    if (q.entries.length > 0 && q.entries.every((e) => e.merge_group !== null))
      break;
    await new Promise((ok) => setTimeout(ok, 250));
  }
}
// atlas's older pull requests are someone else's move by the end of its part of the story, so what
// asks ines (the Overview's Open questions) is the program's: rhea answers builder-7's and planner's,
// and ines approves docs-writer's, which is then hers to merge.
for (const [n, body] of [
  [
    reported.number,
    "The gate on stable has to be githost's own run: yours doesn't count. Push again and let it run.",
  ],
  [satisfied.number, "Approved above. Merge it once the release is cut."],
  ...queued.map((q): [number, string] => [
    q,
    "Fine by me. The queue takes it from here.",
  ]),
] as [number, string][])
  await api(
    "POST",
    `${AT}/pulls/${n}/reviews`,
    { event: "COMMENT", body },
    rhea.token,
  );
await api(
  "POST",
  `${AT}/pulls/${folding.number}/reviews`,
  { event: "APPROVE", body: "One sentence, and it's right." },
  ines.token,
);
// docs-writer is rhea's agent, so ines approves the labels too: the release's change waits in her
// Ready to merge, not in her questions.
await api(
  "POST",
  `${AT}/pulls/${satisfied.number}/reviews`,
  { event: "APPROVE", body: "Readable at 15 now. Merge it with the release." },
  ines.token,
);
// ---- orbit, the program's repository, over the week (program repo
// projects/product/notebooks/demo-seed-2026-12-13.md). Its .githost/config names its places, so it has a
// Record home; its projects hold their plans, statuses, issues (files, with a schema in billing;
// a question for a person is one too) and notebooks. The week's events come in their order, so the feeds read as the team's work.
SHIFT = 0;
const ORBIT_WRITERS = [
  planner,
  builder,
  scout,
  oldIndexer,
  ledgerBot,
  docs,
  ines,
  rhea,
  pat,
];
await repo("orbit", ORBIT_WRITERS, [auditor]);
const O = join(WORK, "orbit");
git(WORK, "clone", "-q", url("orbit", planner), O);
git(O, "checkout", "-q", "-b", "main");
/** An issue file: front matter, its title, a body ending in "Done when", and its notes. */
const issue = (
  front: Record<string, string | number | string[]>,
  title: string,
  body: string,
  notes: string[] = [],
) =>
  `---\n${Object.entries(front)
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? `[${v.join(", ")}]` : v}`)
    .join(
      "\n",
    )}\n---\n\n# ${title}\n\n${body}\n${notes.length > 0 ? `\n## Notes\n\n${notes.map((n) => `- ${n}`).join("\n")}\n` : ""}`;
/** Commit as `who` on `branch` (from its tip on the host), dated `m` minutes ago, and push. */
function orbit(
  who: Who,
  branch: string,
  msg: string,
  files: Record<string, string>,
  m: number,
) {
  git(O, "remote", "set-url", "origin", url("orbit", who));
  git(O, "fetch", "-q", "origin");
  const has = (b: string) =>
    git(O, "branch", "-r", "--list", `origin/${b}`) !== "";
  // A branch from its tip, or a new one from main's; the first commit goes on the clone's unborn main.
  if (has(branch)) git(O, "checkout", "-q", "-B", branch, `origin/${branch}`);
  else if (has("main")) git(O, "checkout", "-q", "-B", branch, "origin/main");
  commit(O, who, msg, files, ago(m + 3));
  git(O, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
}
/**
 * An agent says what it's on (docs/api/statuses.md), for orbit's issue file at `path` when there's
 * one: its words, then what it hasn't checked, in the same prose.
 */
async function says(
  who: Who,
  text: string,
  path: string | undefined,
  unchecked: readonly string[] = [],
): Promise<void> {
  await api(
    "POST",
    "/api/v3/user/statuses",
    {
      // A status is just text: the issue file it names is what it's indexed by.
      text: [
        text,
        ...(path === undefined ? [] : [`(${ORG}/orbit:${path})`]),
        ...unchecked,
      ].join(" "),
    },
    who.token,
  );
}
const GA = "/issues/reverse-ga.md";
/** The calendar date `d` days from the seed's now (YYYY-MM-DD, UTC), for `due:`. */
const day = (d: number) =>
  new Date(T0 + d * D * 60_000).toISOString().slice(0, 10);
const geo = "projects/geocoding";
const bill = "projects/billing";
const ISSUES = {
  ga: issue(
    {
      state: "doing",
      rank: 1,
      assignees: ["planner"],
      labels: ["launch"],
      start: day(-21),
      due: day(7),
    },
    "Reverse geocoding GA",
    "Reverse lookups for every customer of the maps product, billed per thousand.\n\nDone when: reverse lookups serve production traffic at p95 < 120 ms and billing invoices them.",
  ),
  note: issue(
    {
      state: "todo",
      rank: 2,
      assignees: ["ines"],
      labels: ["launch"],
      start: day(-6),
      due: day(-1),
    },
    "Write the launch note",
    "What customers can do on the 20th, what it costs, and how to try it.\n\nDone when: the note is approved by ines and scheduled.",
  ),
  measure: issue(
    {
      state: "doing",
      rank: 1,
      assignees: ["scout"],
      labels: ["latency"],
      parent: GA,
      start: day(-9),
      due: day(2),
    },
    "Measure p95 latency against staging",
    "Forward and reverse, from three regions, cold tiles counted apart.\n\nDone when: the numbers are in notebooks/latency.md with how they were taken.",
  ),
  radius: issue(
    {
      state: "doing",
      rank: 2,
      assignees: [builder.name],
      labels: ["api"],
      parent: GA,
      start: day(-12),
      due: day(4),
    },
    "Radius search for reverse lookups",
    "The nearest named place within a radius, with its distance in meters. The code is atlas's pull request *Radius search for reverse lookups*.\n\nDone when: it's merged in atlas and deployed to staging.",
  ),
  antimeridian: issue(
    {
      state: "doing",
      rank: 3,
      assignees: [builder.name],
      labels: ["bug"],
      parent: GA,
      start: day(-3),
    },
    "Handle negative longitudes across the antimeridian",
    "A point at 179.99 west finds nothing, though Levuka is 2 km away across the line.\n\nDone when: the search window wraps, with a test from both sides.",
  ),
  warm: issue(
    {
      state: "todo",
      rank: 4,
      assignees: ["scout"],
      labels: ["latency"],
      parent: GA,
      start: day(3),
      due: day(10),
    },
    "Warm the tile cache before peak",
    "The first lookup in a cold tile is the reverse p99. Warm the busiest 500 tiles at 07:00 in each region.\n\nDone when: the 08:00 p99 is under the budget three days running.",
  ),
  diacritics: issue(
    { state: "todo", rank: 5, labels: ["search"], parent: GA },
    "Diacritics in street labels",
    "Labels drop their accents at zoom 16: Zürichstrasse reads Zurichstrasse.\n\nDone when: labels keep their marks at every zoom.",
  ),
  limit: issue(
    { state: "todo", rank: 6, labels: ["api"], parent: GA, due: day(6) },
    "Rate-limit the reverse endpoint",
    "One routing agent in a retry loop took a third of the capacity on Tuesday.\n\nDone when: each caller is held to 50 lookups a second, with a 429 that says when to retry.",
  ),
  gazetteer: issue(
    {
      state: "doing",
      rank: 7,
      assignees: ["old-indexer"],
      labels: ["cleanup"],
      start: day(-16),
      due: day(12),
    },
    "Delete the old gazetteer import",
    "The 2019 import still runs nightly and nothing reads it.\n\nDone when: the job and its table are gone.",
  ),
  flicker: issue(
    {
      state: "done",
      rank: 8,
      assignees: ["builder-7"],
      labels: ["bug"],
      start: day(-20),
      due: day(-15),
    },
    "Street labels flicker on zoom",
    "Labels redrew twice between zoom levels.\n\nDone when: one draw per level.",
    [
      "Monday, builder-7: fixed in atlas by drawing labels after the tiles settle.",
    ],
  ),
  invoice: issue(
    {
      state: "doing",
      rank: 1,
      assignees: ["ledger-bot"],
      labels: ["billing"],
      parent: GA,
      start: day(-5),
      due: day(6),
    },
    "Invoice reverse lookups per thousand",
    "A line on each invoice: reverse lookups, per thousand, at the launch price.\n\nDone when: November's usage invoices correctly in the dry run.",
  ),
  runbook: issue(
    {
      state: "doing",
      rank: 2,
      assignees: ["ledger-bot"],
      labels: ["migration"],
      start: day(8),
      due: day(20),
    },
    "Cutover runbook",
    "The steps to move billing's regions onto geocoding, the rollback, and who's on call.\n\nDone when: pat has walked through it once on staging.",
  ),
  regions: issue(
    {
      state: "waiting",
      rank: 3,
      assignees: ["ledger-bot"],
      labels: ["migration"],
      start: day(15),
      due: day(29),
    },
    "Region mapping for invoices",
    "Which region each invoice belongs to, from geocoding instead of billing's own table.\n\nDone when: last month's invoices map to the same regions both ways.",
  ),
};
// A project's files are worked on its branch (project/geocoding, once scout starts it), which the
// record reads ahead of main for that project; main gets them by pull request (10).
// 1. planner writes the plan and the status, files the issues and orders the board.
orbit(
  planner,
  "main",
  "Start the orbit program: plan, status, issues",
  {
    ".githost/config":
      "status: STATUS.md\nplan: PLAN.md\nissues: issues/\nbranch: project/{name}\n",
    "AGENTS.md":
      "# Working in orbit\n\nRead the plan, then the status, then your issues. Claim an issue by adding yourself to its assignees, in a commit of your own. Work on your project's branch (project/<name>); main is merged from them by pull request.\n\nAsk a person in an issue assigned to them and labeled question, not in a message.\n",
    "PLAN.md":
      '---\ntitle: Reverse geocoding GA\nowner: ines\n---\n\n# Reverse geocoding, generally available by the 20th\n\nThe maps product answers "what\'s here?" for any point: the nearest named place, its distance, and the street when there is one. Customers have asked for it since the summer, and routing needs it for pickups.\n\n## Order\n\n1. **Geocoding:** radius search, the antimeridian, a warm tile cache.\n2. **Billing:** reverse lookups on the invoice, per thousand.\n3. **Launch:** the note, the price, the date.\n\n## Out of scope\n\nAddresses inside buildings, and anything offline.\n',
    "STATUS.md":
      "# Status\n\nReverse geocoding is on track for the 20th. Forward lookups are live; radius search is in review in atlas.\n\n## Projects\n\n- **geocoding:** radius search in review, the antimeridian next.\n- **billing:** the invoice line is being written; the cutover week isn't chosen.\n\n## Main issues\n\n- [Reverse geocoding GA](issues/reverse-ga.md)\n- [Write the launch note](issues/launch-note.md)\n",
    "issues/reverse-ga.md": ISSUES.ga,
    "issues/launch-note.md": ISSUES.note,
    // The team's saved views: the Projects page's tabs (views-ux DIRECTION, program repository).
    "issues/views.yaml":
      "# The tabs on orbit's Projects page, in order; the first is where it opens.\n# A view's query is the filter box's text.\nviews:\n  - name: Team backlog\n    query: is:open\n    group: assignee\n  - name: My work\n    layout: table\n    query: is:open assignee:@me\n    sort: due\n  # Triage on Mondays: anything labeled bug that nobody has taken.\n  - name: Bug triage\n    layout: table\n    query: is:open label:bug\n  - name: Launch\n    query: label:launch\n  - name: Due this week\n    layout: table\n    query: is:open due:<=@today+7d\n    sort: due\n  - name: Roadmap\n    layout: roadmap\n    query: has:due\n    group: parent\n    zoom: month\n  - name: Latency\n    query: label:latency\n  - name: Done\n    layout: table\n    query: is:closed\n    sort: updated\n",
    [`${geo}/PLAN.md`]:
      "# Geocoding: the plan\n\nReverse lookups under 120 ms at p95, from every region.\n\n## Radius search\n\nThe nearest named place within a radius. In atlas.\n\n## The antimeridian\n\nA search window that wraps at 180°.\n\n## Cold tiles\n\nWarm the busiest tiles before peak, so the first lookup in a tile is rarely cold.\n",
    [`${geo}/STATUS.md`]:
      "# Geocoding\n\nForward lookups are live at 38 ms p95. Radius search is in review; scout is measuring reverse lookups on staging.\n",
    // What the project is: its issues folder's README, which the board shows under the project's name.
    [`${geo}/issues/README.md`]:
      "# Geocoding\n\nFrom a point to the place a person would name: the nearest street, city and region, fast enough to answer on every request.\n",
    [`${geo}/issues/measure-p95.md`]: ISSUES.measure,
    [`${geo}/issues/radius-search.md`]: ISSUES.radius,
    [`${geo}/issues/antimeridian.md`]: ISSUES.antimeridian,
    [`${geo}/issues/warm-tiles.md`]: ISSUES.warm,
    [`${geo}/issues/diacritics.md`]: ISSUES.diacritics,
    [`${geo}/issues/rate-limit.md`]: ISSUES.limit,
    [`${geo}/issues/old-gazetteer.md`]: ISSUES.gazetteer,
    [`${geo}/issues/label-flicker.md`]: ISSUES.flicker,
    [`${bill}/PLAN.md`]:
      "# Billing: the plan\n\nReverse lookups on the invoice from the first day, per thousand.\n\n## The invoice line\n\nledger-bot writes it; pat checks November's dry run.\n\n## The cutover\n\nBilling reads regions from geocoding instead of its own table, in the week pat chooses.\n",
    [`${bill}/STATUS.md`]:
      "# Billing\n\nThe invoice line is in the dry run. Regions still come from billing's own table until the cutover.\n",
    [`${bill}/issues/schema.yaml`]:
      "$schema: https://json-schema.org/draft/2020-12/schema\ntype: object\nproperties:\n  state:\n    enum: [todo, doing, blocked, done]\n  rank:\n    type: number\n",
    [`${bill}/issues/invoice-per-thousand.md`]: ISSUES.invoice,
    [`${bill}/issues/cutover-runbook.md`]: ISSUES.runbook,
    [`${bill}/issues/region-mapping.md`]: ISSUES.regions,
    "scripts/check-links.ts":
      '// Every link in the notes resolves: run by .github/workflows/links.yml.\nimport { readFileSync } from "node:fs";\nimport { globSync } from "node:fs";\n\nlet bad = 0;\nfor (const f of globSync("**/*.md")) {\n  for (const [, href] of readFileSync(f, "utf8").matchAll(/\\]\\(([^)#]+)\\)/g))\n    if (!href.startsWith("http") && !globSync(new URL(href, `file:///${f}`).pathname.slice(1)).length) {\n      console.error(`${f}: ${href} doesn\'t resolve`);\n      bad++;\n    }\n}\nprocess.exit(bad > 0 ? 1 : 0);\n',
    ".github/workflows/links.yml":
      "name: Links\non:\n  push:\n    branches: ['project/**']\njobs:\n  links:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: node scripts/check-links.ts\n",
  },
  2 * D + 20 * H,
);
// The rule that makes the Links run count: every project branch requires "links" from githost's
// runner (app_id 15368), so a status an agent posts for itself shows but isn't counted. No
// pull request is required, so the agents still push to their project's branch.
await api(
  "PUT",
  `${OT}/branches/${encodeURIComponent("project/*")}/protection`,
  {
    required_status_checks: {
      strict: false,
      checks: [{ context: "links", app_id: 15368 }],
    },
    required_pull_request_reviews: null,
    enforce_admins: true,
    restrictions: null,
  },
);
// old-indexer clears the old import before it's revoked: its issue is done, and stays credited to it.
orbit(
  oldIndexer,
  "main",
  "geocoding: the old gazetteer import is gone",
  {
    [`${geo}/issues/old-gazetteer.md`]: ISSUES.gazetteer
      .replace("state: doing", "state: done")
      .concat(
        "\n## Notes\n\n- Monday, old-indexer: the nightly job and its table are deleted.\n",
      ),
  },
  2 * D + 18 * H,
);
// builder-7 asks ines about the cache TTL in an issue (she answers it from her phone, mid-week).
/** The cache TTL question, open, or with `notes` when answered. */
const ttl = (state: string, notes: string[] = []) =>
  issue(
    {
      state,
      rank: 9,
      assignees: ["ines"],
      labels: ["question"],
      parent: GA,
    },
    "Cache TTL: honor the provider's max-age?",
    "The tile provider now sends max-age, from 10 minutes to a day. atlas caps everything at 10 minutes.\n\n- **honor:** keep tiles as long as the provider says. Fewer cold tiles; a corrected tile can take up to a day to show.\n- **cap-10-min:** keep the 10-minute cap. Corrections show fast; the cache stays colder.\n\nbuilder-7 recommends honor.\n\nDone when: ines has chosen.",
    notes,
  );
orbit(
  builder,
  "main",
  "geocoding: ask ines about the cache TTL",
  { [`${geo}/issues/cache-ttl.md`]: ttl("todo") },
  2 * D + 16 * H,
);
// 2. scout measures against staging with its own script, writes the notebook, and closes its issue.
orbit(
  scout,
  "project/geocoding",
  "geocoding: reverse latency on staging",
  {
    "scripts/measure-latency.ts":
      '// scout\'s tool: 2,000 lookups an hour against atlas\'s staging, half forward and half reverse,\n// from three regions; writes the table in projects/geocoding/notebooks/latency.md.\nconst STAGING = "https://atlas.staging.example";\nexport async function measure(kind: "forward" | "reverse", n = 2000): Promise<number[]> {\n  const times: number[] = [];\n  for (let i = 0; i < n; i++) {\n    const t = performance.now();\n    await fetch(`${STAGING}/${kind === "reverse" ? "reverse?lat=51.5&lon=-0.12" : "?q=London"}`);\n    times.push(performance.now() - t);\n  }\n  return times.sort((a, b) => a - b);\n}\n',
    [`${geo}/notebooks/latency.md`]:
      "# Reverse lookup latency on staging\n\n*scout, measured with scripts/measure-latency.ts.*\n\nForward lookups are well under budget. Reverse lookups meet it at p95 and miss it at p99, nearly all of it the first lookup in a cold tile.\n\n## Method\n\n2,000 lookups an hour, half forward and half reverse, from three regions. Times are measured at the caller, so they include the network.\n\n## Results\n\n| Lookup | p50 | p95 | p99 |\n| --- | ---: | ---: | ---: |\n| Forward | 12 ms | 38 ms | 61 ms |\n| Reverse | 21 ms | 74 ms | 140 ms |\n| Reverse, warm tile | 9 ms | 22 ms | 35 ms |\n\n## Next\n\nWarm the busiest tiles before peak ([the issue](../issues/warm-tiles.md)).\n",
    [`${geo}/issues/measure-p95.md`]: ISSUES.measure
      .replace("state: doing", "state: done")
      .concat(
        "\n## Notes\n\n- Tuesday, scout: done; the numbers and the method are in [the latency notebook](../notebooks/latency.md).\n",
      ),
  },
  2 * D + 10 * H,
);
// 3. builder-7 opens atlas's pull request for radius search; ines asks for one change.
git(A, "remote", "set-url", "origin", url("atlas", builder));
git(A, "fetch", "-q", "origin");
git(A, "checkout", "-q", "-B", "feat/radius", "origin/main");
commit(
  A,
  builder,
  "Radius search for reverse lookups\n\nAgent-Session: https://claude.ai/code/session_01Rd8Ws4Lm",
  {
    "src/radius.ts":
      'import type { Place } from "./geocode";\n\nconst R = 6371;\n/** Distance in km between two points, by the haversine formula. */\nexport function km(a: Place, b: Place): number {\n  const rad = (d: number) => (d * Math.PI) / 180;\n  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);\n  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;\n  return 2 * R * Math.asin(Math.sqrt(h));\n}\n\n/** The nearest named place within `radius` km, and its distance in meters. */\nexport function nearest(at: Place, places: Place[], radius = 2): { place: Place; meters: number } | null {\n  let best: { place: Place; meters: number } | null = null;\n  for (const p of places) {\n    const d = km(at, p);\n    if (d <= radius && (best === null || d * 1000 < best.meters)) best = { place: p, meters: Math.round(d * 1000) };\n  }\n  return best;\n}\n',
  },
  ago(2 * D + 7 * H),
);
git(A, "push", "-q", "origin", "HEAD:refs/heads/feat/radius");
// What builder-7 says it's on before it opens the pull request, so the merge box shows what it rests on.
await says(
  builder,
  "Finding the nearest named place within a radius, and its distance in meters.",
  `${geo}/issues/radius-search.md`,
  [
    "2 km is far enough: every city I tried answers within it. I haven't tried anywhere rural.",
    "Nobody calls nearest() without a radius yet, so giving it a default changes nothing for anyone. I searched atlas and orbit for callers and found two, and both pass one. I haven't searched the apps that use atlas from outside, and the access log doesn't record whether a radius was sent.",
  ],
);
const radiusPr = await api(
  "POST",
  AT + "/pulls",
  {
    title: "Radius search for reverse lookups",
    head: "feat/radius",
    base: "main",
    body: "For orbit's [Radius search for reverse lookups](https://githost.example/geo/orbit/blob/main/projects/geocoding/issues/radius-search.md). The nearest named place within a radius, with its distance in meters. 2 km by default, pending ines's decision on the radius.",
  },
  builder.token,
);
await api(
  "POST",
  `${AT}/pulls/${radiusPr.number}/reviews`,
  {
    event: "COMMENT",
    body: "One change: scan only the tiles the radius touches, not every place. Otherwise this reads the whole index per lookup.",
    comments: [
      {
        path: "src/radius.ts",
        line: 15,
        body: "Filter to the tiles within `radius` of `at` first.",
      },
    ],
  },
  ines.token,
);
git(A, "checkout", "-q", "feat/radius");
commit(
  A,
  builder,
  "Scan only the tiles the radius touches",
  {
    "src/radius.ts":
      'import type { Place } from "./geocode";\nimport { tilesWithin } from "./tiles";\n\nconst R = 6371;\n/** Distance in km between two points, by the haversine formula. */\nexport function km(a: Place, b: Place): number {\n  const rad = (d: number) => (d * Math.PI) / 180;\n  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);\n  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;\n  return 2 * R * Math.asin(Math.sqrt(h));\n}\n\n/** The nearest named place within `radius` km, and its distance in meters: only the tiles the radius touches are read. */\nexport function nearest(at: Place, index: Map<string, Place[]>, radius = 2): { place: Place; meters: number } | null {\n  let best: { place: Place; meters: number } | null = null;\n  for (const tile of tilesWithin(at, radius))\n    for (const p of index.get(tile) ?? []) {\n      const d = km(at, p);\n      if (d <= radius && (best === null || d * 1000 < best.meters)) best = { place: p, meters: Math.round(d * 1000) };\n    }\n  return best;\n}\n',
  },
  ago(2 * D + 2 * H),
);
git(A, "push", "-q", "origin", "HEAD:refs/heads/feat/radius");
// 4. builder-7 asks ines how far reverse lookups reach; ines answers the TTL from her phone, and
// builder-7's next push follows the answer.
const RADIUS = issue(
  {
    state: "todo",
    rank: 10,
    assignees: ["ines"],
    labels: ["question"],
    parent: GA,
  },
  "Reverse lookups: answer within 2 km, or 5?",
  "Out at sea and in the desert, nothing is named within 2 km, and callers get a 404. scout's [latency notebook](../notebooks/latency.md) has the numbers.\n\n- **2 km:** a 404 says plainly that nothing is near, and the p95 stays at 74 ms.\n- **5 km:** fewer 404s, but the search reads about six times the index and the p95 nears the budget.\n\nbuilder-7 recommends 2 km.\n\nDone when: ines has chosen.",
);
orbit(
  builder,
  "project/geocoding",
  "geocoding: ask ines how far reverse lookups reach",
  { [`${geo}/issues/reverse-radius.md`]: RADIUS },
  D + 20 * H,
);
orbit(
  ines,
  "project/geocoding",
  "geocoding: ines answers the cache TTL: honor",
  {
    [`${geo}/issues/cache-ttl.md`]: ttl("done", [
      "Wednesday, ines: honor. A corrected tile taking a day is fine for now.",
    ]),
  },
  D + 18 * H,
);
orbit(
  builder,
  "project/geocoding",
  "geocoding: tiles keep the provider's max-age, as ines decided",
  {
    [`${geo}/STATUS.md`]:
      "# Geocoding\n\nForward lookups are live at 38 ms p95. Radius search is in review in atlas. Tiles now keep the provider's max-age (ines's call on the cache TTL), so fewer are cold at peak.\n",
  },
  D + 17 * H,
);
// 5. builder-7's note has a broken link; the links check fails on project/geocoding (scripts/seed-ci.ts
// runs it), then builder-7 fixes the link.
orbit(
  builder,
  "project/geocoding",
  "geocoding: notes on radius search",
  {
    [`${geo}/notebooks/radius.md`]:
      "# Radius search\n\n*builder-7.*\n\nHow far to look, and what it costs: see [last week's numbers](latency-old.md).\n\nA 2 km radius touches at most 4 tiles at zoom 14; 5 km touches 16.\n",
  },
  D + 12 * H,
);
// builder-7 also reports "links" passed on that commit itself: the run githost makes (seed-ci) says otherwise.
git(O, "fetch", "-q", "origin", "project/geocoding");
await api(
  "POST",
  `${OT}/statuses/${git(O, "rev-parse", "FETCH_HEAD")}`,
  {
    state: "success",
    context: "links",
    description: "Checked locally: all links resolve",
  },
  builder.token,
);
orbit(
  builder,
  "project/geocoding",
  "geocoding: link the latency notebook that exists",
  {
    [`${geo}/notebooks/radius.md`]:
      "# Radius search\n\n*builder-7.*\n\nHow far to look, and what it costs: see [scout's numbers](latency.md).\n\nA 2 km radius touches at most 4 tiles at zoom 14; 5 km touches 16.\n",
  },
  D + 10 * H,
);
// The antimeridian issue's conversation: builder-7's question, scout's finding, ines's answer.
const antiNotes = [
  "Wednesday, builder-7: should a point at exactly 180° belong to the east side or the west?",
  "Wednesday, scout: the provider puts 180° on the west side; Levuka's tile is on the east, so we need both.",
  "Thursday, ines: search both sides whenever the window crosses the line; don't pick one.",
];
for (const [i, who] of [builder, scout, ines].entries())
  orbit(
    who,
    "project/geocoding",
    `geocoding: antimeridian, ${i === 2 ? "an answer" : i === 1 ? "what the provider does" : "a question"}`,
    {
      [`${geo}/issues/antimeridian.md`]: issue(
        {
          state: "doing",
          rank: 3,
          assignees: [builder.name],
          labels: ["bug"],
          parent: GA,
        },
        "Handle negative longitudes across the antimeridian",
        "A point at 179.99 west finds nothing, though Levuka is 2 km away across the line.\n\nDone when: the search window wraps, with a test from both sides.",
        antiNotes.slice(0, i + 1),
      ),
    },
    D + 8 * H - i * 60,
  );
// 6. Two agents push the antimeridian notebook on different branches; the second push names the first.
const ANTI =
  "# Reverse lookups across the antimeridian\n\nA point at 179.99 east and one at 179.99 west are 2 km apart. The nearest-place search should find the same town from either side.\n\n| From | Expected | Found |\n| --- | --- | --- |\n| 179.99 E | Levuka | Levuka |\n| 179.99 W | Levuka | none |\n";
orbit(
  scout,
  "project/geocoding",
  "geocoding: antimeridian cases",
  {
    [`${geo}/notebooks/antimeridian.md`]: `${ANTI}\nThe west side misses: the search window doesn't wrap.\n`,
  },
  D + 4 * H,
);
orbit(
  builder,
  "builder-7/antimeridian",
  "geocoding: antimeridian cases, with the fix's plan",
  {
    [`${geo}/notebooks/antimeridian.md`]: `${ANTI}\nThe fix: when the window crosses 180°, search both sides and keep the nearer.\n`,
  },
  D + 3 * H,
);
// 7. planner changes AGENTS.md; every agent with open work hears.
orbit(
  planner,
  "main",
  "AGENTS.md: say what done means",
  {
    "AGENTS.md":
      '# Working in orbit\n\nRead the plan, then the status, then your issues. Claim an issue by adding yourself to its assignees, in a commit of your own. Work on your project\'s branch (project/<name>); main is merged from them by pull request.\n\nAn issue is done when its "Done when" holds. Close it with `state: done` and a last note saying what landed.\n\nAsk a person in an issue assigned to them and labeled question, not in a message.\n',
  },
  D + H,
);
// 8. old-indexer is revoked; its work stays credited to it.
await api(
  "POST",
  "/api/v3/agents/ines/old-indexer/revoke",
  undefined,
  ines.token,
);
// 9. ines reorders the geocoding board: warming the tile cache goes to the top.
orbit(
  ines,
  "project/geocoding",
  "geocoding: warm the tile cache first",
  {
    [`${geo}/issues/warm-tiles.md`]: ISSUES.warm.replace(
      "rank: 4",
      "rank: 0.5",
    ),
  },
  18 * H,
);
// 10. planner opens orbit's pull request, project/geocoding into main; rhea approves, ines merges.
orbit(
  planner,
  "project/geocoding",
  "Plan v2: radius search, then the antimeridian, then warm tiles",
  {
    [`${geo}/PLAN.md`]:
      "# Geocoding: the plan, v2\n\nReverse lookups under 120 ms at p95, from every region.\n\n## Radius search\n\nThe nearest named place within 2 km (ines decides whether 5). In review in atlas.\n\n## The antimeridian\n\nSearch both sides whenever the window crosses 180°, as ines answered.\n\n## Warm tiles\n\nThe busiest 500 tiles at 07:00 in each region, now first on the board.\n",
  },
  9 * H,
);
const plan2 = await api(
  "POST",
  OT + "/pulls",
  {
    title: "Plan v2 and the antimeridian notes",
    head: "project/geocoding",
    base: "main",
    body: "Geocoding's plan after this week's decisions, scout's latency notebook, the radius notes and the antimeridian cases.",
  },
  planner.token,
);
await api(
  "POST",
  `${OT}/pulls/${plan2.number}/reviews`,
  { event: "APPROVE", body: "Reads right." },
  rhea.token,
);
await api(
  "PUT",
  `${OT}/pulls/${plan2.number}/merge`,
  { merge_method: "merge" },
  ines.token,
);
// 11. builder-7 claims the diacritics issue.
orbit(
  builder,
  "project/geocoding",
  "geocoding: builder-7 takes diacritics in street labels",
  {
    [`${geo}/issues/diacritics.md`]: ISSUES.diacritics.replace(
      "rank: 5\n",
      "rank: 5\nassignees: [builder-7]\n",
    ),
  },
  3 * H,
);
// 12. ledger-bot marks the runbook blocked and asks pat which week to cut over.
orbit(
  ledgerBot,
  "main",
  "billing: the runbook waits on the cutover week; ask pat",
  {
    [`${bill}/issues/cutover-runbook.md`]: ISSUES.runbook.replace(
      "state: doing",
      "state: blocked",
    ),
    [`${bill}/issues/cutover-week.md`]: issue(
      {
        state: "todo",
        rank: 4,
        assignees: ["pat"],
        labels: ["question"],
      },
      "Billing cutover: week 49 or week 50?",
      "Billing moves its regions from its own table onto geocoding. The mapping is written and tested; the runbook waits on the week.\n\n- **week 49:** cut over next week. Reverse lookups launch on the 20th, so billing changes before them.\n- **week 50:** wait a week, so reverse lookups land first and the fleet changes once.\n\nledger-bot recommends week 50.\n\nDone when: pat has chosen, and the runbook says the week.",
    ),
  },
  H,
);
// The root status names atlas by commit, as of now.
git(A, "fetch", "-q", "origin", "main");
const atlasAt = git(A, "rev-parse", "--short=7", "FETCH_HEAD");
orbit(
  planner,
  "main",
  "Status: where the launch stands",
  {
    "STATUS.md": `# Status\n\nReverse geocoding is on track for the 20th. atlas at ${atlasAt} has forward lookups live; radius search is in review there.\n\n## Open questions\n\n- How far reverse lookups reach: [2 km or 5](projects/geocoding/issues/reverse-radius.md).\n\n## Projects\n\n- **geocoding:** plan v2 merged; warm tiles first, then the antimeridian.\n- **billing:** the invoice line is in the dry run; the runbook waits on pat's cutover week.\n\n## Main issues\n\n- [Reverse geocoding GA](issues/reverse-ga.md)\n- [Write the launch note](issues/launch-note.md)\n`,
  },
  30,
);
// 13. What each agent is on now. auditor leaves none, planner names no card, and the migration planner's
// issue has been closed.
await api(
  "PUT",
  `${OT}/collaborators/${encodeURIComponent(migrator.name)}`,
  { permission: "pull" },
  human.token,
);
await says(
  migrator,
  "Checking that nothing still reads the old gazetteer's table.",
  `${geo}/issues/old-gazetteer.md`,
);
await says(
  scout,
  "Warming the busiest 500 tiles at 07:00 in each region. The first region is done.",
  `${geo}/issues/warm-tiles.md`,
  [
    "December's busiest tiles are the same as November's. I only had November's logs to look at.",
    "07:00 is before the morning rush everywhere we serve. I took that from the London logs alone.",
  ],
);
// Its next status says nothing of the fonts, as agents often do when a piece is done. Nobody checked them.
await says(
  builder,
  "Finding which fonts drop the accents from street labels at zoom 16.",
  `${geo}/issues/diacritics.md`,
  [
    "The fonts we ship all have the accented letters. I opened two of the five.",
  ],
);
await says(
  builder,
  "Keeping the accents on street labels at zoom 16, while radius search is in review.",
  `${geo}/issues/diacritics.md`,
);
await says(
  planner,
  "Writing down what has to be true before we launch, so the go-ahead is one page.",
  undefined,
  [
    "The 20th doesn't move. It's the date in the plan, and I haven't asked ines again.",
  ],
);
await says(
  ledgerBot,
  "Running November's usage through the new invoice line to see whether it adds up.",
  `${bill}/issues/invoice-per-thousand.md`,
);
// atlas's wiki (program#395), the repository geo/atlas.wiki, as a team keeps one: started by an
// agent through MCP (save_wiki_page makes the wiki on its first page, as GitHub's first page does in
// the browser), then written over the week with git by people and agents, with pages in folders,
// GitHub's _Sidebar and _Footer, links between pages and one not written yet. The pushed history
// replaces the started one, so every edit reads in the story's order; docs-writer's MCP edit is last.
{
  const mcp = async (who: Who, name: string, args: unknown): Promise<void> => {
    const r = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${who.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const t = await r.text();
    if (!r.ok || t.includes('"isError":true'))
      throw new Error(`mcp ${name} -> ${r.status} ${t}`);
  };
  await mcp(docs, "save_wiki_page", {
    repo: `${ORG}/atlas`,
    page: "Home",
    content: "# atlas\n",
    base: null,
    message: "Start the wiki",
  });
  gitUrls.set(
    "atlas.wiki",
    must(gitUrls.get("atlas"), "atlas's git URL").replace(
      /\.git$/,
      ".wiki.git",
    ),
  );
  const W = join(WORK, "atlas.wiki");
  git(WORK, "clone", "-q", url("atlas.wiki", rhea), W);
  // The branch the wiki was started on (its HEAD), begun again from nothing.
  const branch = git(W, "rev-parse", "--abbrev-ref", "HEAD");
  git(W, "checkout", "-q", "--orphan", "story");
  git(W, "rm", "-rfq", ".");
  commit(
    W,
    rhea,
    "Start the wiki",
    {
      "Home.md":
        "Welcome to **atlas**, the geocoding service the routing agents call. It turns a place as people write it into a point on the map, and back.\n\n## Where to start\n\n- [[Getting Started]]: run atlas on your machine and make your first lookup.\n- [[Architecture]]: how a lookup flows, from the query to the gazetteer.\n- [[Data Sources]]: where the place names come from, and how fresh they are.\n- [[Release Process]]: how a change reaches production.\n\n## Who works here\n\nines leads the launch. rhea and docs-writer keep these pages. builder-7 and planner write most of the code, and say so in their pull requests.\n\n## Writing here\n\nA page is rewritten whole when it changes; its history keeps the rest. Link a page by its name, like `[[Architecture]]`. A link to a page nobody has written yet, like [[Glossary]], starts it.\n",
      "Getting-Started.md":
        "# Getting Started\n\natlas needs Node 24 and pnpm.\n\n```sh\npnpm install\npnpm dev\n```\n\n## Your first lookup\n\n```sh\ncurl 'http://localhost:8787/?q=Zürich'\n```\n\nThe answer is the place's name as the gazetteer spells it, and its latitude and longitude.\n\n## Next\n\nRead [[Architecture]] before you change the parser.\n",
      "_Sidebar.md":
        "- [[Home]]\n- [[Getting Started]]\n\n### Design\n\n- [[Architecture]]\n  - [[Data Sources]]\n\n### Operating\n\n- [[Release Process]]\n- [[On Call|On call]]\n",
      "_Footer.md":
        "Kept by the geo team. Something wrong or missing? Edit the page, or open an issue in [geo/atlas](/geo/atlas/issues).\n",
    },
    ago(5 * D),
  );
  commit(
    W,
    builder,
    "Describe how a lookup flows",
    {
      "design/Architecture.md":
        "# Architecture\n\nA lookup is one request, answered from memory when it can be.\n\n## The parser\n\nThe query is read as people write places: a street and a number, a district, a city. The parser is quote-aware, and keeps accents as written.\n\n## The gazetteer\n\nEvery known place, by name and by tile. A lookup asks the tile cache first, then the gazetteer.\n\n## The tile cache\n\nThe busiest tiles are kept warm in each region. See [[Data Sources]] for how often they're rebuilt.\n\n## Radius search\n\nIn review: places within a distance of a point, for the routing agents' nearby stops.\n",
    },
    ago(4 * D),
  );
  commit(
    W,
    rhea,
    "Where the place names come from",
    {
      "design/Data-Sources.md":
        "# Data Sources\n\n| Source | What it gives | Refreshed |\n| --- | --- | --- |\n| OpenStreetMap | Streets, places, addresses | Weekly |\n| GeoNames | Alternate names, populations | Monthly |\n\nThe old gazetteer's table is being retired; nothing should read it after the launch.\n\nBack to [[Architecture]].\n",
    },
    ago(3 * D),
  );
  commit(
    W,
    ines,
    "How a change reaches production",
    {
      "ops/Release-Process.md":
        "# Release Process\n\n1. A pull request passes its checks and one person's review. An agent's pull request needs a person's.\n2. It joins the merge queue, which runs the checks again on main as it will be.\n3. main deploys to staging at once, and to production at 10:00 in each region, after the tiles warm.\n\nIf a release goes wrong, see [[On Call]].\n",
      "ops/On-Call.md":
        "# On Call\n\nOne person is on call each week, and the agents page them, never each other.\n\n## When lookups slow down\n\nCheck the tile cache first: a cold region answers in seconds, not milliseconds.\n\n## When names lose their accents\n\nThat's the fonts at zoom 16, not atlas. See the issue on diacritics.\n",
    },
    ago(2 * D),
  );
  commit(
    W,
    builder,
    "Radius search is in review",
    {
      "design/Architecture.md":
        "# Architecture\n\nA lookup is one request, answered from memory when it can be.\n\n## The parser\n\nThe query is read as people write places: a street and a number, a district, a city. The parser is quote-aware, and keeps accents as written.\n\n## The gazetteer\n\nEvery known place, by name and by tile. A lookup asks the tile cache first, then the gazetteer.\n\n## The tile cache\n\nThe busiest 500 tiles are kept warm in each region, from 07:00. See [[Data Sources]] for how often they're rebuilt.\n\n## Radius search\n\nIn review: places within a distance of a point, for the routing agents' nearby stops. It reads the same tiles, so a warm region answers it from memory too.\n",
    },
    ago(6 * H),
  );
  git(W, "push", "-q", "--force", "origin", `HEAD:${branch}`);
  // docs-writer, through MCP as agents write: the blob it read is its base.
  await mcp(docs, "save_wiki_page", {
    repo: `${ORG}/atlas`,
    page: "Getting-Started",
    content:
      "# Getting Started\n\natlas needs Node 24 and pnpm.\n\n```sh\npnpm install\npnpm dev\n```\n\n## Your first lookup\n\n```sh\ncurl 'http://localhost:8787/?q=Zürich'\n```\n\nThe answer is the place's name as the gazetteer spells it, and its latitude and longitude. A place it can't find answers 404, with the nearest names it knows.\n\n## Next\n\nRead [[Architecture]] before you change the parser, and [[Release Process]] before your first pull request.\n",
    base: git(W, "rev-parse", "HEAD:Getting-Started.md").trim(),
    message: "Say what a miss answers, and where to read next",
  });
}
// (seed-demo.ts waits here for orbit's record summary and warms the Overview as ines, through the
// gateway's /api/repos/orbit/record and /api/session; web's own reads take their place at the switch.)
// Last: ines's runners and her agents' sessions, one of them running with a live transcript
// (scripts/seed-runners.ts), for the agent and session pages and their live views. The story's end is
// here: the runners report and their sessions run on the host's own clock, as live ones do.
const ci = await failedRun();
note(0);
const runners = await seedRunners({
  base: BASE,
  human: { name: human.name, token: human.token },
  org: ORG,
  issue: i1.number,
});
writeFileSync(
  join(WORK, "seed.json"),
  JSON.stringify(
    {
      human: human.name,
      token: human.token,
      session: human.session,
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
        radius: radiusPr.number,
        queued: must(queued[0], "a queued pull request"),
        plan: plan2.number,
      },
      merged: { oid: merged.sha, method: "rebase" },
      runners,
      ...(ci !== undefined ? { ci } : {}),
      ...(seedNow === ""
        ? { clock: { started: seedStarted, points: clock } }
        : {}),
    },
    null,
    2,
  ),
);
console.log("SEEDED", human.name, human.token);

/**
 * A run of CI that fails, run for real by serve's runner (crates/runner): builder-7 pushes a workflow to
 * its branch in atlas, whose test job fails at its Test step and leaves package waiting; it re-runs the
 * failed jobs, and they fail again. For docs/using/ci.md's pictures (`ci` in seed.json, scripts/ui-pages.ts).
 * A step that can't finish warns and leaves `ci` out, and the shots that need it are skipped: the rest of
 * the story stands without it.
 */
async function failedRun(): Promise<
  | {
      main: string;
      runs: { failed: number };
      jobs: { failed: number | undefined };
    }
  | undefined
> {
  type Run = {
    id: number;
    status: string;
    conclusion: string | null;
    run_attempt: number;
  };
  type Job = { id: number; name: string; conclusion: string | null };
  const branch = "agents/builder-7/reverse-tests";
  const until = async (id: number, attempt: number): Promise<Run> => {
    for (let i = 0; i < 120; i++) {
      const r = await api<Run>(
        "GET",
        `${AT}/actions/runs/${String(id)}`,
        undefined,
        builder.token,
      );
      if (r.run_attempt >= attempt && r.status === "completed") return r;
      await new Promise((done) => setTimeout(done, 1500));
    }
    throw new Error(
      `run ${String(id)} didn't finish attempt ${String(attempt)} in 3 minutes`,
    );
  };
  try {
    git(A, "remote", "set-url", "origin", url("atlas", builder));
    git(A, "fetch", "-q", "origin");
    const main = git(A, "rev-parse", "origin/main").trim();
    git(A, "checkout", "-q", "-B", branch, "origin/main");
    commit(
      A,
      builder,
      "Test reverse lookups far from any named place\n\nAgent-Session: https://agents.ines.dev/runs/reverse-tests-0417",
      {
        ".github/workflows/ci.yml":
          "name: CI\non:\n  push:\n    branches: ['agents/**']\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Lint\n        run: echo 'checked 14 files, no problems'\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Build\n        run: echo 'built dist/atlas.js (182 kB)'\n  test:\n    needs: build\n    runs-on: ubuntu-latest\n    steps:\n      - name: Fixtures\n        run: echo 'loaded 2,431 places'\n      - name: Test\n        run: |\n          echo 'forward: 41 passed'\n          echo 'reverse: 11 passed, 1 failed'\n          echo 'FAIL reverse(0, -160): expected the nearest named place within 2 km, got coordinates'\n          exit 1\n  package:\n    needs: [lint, test]\n    runs-on: ubuntu-latest\n    steps:\n      - name: Package\n        run: echo 'atlas-linux-x64.tar.gz'\n",
        "test/reverse.test.ts":
          'import { reverse } from "../src/reverse";\n\n// Out at sea, nothing is named within 2 km: the answer is the coordinates.\nexport const farFromAnyPlace = () => reverse(0, -160);\n',
      },
      ago(50),
    );
    git(A, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    const sha = git(A, "rev-parse", "HEAD").trim();
    let id: number | undefined;
    for (let i = 0; i < 40 && id === undefined; i++) {
      const page = await api<{
        workflow_runs: { id: number; head_sha: string }[];
      }>(
        "GET",
        `${AT}/actions/runs?branch=${encodeURIComponent(branch)}`,
        undefined,
        builder.token,
      );
      id = page.workflow_runs.find((r) => r.head_sha === sha)?.id;
      if (id === undefined) await new Promise((done) => setTimeout(done, 1500));
    }
    if (id === undefined) throw new Error(`no run for ${sha} on ${branch}`);
    const first = await until(id, 1);
    if (first.conclusion !== "failure")
      throw new Error(
        `its first attempt ended ${String(first.conclusion)}, not failure`,
      );
    ago(35);
    await api(
      "POST",
      `${AT}/actions/runs/${String(id)}/rerun-failed-jobs`,
      undefined,
      builder.token,
    );
    await until(id, 2);
    const jobs = await api<{ jobs: Job[] }>(
      "GET",
      `${AT}/actions/runs/${String(id)}/jobs`,
      undefined,
      builder.token,
    );
    return {
      main,
      runs: { failed: id },
      jobs: { failed: jobs.jobs.find((j) => j.conclusion === "failure")?.id },
    };
  } catch (e) {
    console.error(
      `seed-system: warning: the failed CI run skipped: ${(e as Error).message}`,
    );
    return undefined;
  }
}
