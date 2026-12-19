// The backup test's seed (tests/backup/run.ts): write a little of everything githost stores into a
// fresh host, through the API and git only. Returns a JSON-serializable manifest of what it made,
// for snapshot.ts.
//
//   seed({ base, admin, adminSession, acceptance, work }) → manifest
//     base:  "http://127.0.0.1:PORT"; admin: the administrator's token; adminSession: their signed-in
//     session, which a sign-in link takes; acceptance: the ACCEPTANCE_TOKEN; work: a scratch dir for clones.
//
// CLI (debugging): node tests/backup/seed.ts <base> <admin> <admin session> <acceptance> <work>  → the manifest on stdout.
//
// Deterministic where it can be: fixed names, fixed commit/tag dates and authors (so the pushed
// shas repeat run to run). Server-made things (squash commit, ids, times) are whatever the host gives.
// Node built-ins plus the git CLI.
import { signInByLink } from "../signin/claim.ts";
import { fetchSaying } from "../../scripts/backup.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const WORKFLOW =
  "name: CI\non: workflow_dispatch\njobs:\n  hello:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Say ok\n        run: echo ok\n";
// Long enough for a loaded machine: the wait ends as soon as the run completes. A seed whose run
// hasn't completed is marked `incomplete` and never cached (run.ts): its run would still move.
const CI_WAIT_MS = 600_000;

/** A principal the seed made (and, for the revoked and rotated ones, what the snapshot checks they stay refused). */
export interface SeedPrincipal {
  name: string;
  token: string;
  kind: "user" | "agent";
  admin?: boolean;
  owner?: string;
  oldToken?: string;
  revoked?: boolean | undefined;
  fineGrained?: { id: number; token: string; name: string } | undefined;
}

/** A seeded repository: its names in each API's form, and what was pushed to it. */
export interface SeedRepo {
  name: string;
  full: string;
  api: string;
  v3: string;
  git: string;
  commits?: Record<string, string>;
  branches?: string[];
  tags?: { lightweight: string; annotated: string };
  ciSha?: string;
  mergeSha?: string;
}

/** A repository's CI as seeded: its commit's statuses and check runs, and the workflow runs on it. */
export interface SeedCi {
  sha: string;
  statuses: number[];
  checkRuns: number[];
  workflowRuns: number[];
  runSha?: string;
}

/** What seed() made, as snapshot.ts and the other checks read it. */
export interface Manifest {
  base: string;
  principals: Record<string, SeedPrincipal>;
  org: {
    login: string;
    owners: string[];
    members: string[];
    teams: Record<string, string[]>;
  } | null;
  repos: Record<string, SeedRepo>;
  notes: string[];
  issues?: Record<string, Record<string, number>>;
  issueComments?: Record<string, Record<number, number[]>>;
  milestones?: Record<string, number[]>;
  labels?: Record<string, string[]>;
  pulls?: Record<string, Record<string, number>>;
  reviews?: Record<string, Record<string, number>>;
  reviewComments?: Record<string, number[]>;
  protection?: Record<string, string[]>;
  releases?: Record<
    string,
    { published: number; draft: number; asset: number; assetName: string }
  >;
  ci?: Record<string, SeedCi>;
  hooks?: Record<string, number[]>;
  /** Saved keys by name (program#364): one given to an agent and to the repository's workflows. */
  keys?: Record<string, string[]>;
  /** Codespaces secrets by name: one held back. */
  secrets?: Record<string, string[]>;
  incomplete?: string | undefined;
  seedMs?: number;
}

export interface SeedOptions {
  base: string;
  admin: string;
  /** The administrator's signed-in session: sign-in links are made in one, never on a token. */
  adminSession: string;
  /** The instance's ACCEPTANCE_TOKEN, for /acceptance/*. */
  acceptance: string;
  work: string;
  log?: (s: string) => void;
}

interface Token {
  token: string;
}
interface Num {
  number: number;
}
interface Id {
  id: number;
}
interface WorkflowRun {
  id: number;
  event: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
}
interface ReviewComment {
  id: number;
  pull_request_review_id: number;
}

/** The people the seed signs in: the instance's IdP must know each as a login. */
export const PEOPLE: readonly string[] = ["ada", "hal"];

