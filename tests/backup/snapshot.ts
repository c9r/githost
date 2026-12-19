// The backup test's reader (tests/backup/run.ts): read back everything seed.ts made, as a plain
// object, so the original and each restored copy can be compared.
//
//   snapshot({ base, admin, manifest, work }) → object
//   compare(before, after) → [difference] (human-readable strings; [] when nothing seeded was lost)
//
// CLI (debugging):
//   node tests/backup/snapshot.ts <base> <admin> <manifest.json> <work>   → the snapshot on stdout
//   node tests/backup/snapshot.ts --compare <before.json> <after.json>    → differences, exit 1 if any
//
// What differs legitimately between two serves is normalized here: the origin inside URLs is
// replaced with <BASE> (and host:port with <HOST>), arrays of objects are sorted (and compared) by
// identity (id, number, name, …), and the few volatile fields are listed in RULES below.
// Node built-ins plus the git CLI.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Manifest } from "./seed.ts";
import { fetchSaying } from "../../scripts/backup.ts";

/** A JSON object whose fields aren't named: the snapshot's structure is the API's, read as unknown. */
type Rec = Record<string, unknown>;

/** A snapshot: `repos` keyed by the manifest's repository keys; the rest is whatever the API said. */
export interface Snapshot {
  repos: Record<string, Rec>;
  [k: string]: unknown;
}

/** One difference-rule: see RULES. */
interface Rule {
  re: RegExp;
  kind: "ignore" | "gte" | "becomes" | "graphqlId" | "login" | "filled";
  to?: (v: unknown) => unknown;
  why: string;
}

interface OrgSnap {
  api: unknown;
  members: unknown;
  teams: unknown;
  v3: unknown;
  v3members: unknown;
  v3teams: unknown;
  teamMembers: Rec;
  teamRepos: Rec;
  memberOrgs: Rec;
}

/** The error execFileSync throws: the child's output beside the message. */
interface ExecError extends Error {
  stderr?: string | undefined;
  stdout?: string | undefined;
}
/** What a failed git said: its stderr, or the error's message where it wrote none. */
const said = (e: ExecError): string => {
  const err = e.stderr ?? "";
  return err !== "" ? err : e.message;
};

const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

export async function snapshot({
  base,
  admin,
  manifest: m,
  work,
}: {
  base: string;
  admin: string;
  manifest: Manifest;
  work: string;
}): Promise<Snapshot> {
  const P = m.principals;
  /** The seeded principal `name`: one the manifest must hold. */
  const principal = (name: string) => {
    const p = P[name];
    if (p === undefined) throw new Error(`manifest: no principal ${name}`);
    return p;
  };
  async function get(
    path: string,
    token = admin,
    {
      raw = false,
      accept,
    }: { raw?: boolean | undefined; accept?: string | undefined } = {},
  ): Promise<{
    status: number;
    json?: unknown;
    sha256?: string | null;
    bytes?: number;
  }> {
    const r = await fetchSaying(path.startsWith("http") ? path : base + path, {
      headers: {
        authorization: `Bearer ${token}`,
        ...(accept !== undefined ? { accept } : {}),
      },
    });
    if (raw) {
      const b = Buffer.from(await r.arrayBuffer());
      return {
        status: r.status,
        sha256: r.status === 200 ? sha256(b) : null,
        bytes: b.length,
      };
    }
    const t = await r.text();
    let json: unknown = null;
    try {
      json = t !== "" ? JSON.parse(t) : null;
    } catch {
      json = t;
    }
    return { status: r.status, json };
  }
  /** The body of a GET that must succeed (else the status, recorded so a compare shows it). */
  async function body(path: string, token?: string): Promise<unknown> {
    const r = await get(path, token);
    return r.status === 200 ? r.json : { __status: r.status, __body: r.json };
  }
  const status = async (path: string, token?: string) =>
    (await get(path, token)).status;

  const s: {
    principals: Record<string, Rec>;
    refused: Rec;
    tokens: Rec;
    org: unknown;
    repos: Record<string, Rec>;
    agents?: unknown;
    agent?: Rec;
  } = { principals: {}, refused: {}, tokens: {}, org: {}, repos: {} };

  // ---- Principals: each token-bearing one, as itself; and as everyone sees it ----
  for (const [name, p] of Object.entries(P)) {
    const e: Rec = (s.principals[name] = {});
    if (p.revoked !== true) e.user = await body("/api/v3/user", p.token);
    e.me = p.revoked === true ? undefined : await body("/api/me", p.token);
    e.public = await body(`/api/v3/users/${encodeURIComponent(p.name)}`);
    if (p.fineGrained !== undefined)
      e.fineGrainedUser = await body("/api/v3/user", p.fineGrained.token);
  }
  const agents = await body("/api/agents?limit=500");
  s.agents = Array.isArray(agents)
    ? agents.filter((a: { name: string }) => a.name in P)
    : agents;
  // Each one alone, with the repositories it shares (the list stops carrying them in tenants step 4b).
  const agent: Rec = {};
  s.agent = agent;
  for (const name of Object.keys(P))
    agent[name] = await body(`/api/agents/${encodeURIComponent(name)}`);
  // Refusals: the revoked principal's token, and the rotated one's old token (401 both, and stays so).
  s.refused.revoked = await status("/api/v3/user", principal("gone").token);
  s.refused.rotatedOld = await status(
    "/api/v3/user",
    principal("rot").oldToken,
  );
  s.refused.revokedGit = gitStatus(
    base,
    "acceptance/upa",
    principal("gone"),
    work,
  );
  // Tokens: bot-b's, listed by its owner.
  s.tokens["hal/bot-b"] = await body(
    "/api/v3/users/hal%2Fbot-b/tokens",
    principal("hal").token,
  );
  s.tokens.hal = await body("/api/v3/user/tokens", principal("hal").token);

  // ---- The organization ----
  if (m.org !== null) {
    const o = m.org.login,
      hal = principal("hal").token;
    const org: OrgSnap = {
      api: await body(`/api/orgs/${o}`, hal),
      members: await body(`/api/orgs/${o}/members?limit=500`, hal),
      teams: await body(`/api/orgs/${o}/teams`, hal),
      v3: await body(`/api/v3/orgs/${o}`, hal),
      v3members: await body(`/api/v3/orgs/${o}/members?per_page=100`, hal),
      v3teams: await body(`/api/v3/orgs/${o}/teams`, hal),
      teamMembers: {},
      teamRepos: {},
      memberOrgs: {},
    };
    s.org = org;
    for (const t of Object.keys(m.org.teams)) {
      org.teamMembers[t] = await body(`/api/orgs/${o}/teams/${t}/members`, hal);
      org.teamRepos[t] = await body(`/api/orgs/${o}/teams/${t}/repos`, hal);
    }
    for (const who of m.org.members)
      org.memberOrgs[who] = await body("/api/me/orgs", principal(who).token);
  }

  // ---- Repositories ----
  // git and reads as bot-b: with its stored fine-grained token where the seed could make one, else
  // with its own (the system makes no fine-grained token through its API yet).
  const botb = principal("hal/bot-b");
  const reader = {
    name: "hal/bot-b",
    token: botb.fineGrained?.token ?? botb.token,
  };
  for (const [key, repo] of Object.entries(m.repos)) {
    const R = `/api/repos/${repo.api}`,
      V = repo.v3;
    const r: Rec = (s.repos[key] = {});
    r.git = gitState(base, repo.git, reader, join(work, `snap-${key}`));
    if (repo.full.startsWith("acceptance/"))
      r.acceptanceLog = await body(`/acceptance/repos/${repo.name}/log`);
    r.log = await body(`${R}/log?limit=200`);
    r.repo = await body(R);
    r.v3 = await body(V);
    r.v3AsReader = await body(V, reader.token);
    r.refs = await body(`${R}/refs`);
    r.commits = await body(`${R}/commits?ref=main&limit=100`);
    r.branches = await body(`${R}/branches?per_page=100`);
    r.collaborators = await body(
      `${V}/collaborators?affiliation=direct&per_page=100`,
    ); // direct grants, as v0.1 listed them (4c-people: all adds every source)
    if (!repo.full.startsWith("acceptance/"))
      r.teams = await body(`${V}/teams`); // acceptance repositories have no teams (404)
    r.tags = await body(`${V}/tags?per_page=100`);
    r.tagRefs = await body(`${V}/git/refs/tags`);
    const tagObjects: Rec = {};
    r.tagObjects = tagObjects;
    for (const t of list<{
      ref: string;
      object?: { type: string; sha: string };
    }>(r.tagRefs))
      if (t.object?.type === "tag")
        tagObjects[t.ref] = await body(`${V}/git/tags/${t.object.sha}`);
    const protection: Rec = {};
    r.protection = protection;
    for (const b of m.protection?.[key] ?? []) {
      protection[b] = await body(`${V}/branches/${b}/protection`);
      protection[`${b} rules`] = await body(`${V}/rules/branches/${b}`);
    }
    // Collab: labels, milestones, issues (pulls included), comments, reactions, timelines.
    r.labels = await body(`${R}/labels?per_page=100`);
    r.milestones = await body(`${R}/milestones?state=all&per_page=100`);
    r.issues = await body(`${R}/issues?state=all&per_page=100`);
    const issue: Record<string, Rec> = {};
    r.issue = issue;
    for (const i of list<{ number: number }>(r.issues)) {
      const x: Rec = (issue[i.number] = {});
      x.one = await body(`${R}/issues/${i.number}`);
      x.comments = await body(`${R}/issues/${i.number}/comments?per_page=100`);
      x.reactions = await body(
        `${R}/issues/${i.number}/reactions?per_page=100`,
      );
      x.events = await body(`${R}/issues/${i.number}/events?per_page=100`);
      const commentReactions: Rec = {};
      x.commentReactions = commentReactions;
      for (const c of list<{ id: number }>(x.comments))
        commentReactions[c.id] = await body(
          `${R}/issues/comments/${c.id}/reactions`,
        );
    }
    // A pull's mergeability and size are computed when it is read alone and stored; lists show what was
    // last computed. So read each pull first, then the list, which then shows stored values on any serve.
    const pulls = await body(`${R}/pulls?state=all&per_page=100`);
    const pull: Record<string, Rec> = {};
    r.pull = pull;
    for (const p of list<{ number: number }>(pulls)) {
      const x: Rec = (pull[p.number] = {});
      x.one = await body(`${R}/pulls/${p.number}`);
      x.reviews = await body(`${R}/pulls/${p.number}/reviews?per_page=100`);
      x.comments = await body(`${R}/pulls/${p.number}/comments?per_page=100`);
      x.threads = await body(`${R}/pulls/${p.number}/threads?per_page=100`);
      x.requestedReviewers = await body(
        `${R}/pulls/${p.number}/requested_reviewers`,
      );
      x.merged = await status(`${R}/pulls/${p.number}/merge`); // 204 merged, 404 not
      x.commits = await body(`${R}/pulls/${p.number}/commits?per_page=100`);
      x.files = await body(`${R}/pulls/${p.number}/files?per_page=100`);
      const reviewComments: Rec = {};
      x.reviewComments = reviewComments;
      for (const rv of list<{ id: number }>(x.reviews))
        reviewComments[rv.id] = await body(
          `${R}/pulls/${p.number}/reviews/${rv.id}/comments`,
        );
    }
    r.pulls = await body(`${R}/pulls?state=all&per_page=100`);
    // Releases and their assets' bytes (the published asset through its download URL).
    r.releases = await body(`${V}/releases?per_page=100`);
    const release: Record<
      string,
      { one: unknown; assets: unknown; bytes: Rec }
    > = {};
    r.release = release;
    for (const rel of list<{ id: number }>(r.releases)) {
      const bytes: Rec = {};
      const x = (release[rel.id] = {
        one: await body(`${V}/releases/${rel.id}`),
        assets: await body(`${V}/releases/${rel.id}/assets`),
        bytes,
      });
      for (const a of list<{ name: string; browser_download_url: string }>(
        x.assets,
      ))
        x.bytes[a.name] = await get(a.browser_download_url, admin, {
          raw: true,
        });
    }
    // CI on the seeded sha(s): check runs (and annotations), statuses, suites, workflow runs, jobs, logs.
    const ci = m.ci?.[key];
    if (ci !== undefined) {
      const rci: Rec = {};
      r.ci = rci;
      for (const sha of new Set([ci.sha, ci.runSha].filter(Boolean))) {
        const c: Rec = (rci[sha as string] = {});
        c.checkRuns = await body(
          `${V}/commits/${sha}/check-runs?filter=all&per_page=100`,
        );
        c.statuses = await body(`${V}/commits/${sha}/statuses?per_page=100`);
        c.status = await body(`${V}/commits/${sha}/status`);
        c.suites = await body(`${V}/commits/${sha}/check-suites`);
        const annotations: Rec = {};
        c.annotations = annotations;
        for (const cr of (
          c.checkRuns as { check_runs?: { id: number }[] } | null
        )?.check_runs ?? [])
          annotations[cr.id] = await body(
            `${V}/check-runs/${cr.id}/annotations`,
          );
        c.runs = await body(`${V}/actions/runs?head_sha=${sha}&per_page=100`);
      }
      const run: Rec = {};
      rci.run = run;
      for (const id of ci.workflowRuns) {
        const x = (run[id] = {
          one: await body(`${V}/actions/runs/${id}`),
          jobs: await body(`${V}/actions/runs/${id}/jobs?filter=all`),
          logs: {} as Rec,
        });
        for (const j of (x.jobs as { jobs?: { id: number }[] } | null)?.jobs ??
          [])
          x.logs[j.id] = await get(`${V}/actions/jobs/${j.id}/logs`, admin, {
            raw: true,
          });
      }
      rci.workflows = await body(`${V}/actions/workflows`);
    }
    // Saved keys, as upa's admin ada reads them: never a value or a box. Agents by count, since a
    // view names them by id, which another instance doesn't share.
    const keyNames = m.keys?.[key];
    if (keyNames !== undefined) {
      const keys: Rec = {};
      r.keys = keys;
      for (const name of keyNames) {
        const k = (await body(
          `/api/repos/${repo.full}/keys/${encodeURIComponent(name)}`,
          principal("ada").token,
        )) as {
          name?: unknown;
          about?: unknown;
          where?: unknown;
          users?: unknown[];
          workflows?: unknown;
          restored?: unknown;
        };
        keys[name] = {
          name: k.name,
          about: k.about,
          where: k.where,
          agents: Array.isArray(k.users) ? k.users.length : null,
          workflows: k.workflows !== null && k.workflows !== undefined,
          restored: k.restored,
        };
      }
    }
    // Codespaces secrets, as ada reads them: names, dates and where one may go, never a value.
    const secretNames = m.secrets?.[key];
    if (secretNames !== undefined) {
      const secrets: Rec = {};
      r.secrets = secrets;
      for (const name of secretNames)
        secrets[name] = await body(
          `${V}/codespaces/secrets/${name}`,
          principal("ada").token,
        );
    }
    const hooks = m.hooks?.[key];
    if (hooks !== undefined) {
      r.hooks = await body(`${V}/hooks`);
      const hook: Rec = {};
      r.hook = hook;
      for (const id of hooks)
        hook[id] = {
          one: await body(`${V}/hooks/${id}`),
          config: await body(`${V}/hooks/${id}/config`),
        };
    }
  }
  return canonical(normalize(s, base)) as Snapshot;
}