export async function seed({
  base,
  admin,
  adminSession,
  acceptance,
  work,
  log = (s: string) => process.stderr.write(`[seed] ${s}\n`),
}: SeedOptions): Promise<Manifest> {
  const t0 = Date.now();
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });

  async function call(
    method: string,
    path: string,
    body?: unknown,
    token = admin,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: unknown }> {
    const r = await fetchSaying(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined && !(body instanceof Buffer)
          ? { "content-type": "application/json" }
          : {}),
        ...headers,
      },
      body:
        body === undefined
          ? null
          : body instanceof Buffer
            ? body
            : JSON.stringify(body),
    });
    const t = await r.text();
    let json: unknown = null;
    try {
      json = t !== "" ? JSON.parse(t) : null;
    } catch {
      json = t;
    }
    return { status: r.status, json };
  }
  async function api<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    token = admin,
    headers?: Record<string, string>,
  ): Promise<T> {
    const r = await call(method, path, body, token, headers);
    if (r.status >= 300)
      throw new Error(
        `seed: ${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`,
      );
    return r.json as T;
  }
  /**
   * A write nothing later in the seed depends on: where this code serves no such route (api's own
   * 404 or 405), the seed says so in the manifest's notes and goes on, so one run names every miss.
   */
  async function soft<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    token = admin,
    headers?: Record<string, string>,
  ): Promise<T | undefined> {
    const r = await call(method, path, body, token, headers);
    const unrouted =
      r.status === 405 ||
      (r.status === 404 &&
        JSON.stringify(r.json) ===
          '{"type":"not-found","message":"Not Found"}');
    if (unrouted) {
      const note = `unserved: ${method} ${path} -> ${String(r.status)}`;
      m.notes.push(note);
      log(note);
      return undefined;
    }
    if (r.status >= 300)
      throw new Error(
        `seed: ${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`,
      );
    return r.json as T;
  }

  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: work,
  };
  const git = (
    cwd: string,
    args: string[],
    extra: Record<string, string> = {},
  ) =>
    execFileSync("git", args, {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const remote = (path: string, who: { name: string; token: string }) =>
    base.replace(
      "://",
      `://${encodeURIComponent(who.name)}:${encodeURIComponent(who.token)}@`,
    ) + `/${path}.git`;
  let tick = 0;
  /** Commit `files` as `who`, at a fixed date that advances by a minute per commit. */
  function commit(
    dir: string,
    who: { name: string },
    msg: string,
    files: Record<string, string>,
  ) {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(join(dir, p, ".."), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
    git(dir, ["add", "-A"]);
    const date = new Date(Date.UTC(2026, 0, 1, 12, tick++)).toISOString();
    const id = {
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: `${who.name}@githost`,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: `${who.name}@githost`,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    };
    git(dir, ["commit", "-qm", msg], id);
    return git(dir, ["rev-parse", "HEAD"]);
  }
  const lines = (n: number, tag = "") =>
    Array.from({ length: n }, (_, i) => `line ${i + 1}${tag}`).join("\n") +
    "\n";

  const m: Manifest = { base, principals: {}, org: null, repos: {}, notes: [] };

  // ---- Principals ----
  // A person is made without a token (only the account itself makes a full-access one), then
  // signs in as an operator hands them in: the administrator's one-time link, then the instance's
  // IdP as themselves (run.ts serves one that knows PEOPLE), then a token from their own session.
  const human = async (
    name: string,
    isAdmin: boolean,
  ): Promise<SeedPrincipal> => {
    await api("POST", "/api/principals", {
      name,
      kind: "user",
      admin: isAdmin,
      token: false,
    });
    const { url } = await api<{ url: string }>(
      "POST",
      "/api/admin/signin/links",
      { login: name },
      adminSession,
    );
    const { token } = await signInByLink(base, url, name, name);
    return { name, token, kind: "user", admin: isAdmin };
  };
  const ada = await human("ada", true); // a human administrator
  const hal = await human("hal", false); // a plain human
  // An acceptance agent: made by its bare name, its login `acceptance-agents/<name>` everywhere else.
  const accAgent = async (name: string): Promise<SeedPrincipal> => ({
    name: `acceptance-agents/${name}`,
    token: (
      await api<Token>("POST", "/acceptance/agents", { name }, acceptance)
    ).token,
    kind: "agent",
  });
  const botA = await accAgent("bot-a"); // an agent of the built-in acceptance org
  // hal's own agent: its login is `hal/bot-b`, and its first token comes from making it.
  const made = await api<{ login?: string | undefined; token: string }>(
    "POST",
    "/api/v3/user/agents",
    { name: "bot-b" },
    hal.token,
  );
  const botB: SeedPrincipal = {
    name: made.login ?? "hal/bot-b",
    token: made.token,
    kind: "agent",
    owner: "hal",
  };
  const BOTB = botB.name;
  // rot was rotated by an administrator on main; the system has no route for an administrator to
  // rotate an agent's token, so rot keeps its first one.
  const rot = await accAgent("rot");
  const gone = await accAgent("gone");
  await api("DELETE", `/api/principals/${encodeURIComponent(gone.name)}/token`); // revoked
  gone.revoked = true;
  Object.assign(m.principals, {
    ada,
    hal,
    "bot-a": botA,
    [BOTB]: botB,
    rot,
    gone,
  });

  // main's seed gave bot-b a fine-grained token for the snapshot's reads; the system serves no route
  // that makes one (POST /api/v3/users/:agent/tokens), so the snapshot reads with bot-b's own.

  // ---- An organization with a team ----
  await api("POST", "/api/orgs", { login: "uporg" }, hal.token); // hal becomes its owner
  // An administrator adds a member directly (main's hal invited, and ada accepted). On the system
  // org membership is a person's: an agent reaches an org through its person, or is the org's own.
  for (const who of ["ada"])
    await api(
      "PUT",
      `/api/admin/orgs/uporg/members/${encodeURIComponent(who)}`,
      { role: "member" },
    );
  await api("POST", "/api/orgs/uporg/teams", { name: "core" }, hal.token);
  for (const who of ["ada"])
    await api(
      "PUT",
      `/api/orgs/uporg/teams/core/members/${encodeURIComponent(who)}`,
      {},
      hal.token,
    );
  m.org = {
    login: "uporg",
    owners: ["hal"],
    members: ["ada"],
    teams: { core: ["ada"] },
  };

  // ---- Repositories ----
  // hal writes where his agent bot-b does: since V2 an agent does at most what its person can.
  // The acceptance interface grants only its own agents: bot-a (upa's admin too) and rot. hal and his
  // agent join as collaborators, which bot-a invites; hal accepts for both.
  await api(
    "POST",
    "/acceptance/repos",
    { name: "upa", writers: ["bot-a"], readers: ["rot"], admins: ["bot-a"] },
    acceptance,
  );
  // ada triages, protects and merges on upa: a site administrator reads everything on main, but
  // on the system she needs the grant, so she's upa's admin too and accepts for herself.
  for (const [who, permission] of [
    [ada, "admin"],
    [hal, "push"],
    [botB, "push"],
  ] as const) {
    const inv = await call(
      "PUT",
      `/api/v3/repos/acceptance/upa/collaborators/${encodeURIComponent(who.name)}`,
      { permission },
      botA.token,
    );
    if (inv.status >= 300)
      throw new Error(
        `seed: inviting ${who.name} to upa -> ${inv.status} ${JSON.stringify(inv.json)}`,
      );
    const id = (inv.json as { id?: number | undefined } | null)?.id;
    if (id !== undefined)
      await api(
        "PATCH",
        `/api/v3/user/repository_invitations/${String(id)}`,
        {},
        who === ada ? ada.token : hal.token, // hal accepts his own, and for his agent (H6)
      );
  }
  await api("POST", "/api/v3/orgs/uporg/repos", { name: "svc" }, hal.token);
  // GitHub's PUT /orgs/:org/teams/:t/repos/:o/:r 401s on the system today (plat-fetch has it); the
  // team's grant goes through the path a restore uses.
  await api(
    "PUT",
    `/api/repos/${encodeURIComponent("uporg/svc")}/teams/core`,
    { role: "write" },
    hal.token,
  );
  const upa: SeedRepo = {
    name: "upa",
    full: "acceptance/upa",
    api: "upa",
    v3: "/api/v3/repos/acceptance/upa",
    git: "acceptance/upa",
  };
  const svc: SeedRepo = {
    name: "uporg/svc",
    full: "uporg/svc",
    api: encodeURIComponent("uporg/svc"),
    v3: "/api/v3/repos/uporg/svc",
    git: "uporg/svc",
  };
  m.repos.upa = upa;
  m.repos.svc = svc;

  // ---- Git: upa, as bot-a and bot-b ----
  const A = join(work, "upa");
  git(work, ["init", "-q", "-b", "main", A]);
  const c1 = commit(A, botA, "Start upa", {
    "README.md": "# upa\n\nSeeded by the upgrade test.\n",
    ".github/workflows/ci.yml": WORKFLOW,
    "src/app.txt": lines(12),
  });
  const c2 = commit(A, botA, "Add notes", { "docs/notes.md": "Notes.\n" });
  const c3 = commit(A, botA, "Tune line 5", {
    "src/app.txt": lines(12).replace("line 5\n", "line 5 tuned\n"),
  });
  git(A, ["push", "-q", remote(upa.git, botA), "main"]);
  git(A, ["tag", "v0.1", c1]); // lightweight
  git(A, ["tag", "-a", "v0.2", "-m", "Release 0.2", c3], {
    GIT_COMMITTER_NAME: "bot-a",
    GIT_COMMITTER_EMAIL: "bot-a@githost",
    GIT_COMMITTER_DATE: "2026-01-01T13:00:00Z",
  });
  git(A, ["push", "-q", remote(upa.git, botA), "v0.1", "v0.2"]);
  git(A, ["checkout", "-q", "-b", "feature"]);
  const c4 = commit(A, botA, "Feature: extend app", {
    "src/app.txt": lines(12)
      .replace("line 5\n", "line 5 tuned\n")
      .replace("line 9\n", "line 9 feature\n"),
    "src/feature.txt": "feature\n",
  });
  git(A, ["push", "-q", remote(upa.git, botA), "feature"]);
  git(A, ["checkout", "-q", "-b", "wip", "main"]);
  const c5 = commit(A, botB, "WIP: rework notes", {
    "docs/notes.md": "Notes, reworked.\n",
  });
  git(A, ["push", "-q", remote(upa.git, botB), "wip"]);
  upa.commits = { c1, c2, c3, c4, c5 };
  upa.branches = ["main", "feature", "wip"];
  upa.tags = { lightweight: "v0.1", annotated: "v0.2" };
  upa.ciSha = c3;

  // ---- Git: uporg/svc, as hal (owner of the org) ----
  const S = join(work, "svc");
  git(work, ["init", "-q", "-b", "main", S]);
  const s1 = commit(S, hal, "Start svc", { "README.md": "# svc\n" });
  const s2 = commit(S, hal, "Add config", { "config.toml": "port = 8080\n" });
  git(S, ["push", "-q", remote(svc.git, hal), "main"]);
  git(S, ["checkout", "-q", "-b", "dev"]);
  const s3 = commit(S, hal, "Dev tweak", { "config.toml": "port = 8081\n" });
  git(S, ["push", "-q", remote(svc.git, hal), "dev"]);
  svc.commits = { s1, s2, s3 };
  svc.branches = ["main", "dev"];
  log(`principals, org, repos, git: ${Date.now() - t0} ms`);

  // ---- CI: a real workflow run, dispatched now so it runs while the rest is seeded ----
  let dispatched = false;
  {
    const r = await call(
      "POST",
      `${upa.v3}/actions/workflows/ci.yml/dispatches`,
      { ref: "main" },
      ada.token,
    );
    dispatched = r.status === 204;
    if (!dispatched)
      m.notes.push(
        `workflow dispatch refused: ${r.status} ${JSON.stringify(r.json)}`,
      );
  }

  // ---- Issues: labels, a milestone, assignees, comments, reactions, one closed ----
  const R = upa.v3;
  for (const [name, color, description] of [
    ["bug", "d73a4a", "Something isn't working"],
    ["docs", "0075ca", null],
  ])
    await api(
      "POST",
      `${R}/labels`,
      { name, color, ...(description !== null ? { description } : {}) },
      ada.token,
    );
  const ms = await api<Num>(
    "POST",
    `${R}/milestones`,
    {
      title: "v1",
      description: "The first one.",
      due_on: "2027-01-01T00:00:00Z",
    },
    ada.token,
  );
  const i1 = await api<Num>(
    "POST",
    `${R}/issues`,
    { title: "App crashes on line 5", body: `Seen twice. cc @${botA.name}` },
    hal.token,
  );
  await api(
    "PATCH",
    `${R}/issues/${i1.number}`,
    { labels: ["bug"], assignees: [botA.name], milestone: ms.number },
    ada.token,
  );
  const ic1 = await api<Id>(
    "POST",
    `${R}/issues/${i1.number}/comments`,
    { body: "Reproduced; looking." },
    botA.token,
  );
  const ic2 = await api<Id>(
    "POST",
    `${R}/issues/${i1.number}/comments`,
    { body: "Thanks!" },
    hal.token,
  );
  await soft(
    "POST",
    `${R}/issues/${i1.number}/reactions`,
    { content: "+1" },
    botB.token,
  );
  await soft(
    "POST",
    `${R}/issues/comments/${ic1.id}/reactions`,
    { content: "rocket" },
    hal.token,
  );
  const i2 = await api<Num>(
    "POST",
    `${R}/issues`,
    { title: "Document the notes", body: "" },
    botB.token,
  );
  await api(
    "PATCH",
    `${R}/issues/${i2.number}`,
    { labels: ["docs"] },
    ada.token,
  );
  const i3 = await api<Num>(
    "POST",
    `${R}/issues`,
    { title: "Support emoji", body: "Not now." },
    hal.token,
  );
  await api(
    "PATCH",
    `${R}/issues/${i3.number}`,
    { state: "closed", state_reason: "not_planned" },
    ada.token,
  );
  m.issues = { upa: { crash: i1.number, docs: i2.number, closed: i3.number } };
  m.issueComments = { upa: { [i1.number]: [ic1.id, ic2.id] } };
  m.milestones = { upa: [ms.number] };
  m.labels = { upa: ["bug", "docs"] };
  // svc gets one issue too, so a second repository's collab state is covered.
  const si = await api<Num>(
    "POST",
    `${svc.v3}/issues`,
    { title: "Pick a port", body: "8080 or 8081?" },
    hal.token,
  );
  await api(
    "POST",
    `${svc.v3}/issues/${si.number}/comments`,
    { body: "8081." },
    ada.token, // through team core (bot-b, outside the org, can't see svc)
  );
  m.issues.svc = { port: si.number };

  // ---- Pull requests ----
  const pr1 = await api<Num>(
    "POST",
    `${R}/pulls`,
    {
      title: "Extend the app",
      head: "feature",
      base: "main",
      body: `Fixes #${i1.number}.`,
    },
    botA.token,
  );
  const pr2 = await api<Num>(
    "POST",
    `${R}/pulls`,
    {
      title: "Rework notes",
      head: "wip",
      base: "main",
      body: "Work in progress.",
    },
    botB.token,
  );
  await soft(
    "POST",
    `${R}/pulls/${pr2.number}/requested_reviewers`,
    { reviewers: [botA.name] },
    ada.token,
  );
  // Branch protection on main: one approval; set after the pushes to main.
  await soft(
    "PUT",
    `${upa.v3}/branches/main/protection`,
    {
      required_pull_request_reviews: {
        required_approving_review_count: 1,
        dismiss_stale_reviews: true,
      },
      required_status_checks: null,
      enforce_admins: false,
      restrictions: null,
    },
    ada.token,
  );
  const rv1 = await api<Id>(
    "POST",
    `${R}/pulls/${pr1.number}/reviews`,
    {
      event: "APPROVE",
      body: "Looks right.",
      comments: [
        { path: "src/app.txt", line: 9, body: "Is this the right line?" },
      ],
    },
    ada.token,
  );
  const root = (
    await api<ReviewComment[]>(
      "GET",
      `${R}/pulls/${pr1.number}/comments`,
      undefined,
      ada.token,
    )
  ).find((c) => c.pull_request_review_id === rv1.id)!;
  const reply = await soft<Id>(
    "POST",
    `${R}/pulls/${pr1.number}/comments/${root.id}/replies`,
    { body: "Yes, line 9." },
    botA.token,
  );
  const merged = await api<{ sha: string }>(
    "PUT",
    `${R}/pulls/${pr1.number}/merge`,
    { merge_method: "squash" },
    ada.token,
  );
  const rv2 = await api<Id>(
    "POST",
    `${R}/pulls/${pr2.number}/reviews`,
    { event: "REQUEST_CHANGES", body: "Please keep the first sentence." },
    ada.token,
  );
  m.pulls = { upa: { merged: pr1.number, open: pr2.number } };
  m.reviews = { upa: { approve: rv1.id, changes: rv2.id } };
  m.reviewComments = {
    upa: reply === undefined ? [root.id] : [root.id, reply.id],
  };
  upa.mergeSha = merged.sha;
  m.protection = { upa: ["main"] };
  // The fixing issue closes on merge, by collab's queue (about a second): wait so the snapshot is stable.
  for (
    const t = Date.now();
    Date.now() - t < 15_000;
    await new Promise((r) => setTimeout(r, 200))
  )
    if (
      (
        await api<{ state: string }>(
          "GET",
          `${R}/issues/${i1.number}`,
          undefined,
          ada.token,
        )
      ).state === "closed"
    )
      break;

  // ---- Releases: one published with an asset, one draft ----
  const rel = await api<Id>(
    "POST",
    `${upa.v3}/releases`,
    {
      tag_name: "v0.2",
      name: "Upa 0.2",
      body: "First release.\n\n- tuned line 5\n",
    },
    botA.token,
  );
  const assetBytes = Buffer.from("upa 0.2 release notes\n".repeat(20));
  const asset = await api<Id>(
    "POST",
    `${upa.v3}/releases/${rel.id}/assets?name=notes.txt`,
    assetBytes,
    botA.token,
    { "content-type": "text/plain" },
  );
  const draft = await api<Id>(
    "POST",
    `${upa.v3}/releases`,
    { tag_name: "v0.3", name: "Upa 0.3", body: "Draft.", draft: true },
    botA.token,
  );
  m.releases = {
    upa: {
      published: rel.id,
      draft: draft.id,
      asset: asset.id,
      assetName: "notes.txt",
    },
  };

  // ---- CI: statuses and an agent's check run with annotations on main's pre-merge tip ----
  const st1 = await api<Id>(
    "POST",
    `${upa.v3}/statuses/${c3}`,
    {
      state: "success",
      context: "lint",
      description: "Lint passed",
      target_url: "https://ci.example/upa/lint/1",
    },
    botA.token,
  );
  const st2 = await api<Id>(
    "POST",
    `${upa.v3}/statuses/${c3}`,
    { state: "pending", context: "deploy", description: "Deploying" },
    botA.token,
  );
  const cr = await api<Id>(
    "POST",
    `${upa.v3}/check-runs`,
    {
      name: "audit",
      head_sha: c3,
      status: "completed",
      conclusion: "neutral",
      external_id: "audit-1",
      details_url: "https://ci.example/upa/audit/1",
      output: {
        title: "1 warning",
        summary: "One warning in src/app.txt",
        text: "Details.",
        annotations: [
          {
            path: "src/app.txt",
            start_line: 5,
            end_line: 5,
            annotation_level: "warning",
            title: "tuned",
            message: "Line 5 was tuned by hand.",
          },
        ],
      },
    },
    botA.token,
  );
  const upaCi: SeedCi = {
    sha: c3,
    statuses: [st1.id, st2.id],
    checkRuns: [cr.id],
    workflowRuns: [],
  };
  m.ci = { upa: upaCi };

  // ---- A webhook to a dead local URL (deliveries fail quietly and retry; only its config is snapshot) ----
  const hook = await call(
    "POST",
    `${upa.v3}/hooks`,
    {
      name: "web",
      events: ["push", "issues"],
      active: true,
      config: {
        url: "http://127.0.0.1:9/upgrade-hook",
        content_type: "json",
        secret: "upgrade-secret",
      },
    },
    ada.token,
  );
  if (hook.status === 201) m.hooks = { upa: [(hook.json as Id).id] };
  else
    m.notes.push(
      `webhook not created: ${hook.status} ${JSON.stringify(hook.json)}`,
    );
  // ---- A saved key, given to bot-a and to upa's workflows: it travels sealed (program#364) ----
  // A made-up value: nothing it's sent to exists, and only the engine could open its box anyway.
  const keyPath = "/api/repos/acceptance/upa/keys/BACKUP_DRILL_KEY";
  const saved = await call(
    "PUT",
    keyPath,
    {
      value: "made-up-backup-drill-" + "k".repeat(24),
      about: "The backup test's key",
      where: {
        hosts: ["api.example.com"],
        headers: [{ header: "authorization", how: "bearer" }],
        calls: [{ name: "me", method: "GET", path: "/v1/me" }],
      },
    },
    ada.token,
  );
  if (saved.status === 201) {
    await api(
      "PUT",
      `${keyPath}/agents/${encodeURIComponent(botA.name)}`,
      {},
      ada.token,
    );
    await api("PUT", `${keyPath}/workflows`, {}, ada.token);
    m.keys = { upa: ["BACKUP_DRILL_KEY"] };
  } else
    m.notes.push(
      `key not saved: ${saved.status} ${JSON.stringify(saved.json)}`,
    );
  // ---- Two Codespaces secrets, one held back: they travel sealed too ----
  const secrets = ["BACKUP_DRILL_PLAIN", "BACKUP_DRILL_HELD"];
  for (const name of secrets)
    await api(
      "PUT",
      `/api/v3/repos/acceptance/upa/codespaces/secrets/${name}`,
      {
        value: "made-up-backup-drill",
        ...(name === "BACKUP_DRILL_HELD"
          ? { held_back: { hosts: ["api.example.com"] } }
          : {}),
      },
      ada.token,
    );
  m.secrets = { upa: secrets };
  log(`issues, pulls, releases, checks, hook: ${Date.now() - t0} ms`);

  // ---- Wait (bounded) for the real workflow run ----
  if (dispatched) {
    const tw = Date.now();
    let run: WorkflowRun | null = null;
    let unlisted = false;
    for (
      ;
      Date.now() - tw < CI_WAIT_MS;
      await new Promise((r) => setTimeout(r, 1000))
    ) {
      const listed = await call(
        "GET",
        `${upa.v3}/actions/runs`,
        undefined,
        ada.token,
      );
      if (listed.status === 404) {
        // The system doesn't list runs yet (program notebooks/route-audit.md): run.ts waits for CI
        // to settle in storage instead, and the snapshot leaves runs out.
        m.notes.push("GET actions/runs: 404 on this code");
        unlisted = true;
        break;
      }
      const runs = (listed.json as { workflow_runs: WorkflowRun[] })
        .workflow_runs;
      run = runs.find((x) => x.event === "workflow_dispatch") ?? null;
      if (run?.status === "completed") break;
    }
    if (run?.status === "completed") {
      upaCi.workflowRuns.push(run.id);
      upaCi.runSha = run.head_sha;
      if (run.conclusion !== "success")
        m.notes.push(`workflow run ${run.id} concluded ${run.conclusion}`);
      log(
        `workflow run ${run.id} ${run.conclusion} after ${Date.now() - tw} ms`,
      );
    } else if (unlisted) {
      log(
        "workflow runs aren't listed on this code: run.ts waits for CI in storage",
      );
    } else {
      // Recorded anyway if it exists, so the snapshot still covers whatever state it reached... but a
      // run still moving would make two snapshots differ: leave it out and say so.
      const note = `workflow run not completed within ${CI_WAIT_MS / 1000} s (last: ${run !== null ? `${run.id} ${run.status}` : "none"}); check runs and statuses only`;
      m.notes.push(note);
      m.incomplete = note;
      log(note);
    }
  }
  m.seedMs = Date.now() - t0;
  return m;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [base = "", admin = "", adminSession = "", acceptance = "", work = ""] =
    process.argv.slice(2);
  if ([base, admin, adminSession, acceptance, work].includes("")) {
    console.error(
      "usage: node tests/backup/seed.ts <base> <admin token> <admin session> <acceptance token> <work dir>",
    );
    process.exit(2);
  }
  const m = await seed({ base, admin, adminSession, acceptance, work });
  process.stdout.write(JSON.stringify(m, null, 2) + "\n");
}