/** `git ls-remote`, a fresh mirror clone's refs, and `git fsck`, with `who`'s token over HTTP Basic. */
function gitState(
  base: string,
  path: string,
  who: { name: string; token: string },
  dir: string,
): Rec {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const url =
    base.replace(
      "://",
      `://${encodeURIComponent(who.name)}:${encodeURIComponent(who.token)}@`,
    ) + `/${path}.git`;
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: dir,
  };
  const git = (args: string[], cwd = dir) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const out: Rec = {};
  try {
    out.lsRemote = Object.fromEntries(
      git(["ls-remote", url])
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t").reverse()),
    );
  } catch (err) {
    const e = err as ExecError;
    out.lsRemote = {
      __error: String(said(e)).trim().split("\n")[0],
    };
  }
  const M = join(dir, "mirror.git");
  try {
    git(["clone", "-q", "--mirror", url, M]);
    const refs: Record<string, string | { oid: string; peeled: string }> =
      Object.fromEntries(
        git(
          ["for-each-ref", "--format=%(refname) %(objectname) %(*objectname)"],
          M,
        )
          .split("\n")
          .filter(Boolean)
          .map((l): [string, string | { oid: string; peeled: string }] => {
            // %(*objectname) is empty but for an annotated tag.
            const [ref = "", oid = "", peeled = ""] = l.split(" ");
            return [ref, peeled !== "" ? { oid, peeled } : oid];
          }),
      );
    out.refs = refs;
    out.revParse = Object.fromEntries(
      Object.keys(refs).map((ref) => [
        ref,
        git(["rev-parse", `${ref}^{commit}`], M),
      ]),
    );
    try {
      git(["fsck", "--strict", "--no-dangling"], M);
      out.fsck = "ok";
    } catch (err) {
      const e = err as ExecError;
      out.fsck = String(e.stdout ?? "") + String(said(e));
    }
    out.objects = Number(
      git(["rev-list", "--all", "--objects"], M).split("\n").filter(Boolean)
        .length,
    );
  } catch (err) {
    const e = err as ExecError;
    out.clone = {
      __error: String(said(e)).trim().split("\n")[0],
    };
  }
  rmSync(dir, { recursive: true, force: true });
  return out;
}

/** git's answer to `who` (exit status and first line), for a principal whose token must be refused. */
function gitStatus(
  base: string,
  path: string,
  who: { name: string; token: string },
  work: string,
): string {
  const url =
    base.replace(
      "://",
      `://${encodeURIComponent(who.name)}:${encodeURIComponent(who.token)}@`,
    ) + `/${path}.git`;
  try {
    execFileSync("git", ["ls-remote", url], {
      cwd: work,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return "accepted";
  } catch (err) {
    const e = err as ExecError;
    const m = /returned error: (\d+)|(Authentication failed)/.exec(
      String(e.stderr),
    );
    return m !== null ? `refused ${m[1] ?? "auth"}` : "refused";
  }
}

/** Replace this serve's origin (and host:port) in every string, so two serves on different ports compare. */
function normalize(obj: unknown, base: string): unknown {
  const u = new URL(base);
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const reBase = new RegExp(esc(base.replace(/\/$/, "")), "g"),
    reHost = new RegExp(esc(u.host), "g");
  return JSON.parse(JSON.stringify(obj), (_, v: unknown) =>
    typeof v === "string"
      ? v.replace(reBase, "<BASE>").replace(reHost, "<HOST>")
      : v,
  );
}

// Identity keys for arrays of objects, in order of preference: an array whose elements all carry one
// is sorted by it here and matched by it in compare().
const ID_KEYS = [
  "id",
  "number",
  "ref",
  "name",
  "login",
  "slug",
  "tag_name",
  "context",
  "path",
  "seq",
  "oid",
  "sha",
];
// unique within the array, so it is an identity, not a grouping (a ref log's `ref` repeats).
const isRec = (x: unknown): x is Rec =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const idKey = (arr: readonly unknown[]): string | undefined => {
  if (arr.length === 0 || !arr.every(isRec)) return undefined;
  return ID_KEYS.find(
    (k) =>
      arr.every(
        (x) => x[k] !== undefined && x[k] !== null && typeof x[k] !== "object",
      ) && new Set(arr.map((x) => String(x[k]))).size === arr.length,
  );
};
const cmp = (a: unknown, b: unknown): number =>
  typeof a === "number" && typeof b === "number"
    ? a - b
    : String(a) < String(b)
      ? -1
      : String(a) > String(b)
        ? 1
        : 0;
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) {
    const a = v.map(canonical) as Rec[],
      k = idKey(a);
    return k !== undefined ? a.sort((x, y) => cmp(x[k], y[k])) : a;
  }
  if (typeof v === "object" && v !== null)
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .map(([k, x]) => [k, canonical(x)]),
    );
  return v;
}

// The volatile fields: what legitimately differs between two reads of the same stored state. Each is
// matched against the difference's path (`repos.upa.pull.4.one.mergeable_state`); keep this minimal,
// every entry is something an upgrade could lose without the test noticing.
//   ignore: not compared;  gte: `after` may be greater (ISO times and counters only grow);
//   login: a login `before` is an object `after` with that login.
export const RULES: Rule[] = [
  // The snapshot itself downloads each asset once, which counts.
  {
    re: /\.download_count$/,
    kind: "gte",
    why: "the previous snapshot's own download counts",
  },
  // The snapshot authenticates with the stored tokens, which stamps them.
  {
    re: /^tokens\..*\.last_used_at$/,
    kind: "gte",
    why: "the previous snapshot's own use of the token",
  },
  // A webhook to a dead URL keeps retrying on its schedule (1 min, 5 min, …): its last answer moves.
  {
    re: /^repos\.[^.]+\.(hooks\.[^.]+|hook\.[^.]+\.one)\.last_response\./,
    kind: "ignore",
    why: "dead-URL delivery retries move it",
  },
  // 0.1.0 (CHANGELOG, "One name for a proposed change"): refs/reviews/<n> is internal, no longer
  // advertised to git or listed by the refs API (export still carries it); a pull request's head
  // is shown as refs/pull/<n>/head, and the log row's reason as pull_request.
  {
    re: /^repos\.[^.]+\.(git\.(lsRemote|refs|revParse)\.refs\/reviews\/\d+|refs\[name=refs\/reviews\/\d+\])$/,
    kind: "ignore",
    why: "refs/reviews/* is internal since 0.1.0",
  },
  {
    re: /^repos\.[^.]+\.(log\.\d+\.ref|pull\.\d+\.one\.source|pulls\.\d+\.source)$/,
    kind: "becomes",
    to: (v) => String(v).replace(/^refs\/reviews\/(\d+)$/, "refs/pull/$1/head"),
    why: "pull request heads are named refs/pull/<n>/head since 0.1.0",
  },
  // Tenants step 4b: the admin's /api/agents list names principals without their repositories,
  // which agent.<name>.repos (GET /api/agents/:name) still checks one by one.
  {
    re: /^agents\.[^.]+\.repos$/,
    kind: "ignore",
    why: "the agents list carries no repos since tenants 4b; agent.<name> does",
  },
  // collab queue polish (80a42ddb): a merged pull request keeps its commit count in the list,
  // where 0.1.0 answered null once it merged.
  {
    re: /^repos\.[^.]+\.pulls?\.\d+(\.one)?\.commits$/,
    kind: "filled",
    why: "a merged pull request keeps its commit count since queue polish 80a42ddb (was null)",
  },
  // v0.3.1 (agent-owner): `agent_owner` is {login, type} everywhere; v0.3.0 gave most a bare login.
  {
    re: /\.agent_owner$/,
    kind: "login",
    why: "agent_owner is {login, type} since v0.3.1 (was the login)",
  },
  // collab/check-source: githost's runner answers as GitHub Actions' app id, 15368 (it was 0), so a
  // required check's app_id 15368 names the check runs a workflow job made. Reported ones keep 0.
  {
    re: /^repos\.[^.]+\.ci\.[0-9a-f]+\.(checkRuns\.check_runs|suites\.check_suites)\.\d+\.app\.id$/,
    kind: "becomes",
    to: (v) => (v === 0 ? 15368 : v),
    why: "the runner's app id is GitHub Actions' 15368 since collab/check-source (was 0)",
  },
  {
    re: /\.(node_id|check_suite_node_id)$/,
    kind: "graphqlId",
    why: "REST node_id is GraphQL's id (api/graphql/ids.ts: <type>_<base64url of repo id:owner/name:key>) since collab/node-ids (was an opaque base64 GraphQL couldn't resolve)",
  },
  // collab/rulesets: a branch's rule is a ruleset with an id stable for its pattern (a hash of
  // it), which rules/branches names; it answered 0 before rulesets were readable.
  {
    re: /^repos\.[^.]+\.protection\..*\.ruleset_id$/,
    kind: "ignore",
    why: "rules/branches' ruleset_id names the branch's ruleset since collab/rulesets (was 0)",
  },
  // users-and-agents: a person's kind is "user" (it was "human"), stored rows included (each DO's
  // "kinds" migration). A "human" this code still sends matches `before` and passes here: run.ts
  // refuses it with humanKinds(), forward only (the baseline, rolled back to, still says "human").
  {
    re: /kind$/i,
    kind: "becomes",
    to: (v) => (v === "human" ? "user" : v),
    why: 'a person\'s kind is "user" since users-and-agents (was "human")',
  },
  // users-and-agents: a person's page is /<login> (issues' JSON said /agents/<login>, which redirects).
  {
    re: /\.html_url$/,
    kind: "becomes",
    to: (v) => String(v).replace(/\/agents\/([^/?#]+)$/, "/$1"),
    why: "a user's html_url is /<login> since users-and-agents (was /agents/<login>)",
  },
  {
    re: /^repos\.[^.]+\.log\.\d+\.reason$/,
    kind: "becomes",
    to: (v) => (v === "review" ? "pull_request" : v),
    why: "the log's reason review is pull_request since 0.1.0",
  },
];

/** The paths of every kind field (`kind`, `author_kind`, `byKind`, …) that still says "human". */
export function humanKinds(v: unknown, path = ""): string[] {
  if (Array.isArray(v))
    return v.flatMap((x, i) => humanKinds(x, `${path}.${i}`));
  if (typeof v === "object" && v !== null)
    return Object.entries(v).flatMap(([k, x]) =>
      humanKinds(x, path !== "" ? `${path}.${k}` : k),
    );
  return v === "human" && /kind$/i.test(path) ? [path] : [];
}

/** Every leaf of `before` must be in `after` with the same value (after may add keys and elements). */
export function compare(
  before: unknown,
  after: unknown,
  rules: Rule[] = RULES,
): string[] {
  const out: string[] = [];
  const rule = (path: string) => rules.find((r) => r.re.test(path));
  // JSON.stringify answers undefined for undefined (and functions and symbols), though typed string.
  const stringify = (v: unknown): string | undefined => JSON.stringify(v);
  const show = (v: unknown) => {
    const t = stringify(v);
    return t === undefined
      ? "undefined"
      : t.length > 120
        ? t.slice(0, 117) + "..."
        : t;
  };
  function walk(a: unknown, b: unknown, path: string): void {
    const r = rule(path);
    if (r?.kind === "ignore") return;
    if (Array.isArray(a)) {
      if (!Array.isArray(b)) {
        out.push(`${path}: was an array of ${a.length}, now ${show(b)}`);
        return;
      }
      const k = idKey(a);
      if (k !== undefined && (b.length === 0 || idKey(b) === k)) {
        const byId = new Map((b as Rec[]).map((x) => [String(x[k]), x]));
        for (const x of a as Rec[]) {
          const y = byId.get(String(x[k]));
          if (y === undefined) {
            if (rule(`${path}[${k}=${String(x[k])}]`)?.kind !== "ignore")
              out.push(
                `${path}[${k}=${String(x[k])}]: missing (was ${show(x)})`,
              );
          } else walk(x, y, `${path}.${String(x[k])}`);
        }
      } else {
        if (b.length < a.length)
          out.push(`${path}: had ${a.length} elements, now ${b.length}`);
        a.forEach((x, i) => i < b.length && walk(x, b[i], `${path}.${i}`));
      }
      return;
    }
    if (typeof a === "object" && a !== null) {
      if (b === null || typeof b !== "object" || Array.isArray(b)) {
        out.push(`${path}: was an object, now ${show(b)}`);
        return;
      }
      for (const [key, x] of Object.entries(a)) {
        const p = path !== "" ? `${path}.${key}` : key;
        if (!(key in b)) {
          if (rule(p)?.kind !== "ignore")
            out.push(`${p}: missing (was ${show(x)})`);
          continue;
        }
        walk(x, (b as Rec)[key], p);
      }
      return;
    }
    if (a === b) return;
    if (r?.kind === "becomes" && b === r.to!(a)) return;
    if (
      r?.kind === "graphqlId" &&
      typeof a === "string" &&
      !/^[A-Z]+_/.test(a) &&
      typeof b === "string" &&
      /^[A-Z]+_[A-Za-z0-9_-]+$/.test(b)
    )
      return;
    if (
      r?.kind === "login" &&
      typeof a === "string" &&
      typeof b === "object" &&
      b !== null &&
      (b as { login?: unknown }).login === a
    )
      return;
    if (
      r?.kind === "gte" &&
      b !== null &&
      b !== undefined &&
      (a === null || cmp(b, a) >= 0)
    )
      return;
    if (r?.kind === "filled" && a === null && b !== null && b !== undefined)
      return;
    out.push(`${path}: ${show(a)} → ${show(b)}`);
  }
  walk(before, after, "");
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  if (args[0] === "--compare") {
    const [, beforePath = "", afterPath = ""] = args;
    if (beforePath === "" || afterPath === "") {
      console.error(
        "usage: node tests/backup/snapshot.ts --compare <a.json> <b.json>",
      );
      process.exit(2);
    }
    const d = compare(
      JSON.parse(readFileSync(beforePath, "utf8")),
      JSON.parse(readFileSync(afterPath, "utf8")),
    );
    for (const x of d) console.log(x);
    console.error(`${d.length} difference(s)`);
    process.exit(d.length > 0 ? 1 : 0);
  }
  const [base = "", admin = "", manifestPath = "", work = ""] = args;
  if (base === "" || admin === "" || manifestPath === "" || work === "") {
    console.error(
      "usage: node tests/backup/snapshot.ts <base> <admin> <manifest.json> <work> | --compare <a.json> <b.json>",
    );
    process.exit(2);
  }
  mkdirSync(work, { recursive: true });
  const t = Date.now();
  const snap = await snapshot({
    base,
    admin,
    manifest: JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest,
    work,
  });
  console.error(`[snapshot] ${Date.now() - t} ms`);
  process.stdout.write(JSON.stringify(snap, null, 2) + "\n");
}
