#!/usr/bin/env node
// Stand-in for the owner's acceptance battery (program charter, "Acceptance").
// Node built-ins only. Drives the host through its charter interface with the
// real git binary. Knows nothing of the host's internals.
//
//   [PORT=<port>] node tests/battery/run.ts --serve   (a free port unless PORT)
//   PORT=8787 ACCEPTANCE_TOKEN=... node tests/battery/run.ts
//   BATTERY_URL=https://staging.example.com ACCEPTANCE_TOKEN=... BATTERY_STRICT=1 node tests/battery/run.ts
//     (a deployed instance, as docs/selfhost/index.md's staging check runs it)
//
// --serve starts `pnpm serve:system` (BATTERY_SERVE_SCRIPT) from the repo root, waits for a line
// containing "ready", and stops it at the end; with it, the flows are real and the run is strict by
// default. Against a host already running (no --serve), the default is /acceptance with
// ACCEPTANCE_TOKEN, as a deployment's check runs it; BATTERY_FLOWS=real or =acceptance chooses.
//
// BATTERY_FLOWS=real drives the host as a stranger and an operator do, never through /acceptance:
// the first administrator claims the instance through a mock IdP (tests/signin/claim.ts; with
// --serve, or BATTERY_ADMIN_SESSION for a host already running), makes the owner, the owner makes
// agents and repositories and grants collaborators, and attribution is read from the repository's
// activity (GET /api/v3/repos/<o>/<r>/activity, paged by Link). The checks are the same either way.
// Exit status is 0 only if every check passes.

import { execFile, execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { loadavg, tmpdir } from "node:os";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { randomBytes } from "node:crypto";
import { holdPort } from "../port.ts";

const SERVE = process.argv.includes("--serve");
// --serve: PORT if given (and free; taken stops the run), else a free port, and a fresh token
// unless one is given. Without --serve, both name the host already running.
/** The environment variable `k`, or "" where it's unset: an empty one counts as unset. */
const env = (k: string): string => process.env[k] ?? "";
const URL_ = env("BATTERY_URL").replace(/\/+$/, "");
// Real flows with --serve, /acceptance against a host already running, unless BATTERY_FLOWS says.
const REAL =
  env("BATTERY_FLOWS") === "" ? SERVE : env("BATTERY_FLOWS") === "real";
if (
  !SERVE &&
  ((env("PORT") === "" && URL_ === "") ||
    (REAL ? env("BATTERY_ADMIN_SESSION") : env("ACCEPTANCE_TOKEN")) === "")
) {
  console.error(
    "usage: PORT=<port> ACCEPTANCE_TOKEN=<token> node tests/battery/run.ts\n       BATTERY_URL=<https://host> ACCEPTANCE_TOKEN=<token> node tests/battery/run.ts\n       [PORT=<port>] [ACCEPTANCE_TOKEN=<token>] node tests/battery/run.ts --serve",
  );
  process.exit(2);
}
// --serve holds its port until serve is spawned (tests/port.ts): released at once, it could be
// taken during the serve-slot wait, and the early request below would test whatever took it.
const HELD = SERVE ? await holdPort() : null;
const PORT = HELD?.port ?? Number(process.env.PORT);
const TOKEN =
  env("ACCEPTANCE_TOKEN") !== ""
    ? env("ACCEPTANCE_TOKEN")
    : randomBytes(16).toString("hex");

const BASE = !SERVE && URL_ !== "" ? URL_ : `http://127.0.0.1:${PORT}`;
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const KEEP = process.env.BATTERY_KEEP === "1";
const SKIP_LARGE = process.env.BATTERY_SKIP_LARGE === "1";
// Strict: the server enforces production's 100 MB request cap, so the single large push is skipped;
// the large repository still arrives, through the imports API. serve:system always enforces it, so
// --serve is strict unless BATTERY_STRICT=0; against a running host, BATTERY_STRICT=1 asks for it.
const STRICT =
  env("BATTERY_STRICT") === "" ? SERVE : env("BATTERY_STRICT") === "1";
// Only these phases (comma-separated names, as each phase is announced), for measuring one: setup
// always runs, and "import" needs "large", which brings the repository. Unset: every phase.
const PHASES: ReadonlySet<string> | null =
  (process.env.BATTERY_PHASES ?? "") === ""
    ? null
    : new Set(
        (process.env.BATTERY_PHASES ?? "").split(",").map((p) => p.trim()),
      );
// The large repository is generated once (gc --aggressive takes minutes) and cached here,
// keyed by the generator's version; each run clones it --bare into its own temp dir.
const CACHE = process.env.BATTERY_CACHE ?? path.join(tmpdir(), "battery-cache");
// The large and import phases move several GB through disk; across the program they run one
// at a time, under a lock ref on the githost remote (see largeLock). BATTERY_LOCK=0: no lock.
const LOCK_REF = "refs/locks/battery-large";
const LOCK_STALE_MS = 30 * 60_000;
const CONC = Number(process.env.BATTERY_CONCURRENCY ?? 5);
// Rounds of the race: five, so a loser that fails on anything but the compare-and-swap shows
// within a run (one failed at round 4 under load).
const ROUNDS = 5;
const SERVE_TIMEOUT_MS = Number(
  process.env.BATTERY_SERVE_TIMEOUT_MS ?? 600_000,
);
const LONG = 1_800_000; // git timeout for large transfers, ms
const RUN =
  Date.now().toString(36) + Math.floor(Math.random() * 36 ** 3).toString(36);
const SERVE_SCRIPT =
  env("BATTERY_SERVE_SCRIPT") !== ""
    ? env("BATTERY_SERVE_SCRIPT")
    : "serve:system";
// Real flows: the instance's claim code and first administrator, and the person who owns the
// battery's agents and repositories, with their API tokens once made.
// At least 32 characters, as the instance requires; setup makes 43 base64url ones.
const CLAIM_CODE = randomBytes(32).toString("base64url");
const EARLY_PATH = REAL ? "/healthz" : "/acceptance/agents";
const FIRST_ADMIN = `admin-${RUN}`;
// The IdP's users for everyone else, one each as they first sign in (an identity links to one
// account): the owner, each agent's person (writer, reader, outsider and the concurrency writers).
const IDP_PEOPLE: readonly string[] = Array.from(
  { length: 4 + CONC },
  (_, i) => `person-${String(i + 1)}-${RUN}`,
);
const REAL_STATE: {
  /** How many of IDP_PEOPLE have signed in. */
  signedIn: number;
  admin?: string;
  owner?: { login: string; token: string };
  /**
   * Every person made, by login, with their signed-in session: a person accepts their own
   * invitations and their agents', on their session (never a token).
   */
  people?: Map<string, string>;
} =
  REAL && env("BATTERY_ADMIN_SESSION") !== ""
    ? { signedIn: 0, admin: env("BATTERY_ADMIN_SESSION") }
    : { signedIn: 0 };
let IDP: {
  env: Readonly<Record<string, string>>;
  close: () => Promise<unknown>;
} | null = null;
const Z = "ZERO"; // marker for the all-zero object id in log entries

interface Agent {
  name: string;
  token: string;
}
interface Repo {
  name: string;
  url: string;
}
interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}
interface GitOpts {
  cwd?: string;
  timeout?: number;
  env?: Record<string, string>;
}
interface LogEntry {
  agent: string;
  ref: string;
  old: string;
  new: string;
}
interface Gen {
  commits: number;
  objects: number;
  bytes: number;
  mb: number;
  head: string;
}
interface Shas {
  main1: string;
  feature1: string;
  main2: string;
}
interface State {
  agents: { writer?: Agent; reader?: Agent; outsider?: Agent };
  conc: Agent[];
  repos: { main?: Repo; conc?: Repo; large?: Repo; dups?: Repo; many?: Repo };
  mainShas: Shas | null;
  large?: { src: string; gen: Gen };
}
interface EarlyResult {
  beforeReady: boolean;
  status: number | undefined;
  body: string;
}
interface ErrLike {
  message?: string | undefined;
  cause?:
    | string
    | { code?: string | undefined; message?: string | undefined }
    | null
    | undefined;
}
interface ExecError extends Error {
  stderr?: string;
}

// ---------------------------------------------------------------- reporting

let passed = 0;
let failed = 0;
let SERVER: ChildProcess | null = null;
let STOPPING = false; // set when we stop serve ourselves, so its exit is not a failure

const oneLine = (s: unknown, max = 400): string => {
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
};
const errMsg = (e: unknown): string => {
  if (e === undefined || e === null) return "unknown error";
  const x = e as ErrLike;
  const base = x.message ?? (typeof e === "string" ? e : JSON.stringify(e));
  const cause = x.cause ?? "";
  return cause !== ""
    ? `${base} (${typeof cause === "string" ? cause : (cause.code ?? cause.message ?? JSON.stringify(cause))})`
    : base;
};
const info = (msg: string) => console.log(`INFO ${msg}`);
/** A timing, with the machine's 1-minute load average: local timings swing with load (workerd
 * pumps a body in 4 KiB chunks on one thread), so they compare only at similar load. */
const timing = (msg: string) =>
  info(`${msg} (load ${loadavg()[0]?.toFixed(0) ?? "?"})`);

function report(ok: boolean, name: string, ms: number, detail = "") {
  if (ok) passed++;
  else failed++;
  const tail = detail !== "" ? ` -- ${oneLine(detail)}` : "";
  console.log(`${ok ? "PASS" : "FAIL"} ${name} [${ms.toFixed(0)} ms]${tail}`);
}

async function check<T>(
  name: string,
  fn: () => T | Promise<T>,
): Promise<T | undefined> {
  const t0 = performance.now();
  try {
    const value = await fn();
    report(true, name, performance.now() - t0);
    return value;
  } catch (e) {
    report(false, name, performance.now() - t0, errMsg(e));
    return undefined;
  }
}

// A phase that cannot run at all (its inputs are missing) is one failure.
async function phase(name: string, fn: () => Promise<void> | void) {
  if (PHASES !== null && name !== "setup" && !PHASES.has(name)) {
    info(`${name} skipped (BATTERY_PHASES)`);
    return;
  }
  try {
    await fn();
  } catch (e) {
    report(false, `${name} aborted`, 0, errMsg(e));
  }
}

function expect(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function expectEq(actual: unknown, expected: unknown, what: string) {
  if (actual !== expected)
    throw new Error(
      `${what}: expected ${String(expected)}, got ${String(actual)}`,
    );
}
function expectJson(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e)
    throw new Error(
      `${what}: expected ${oneLine(e, 600)} got ${oneLine(a, 600)}`,
    );
}
function need<T>(v: T | undefined | null, what: string): T {
  if (v === undefined || v === null)
    throw new Error(`no ${what}: an earlier step failed`);
  return v;
}

// ---------------------------------------------------------------- git

let GIT_ENV: Record<string, string> = {};

function git(
  args: string[],
  { cwd, timeout = 180_000, env: extraEnv }: GitOpts = {},
): Promise<GitResult> {
  return new Promise<GitResult>((resolve) => {
    execFile(
      "git",
      ["-c", "credential.helper=", "-c", "commit.gpgsign=false", ...args],
      {
        cwd,
        env: { ...GIT_ENV, ...(extraEnv ?? {}) },
        timeout,
        maxBuffer: 64 << 20,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err === null) return resolve({ code: 0, stdout, stderr });
        const code = typeof err.code === "number" ? err.code : 1;
        const extra = typeof err.code === "number" ? "" : err.message;
        resolve({
          code,
          stdout,
          stderr: `${stderr}${extra}`,
        });
      },
    );
  });
}

async function gitOk(args: string[], opts?: GitOpts): Promise<string> {
  const r = await git(args, opts);
  if (r.code !== 0)
    throw new Error(`git ${args[0]} exited ${r.code}: ${oneLine(r.stderr)}`);
  return r.stdout.trim();
}

const rev = (dir: string, ref: string) =>
  gitOk(["rev-parse", ref], { cwd: dir });

// Credentials go in the URL; the base is the host we were given.
function authUrl(url: string, name?: string, token?: string) {
  const u = new URL(url, BASE);
  if (name !== undefined) {
    u.username = name;
    u.password = token!;
  }
  return u.toString();
}

async function lsRemote(url: string): Promise<Record<string, string>> {
  const out = await gitOk(["ls-remote", url]);
  const refs: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const m = /^([0-9a-f]{40,64})\t(refs\/\S+)$/.exec(line.trim());
    const [, sha, ref] = m ?? [];
    if (sha !== undefined && ref !== undefined) refs[ref] = sha;
  }
  return refs;
}

// Write one file and commit it in dir. Returns the new commit id.
async function commitFile(
  dir: string,
  rel: string,
  content: string,
  message: string,
) {
  const abs = path.join(dir, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  await gitOk(["add", "-A"], { cwd: dir });
  await gitOk(["commit", "-q", "-m", message], { cwd: dir });
  return rev(dir, "HEAD");
}

// ---------------------------------------------------------------- admin API

async function admin(
  method: string,
  p: string,
  body?: unknown,
  token: string | null = TOKEN,
) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      "content-type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, link: res.headers.get("link") };
}

async function adminOk(
  method: string,
  p: string,
  body?: unknown,
): Promise<unknown> {
  const r = await admin(method, p, body);
  expect(
    r.status >= 200 && r.status < 300,
    `${method} ${p} -> HTTP ${r.status}: ${oneLine(r.text, 200)}`,
  );
  return r.json;
}

// ---------------------------------------------------------------- the host: agents, repos, log
//
// Two ways to set the host up, one set of checks: the acceptance interface (/acceptance, an
// administrator's token), or real flows (BATTERY_FLOWS=real: a claimed administrator, an owner,
// the owner's agents and repositories with collaborators, and the repository's activity).

/** An API call as `token` (the owner's, in real flows), answering 2xx with JSON. */
async function apiOk(
  method: string,
  p: string,
  body: unknown,
  token: string,
  what: string,
): Promise<unknown> {
  const r = await admin(method, p, body, token);
  expect(
    r.status >= 200 && r.status < 300,
    `${what}: ${method} ${p} -> HTTP ${r.status}: ${oneLine(r.text, 200)}`,
  );
  return r.json;
}

/** A string from JSON, or "" where it isn't one (an activity entry for no one has no login). */
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;

/** Real flows: the first administrator's signed-in session, claimed once: a sign-in link takes one. */
async function realAdmin(): Promise<string> {
  if (REAL_STATE.admin === undefined) {
    const { claimFirstAdminSession } = await import("../signin/claim.ts");
    REAL_STATE.admin = (
      await claimFirstAdminSession(BASE, CLAIM_CODE, FIRST_ADMIN)
    ).session;
  }
  return REAL_STATE.admin;
}

/**
 * A person the administrator makes, who then signs in by the administrator's one-time link (as the
 * IdP's next unused user) and mints their own full token: only the account itself makes one.
 */
async function realPerson(
  login: string,
  name: string,
): Promise<{ login: string; token: string }> {
  const admin = await realAdmin();
  await apiOk("POST", "/api/v3/admin/users", { login, name }, admin, login);
  const url = field(
    await apiOk(
      "POST",
      "/api/admin/signin/links",
      { login },
      admin,
      `${login}'s sign-in link`,
    ),
    "url",
  );
  expect(typeof url === "string" && url !== "", `${login}: no sign-in link`);
  const idpUser = IDP_PEOPLE[REAL_STATE.signedIn++];
  expect(idpUser !== undefined, `${login}: the IdP has no unused user left`);
  const { signInByLink } = await import("../signin/claim.ts");
  const { token: t, session } = await signInByLink(BASE, url, login, idpUser);
  expect(t.length >= 16, `${login}: no usable token`);
  (REAL_STATE.people ??= new Map()).set(login, session);
  return { login, token: t };
}

/** Real flows: the person who owns the repositories and reads their activity. */
async function realOwner(): Promise<{ login: string; token: string }> {
  REAL_STATE.owner ??= await realPerson(`owner-${RUN}`, "Battery Owner");
  return REAL_STATE.owner;
}

/**
 * A new agent: by the acceptance interface, or in real flows made by a person of its own
 * (p-<name>; its login is p-<name>/<name>). An agent never exceeds the people above it: its role
 * in a repository is the lowest over it and its person. So each agent has its own person, a grant
 * goes to both, and an agent whose person has no grant (the outsider) reaches nothing.
 */
async function createAgent(name: string): Promise<Agent> {
  if (REAL) {
    const person = await realPerson(`p-${name}`, `Person of ${name}`);
    const a = await apiOk(
      "POST",
      "/api/v3/user/agents",
      { name },
      person.token,
      `agent ${name}`,
    );
    const token = field(a, "token");
    expect(
      typeof token === "string" && token.length >= 16,
      `agent ${name}: no usable token`,
    );
    return { name: `${person.login}/${name}`, token };
  }
  const a = (await adminOk("POST", "/acceptance/agents", { name })) as
    | { name?: string; token?: string }
    | null
    | undefined;
  expect(
    typeof a === "object" && a !== null && a.name === name,
    `agent ${name}: unexpected response ${oneLine(JSON.stringify(a))}`,
  );
  expect(
    typeof a.token === "string" && a.token.length >= 16,
    `agent ${name}: no usable token`,
  );
  return { name, token: a.token };
}

/**
 * A new repository with its writers and readers (agents' names as createAgent gave them): by the
 * acceptance interface, or made private by the owner, each writer and reader a collaborator.
 */
async function createRepo(
  kind: string,
  grants: { writers: string[]; readers: string[] },
): Promise<Repo> {
  const name = `${kind}-${RUN}`;
  if (REAL) {
    const owner = await realOwner();
    const r = await apiOk(
      "POST",
      "/api/v3/user/repos",
      { name, private: true },
      owner.token,
      `repo ${name}`,
    );
    const url = field(r, "clone_url");
    expect(
      typeof url === "string" && url.length > 0,
      `repo ${name}: no clone_url in ${oneLine(JSON.stringify(r))}`,
    );
    const full = `${owner.login}/${name}`;
    // Each agent's person first, then the agent: an agent's role is capped by its person's.
    for (const [logins, permission] of [
      [grants.writers, "push"],
      [grants.readers, "pull"],
    ] as const)
      for (const login of logins)
        for (const who of [login.split("/")[0] ?? login, login]) {
          // A grant may be an invitation (201), a person's and an agent's alike: the person
          // answers it, for themselves or for their agent, signed in (an invitation is never
          // answered on a token or by an agent). A 204 is a grant made at once.
          const r = await admin(
            "PUT",
            `/api/v3/repos/${full}/collaborators/${encodeURIComponent(who)}`,
            { permission },
            owner.token,
          );
          expect(
            r.status === 201 || r.status === 204,
            `${who} on ${full} (${permission}): HTTP ${r.status}: ${oneLine(r.text, 200)}`,
          );
          if (r.status !== 201) continue;
          const id = field(r.json, "id");
          const person = who.split("/")[0] ?? who;
          const theirs = REAL_STATE.people?.get(person);
          expect(
            typeof id === "number" && theirs !== undefined,
            `${who}'s invitation to ${full}: ${oneLine(r.text, 200)}`,
          );
          await apiOk(
            "PATCH",
            `/api/v3/user/repository_invitations/${String(id)}`,
            undefined,
            theirs,
            `${person} accepts ${full} for ${who}`,
          );
        }
    return { name: full, url: new URL(url, BASE).toString() };
  }
  const r = (await adminOk("POST", "/acceptance/repos", {
    name,
    ...grants,
  })) as { url?: string } | null | undefined;
  expect(
    typeof r === "object" &&
      r !== null &&
      typeof r.url === "string" &&
      r.url.length > 0,
    `repo ${name}: unexpected response ${oneLine(JSON.stringify(r))}`,
  );
  return { name, url: new URL(r.url, BASE).toString() };
}

/**
 * Administration a caller without the right token must be refused: each call, and the statuses
 * that count as refusing it (a private repository's activity is 404 to a stranger, as GitHub's).
 */
function guardedCalls(
  repo: string | undefined,
): [string, string, unknown, number[]][] {
  const refused = [401, 403];
  if (REAL)
    return [
      ["POST", "/api/v3/admin/users", { login: `intruder-${RUN}` }, refused],
      ["POST", "/api/v3/user/agents", { name: `intruder-${RUN}` }, refused],
      ["POST", "/api/v3/user/repos", { name: `intruder-${RUN}` }, refused],
      ...(repo === undefined
        ? []
        : ([
            [
              "GET",
              `/api/v3/repos/${repo}/activity`,
              undefined,
              [...refused, 404],
            ],
          ] as [string, string, unknown, number[]][])),
    ];
  return [
    ["POST", "/acceptance/agents", { name: `intruder2-${RUN}` }, refused],
    [
      "POST",
      "/acceptance/repos",
      { name: `intruder-${RUN}`, writers: [], readers: [] },
      refused,
    ],
    ...(repo === undefined
      ? []
      : ([["GET", `/acceptance/repos/${repo}/log`, undefined, refused]] as [
          string,
          string,
          unknown,
          number[],
        ][])),
  ];
}

// The log comes in pages: each answer is a bare array, and a `Link: <…>; rel="next"` header names
// the next page until the last. Followed to the end, on this host only, never looping.
const nextLink = (link: string | null): string | undefined =>
  link
    ?.split(",")
    .map((part) => /<([^>]*)>\s*;\s*rel="?next"?/i.exec(part)?.[1])
    .find((u) => u !== undefined);

async function getLogPages(repo: string): Promise<LogEntry[][]> {
  // Real flows read the repository's activity, oldest first, as its owner; the acceptance
  // interface reads its log as the administrator. Both page by Link.
  const own = REAL ? (await realOwner()).token : TOKEN;
  const logPath = REAL
    ? `/api/v3/repos/${repo}/activity`
    : `/acceptance/repos/${repo}/log`;
  const pages: LogEntry[][] = [];
  const seen = new Set<string>();
  let p = REAL ? `${logPath}?direction=asc&per_page=100` : logPath;
  for (;;) {
    expect(!seen.has(p), `log pages loop back to ${p}`);
    seen.add(p);
    const r = await admin("GET", p, undefined, own);
    expect(
      r.status === 200,
      `GET ${p} -> HTTP ${r.status}: ${oneLine(r.text, 200)}`,
    );
    expect(Array.isArray(r.json), `GET ${p}: not a JSON array`);
    const page = REAL
      ? (r.json as unknown[]).map((e): LogEntry => ({
          agent: str(field(field(e, "actor"), "login")),
          ref: str(field(e, "ref")),
          old: str(field(e, "before")),
          new: str(field(e, "after")),
        }))
      : (r.json as LogEntry[]);
    pages.push(page);
    const next = nextLink(r.link);
    if (next === undefined) break;
    expect(page.length > 0, `GET ${p}: an empty page that names a next one`);
    const url = new URL(next, BASE + p);
    expect(
      url.origin === new URL(BASE).origin && url.pathname === logPath,
      `log's next page is off this log: ${next}`,
    );
    p = url.pathname + url.search;
  }
  return pages;
}

const getLog = async (repo: string) => (await getLogPages(repo)).flat();

// Log normalisation: zero ids become Z so create/delete compare by meaning.
const zn = (s: string) => (/^0+$/.test(s) ? Z : s);
const normLog = (entries: LogEntry[]) =>
  entries.map((e) => [e.agent, e.ref, zn(e.old), zn(e.new)]);

// Every entry must start from the state the previous entry left, and the final
// state must equal what the remote advertises.
function checkChain(entries: LogEntry[], finalRefs: Record<string, string>) {
  const state: Record<string, string> = {};
  for (const e of entries) {
    const cur = state[e.ref] ?? Z;
    expect(
      zn(e.old) === cur,
      `log chain broken at ${e.ref} (${e.agent}): old ${e.old} but ref was ${cur}`,
    );
    state[e.ref] = zn(e.new);
  }
  for (const ref of new Set([
    ...Object.keys(state),
    ...Object.keys(finalRefs),
  ])) {
    const remote = finalRefs[ref];
    const fin = remote !== undefined ? zn(remote) : Z;
    expect(
      (state[ref] ?? Z) === fin,
      `log ends at ${state[ref] ?? Z} for ${ref}, remote has ${fin}`,
    );
  }
}

// ---------------------------------------------------------------- serve

/**
 * Once `spawned` (the battery's hold on PORT let go and serve started), wait until PORT accepts a
 * connection (polling), then POST /acceptance/agents right away. Plain node:http, no timeout: the
 * host may still be building, for minutes.
 */
async function earlyRequest(
  isReady: () => boolean,
  spawned: Promise<void>,
): Promise<EarlyResult> {
  await spawned;
  const open = () =>
    new Promise<boolean>((resolve) => {
      const s = net.connect(
        Number(PORT),
        "127.0.0.1",
        () => (s.destroy(), resolve(true)),
      );
      s.on("error", () => resolve(false));
    });
  while (!(await open())) {
    if (isReady()) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const beforeReady = !isReady();
  // Real flows hold no token before ready, so their early request is the health check.
  const body = REAL ? "" : JSON.stringify({ name: `early-${process.pid}` });
  return new Promise<EarlyResult>((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(PORT),
        method: REAL ? "GET" : "POST",
        path: EARLY_PATH,
        headers: REAL
          ? {}
          : {
              authorization: `Bearer ${TOKEN}`,
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body),
            },
      },
      (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () =>
          resolve({ beforeReady, status: res.statusCode, body: text }),
        );
      },
    );
    req.on("error", (e) =>
      resolve({ beforeReady, status: 0, body: e.message }),
    );
    req.end(body);
  });
}

async function startServer(
  logPath: string,
  onSpawn: () => void,
): Promise<ChildProcess> {
  if (REAL) {
    const { claimIdp } = await import("../signin/claim.ts");
    IDP = await claimIdp(BASE, [FIRST_ADMIN, ...IDP_PEOPLE], "Battery SSO");
  }
  await HELD?.release();
  onSpawn();
  return new Promise<ChildProcess>((resolve, reject) => {
    const child = spawn("pnpm", [SERVE_SCRIPT], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORT: String(PORT),
        ...(REAL
          ? { ADMIN_CLAIM: CLAIM_CODE, ...(IDP?.env ?? {}) }
          : { ACCEPTANCE_TOKEN: TOKEN }),
      },
      detached: true, // own process group, so the whole tree can be stopped
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err !== undefined) reject(err);
      else resolve(child);
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error(
            `no "ready" line within ${SERVE_TIMEOUT_MS} ms (log: ${logPath})`,
          ),
        ),
      SERVE_TIMEOUT_MS,
    );
    const onLine = (line: string) => {
      appendFileSync(logPath, `${line}\n`);
      if (line.includes("ready")) finish();
    };
    for (const stream of [child.stdout, child.stderr]) {
      readline.createInterface({ input: stream }).on("line", onLine);
    }
    child.on("error", (e) => finish(e));
    child.on("exit", (code, signal) =>
      finish(
        new Error(
          `${SERVE_SCRIPT} exited (code ${code}, signal ${signal}) before ready; log: ${logPath}`,
        ),
      ),
    );
  });
}

function stopServer(child: ChildProcess): Promise<void> {
  STOPPING = true;
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };
    const t = setTimeout(() => {
      killGroup("SIGKILL");
      resolve();
    }, 10_000);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    killGroup("SIGTERM");
  });
}

// ---------------------------------------------------------------- setup

async function setup(S: State) {
  await check("admin: a wrong admin token is refused", async () => {
    const [method, p, body, refused] = need(
      guardedCalls(undefined)[0],
      "a guarded call",
    );
    const r = await admin(method, p, body, `${TOKEN}x`);
    expect(
      refused.includes(r.status),
      `${method} ${p}: expected ${refused.join(" or ")}, got ${r.status}`,
    );
  });

  await check("admin: create agents writer, reader, outsider", async () => {
    S.agents.writer = await createAgent(`writer-${RUN}`);
    S.agents.reader = await createAgent(`reader-${RUN}`);
    S.agents.outsider = await createAgent(`outsider-${RUN}`);
  });

  await check(`admin: create ${CONC} concurrency writers`, async () => {
    for (let i = 0; i < CONC; i++)
      S.conc.push(await createAgent(`c${i}-${RUN}`));
    expect(S.conc.length === CONC, `made ${S.conc.length} of ${CONC}`);
  });

  await check("admin: create repos main, conc, large with grants", async () => {
    S.repos.main = await createRepo("main", {
      writers: [need(S.agents.writer, "writer agent").name],
      readers: [need(S.agents.reader, "reader agent").name],
    });
    S.repos.conc = await createRepo("conc", {
      writers: S.conc.map((a) => a.name),
      readers: [],
    });
    S.repos.large = await createRepo("large", {
      writers: [need(S.agents.writer, "writer agent").name],
      readers: [],
    });
  });

  await check("log: a new repo has an empty log", async () => {
    expectJson(await getLog(need(S.repos.main, "main repo").name), [], "log");
  });
}

// ---------------------------------------------------------------- writer

async function writerPhase(S: State, tmp: string) {
  const w = need(S.agents.writer, "writer agent");
  const url = need(S.repos.main, "main repo").url;
  const wUrl = authUrl(url, w.name, w.token);
  const A = path.join(tmp, "writer-a");
  const B = path.join(tmp, "writer-b");
  const sh = {} as Shas;
  S.mainShas = sh;

  await check("writer: clone empty repo", () =>
    gitOk(["clone", "-q", wUrl, A]),
  );

  await check("writer: commit and push main", async () => {
    await gitOk(["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: A });
    sh.main1 = await commitFile(
      A,
      "README.md",
      `hello from ${w.name}\n`,
      "initial commit",
    );
    await gitOk(["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: A });
    expectEq(
      (await lsRemote(wUrl))["refs/heads/main"],
      sh.main1,
      "remote main",
    );
  });

  await check("writer: push second branch feature", async () => {
    await gitOk(["checkout", "-q", "-b", "feature"], { cwd: A });
    sh.feature1 = await commitFile(
      A,
      "feature.txt",
      "feature work\n",
      "feature work",
    );
    await gitOk(["push", "-q", "origin", "HEAD:refs/heads/feature"], {
      cwd: A,
    });
    expectEq(
      (await lsRemote(wUrl))["refs/heads/feature"],
      sh.feature1,
      "remote feature",
    );
  });

  await check("writer: second clone has the same trees", async () => {
    await gitOk(["clone", "-q", wUrl, B]);
    expectEq(await rev(B, "origin/main"), sh.main1, "clone of main");
    expectEq(await rev(B, "origin/feature"), sh.feature1, "clone of feature");
    const trees: [string, string][] = [
      ["main", sh.main1],
      ["feature", sh.feature1],
    ];
    for (const [ref, sha] of trees) {
      const want = await gitOk(["ls-tree", "-r", sha], { cwd: A });
      const got = await gitOk(["ls-tree", "-r", `origin/${ref}`], { cwd: B });
      expectEq(got, want, `tree of ${ref}`);
    }
  });

  await check("writer: push main update", async () => {
    await gitOk(["checkout", "-q", "main"], { cwd: A });
    sh.main2 = await commitFile(A, "second.txt", "second\n", "second commit");
    await gitOk(["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: A });
    expectEq(
      (await lsRemote(wUrl))["refs/heads/main"],
      sh.main2,
      "remote main",
    );
  });

  await check(
    "writer: non-fast-forward push is rejected without --force",
    async () => {
      // B still has main at main1, so the server has to refuse this on its own.
      await gitOk(["checkout", "-q", "-B", "diverge", sh.main1], { cwd: B });
      await commitFile(
        B,
        "diverge.txt",
        "diverge from a stale base\n",
        "diverge",
      );
      const r = await git(["push", "origin", "HEAD:refs/heads/main"], {
        cwd: B,
      });
      expect(r.code !== 0, "non-fast-forward push was accepted");
      expect(
        /rejected/.test(r.stderr),
        `refusal is not a clean rejection: ${oneLine(r.stderr)}`,
      );
      expectEq(
        (await lsRemote(wUrl))["refs/heads/main"],
        sh.main2,
        "remote main after refused push",
      );
    },
  );

  await check("writer: incremental fetch picks up the newer push", async () => {
    await gitOk(["fetch", "-q", "origin"], { cwd: B });
    expectEq(await rev(B, "origin/main"), sh.main2, "origin/main after fetch");
  });

  await check("writer: delete branch feature", async () => {
    await gitOk(["push", "-q", "origin", "--delete", "feature"], { cwd: A });
    expect(
      !("refs/heads/feature" in (await lsRemote(wUrl))),
      "feature still advertised after delete",
    );
  });
}

// ---------------------------------------------------------------- protocol v2, shallow, filter

// These check what the server does, not just whether the client exits 0.
async function cheapClonePhase(S: State, tmp: string) {
  const w = need(S.agents.writer, "writer agent");
  const repo = need(S.repos.main, "main repo");
  const wUrl = authUrl(repo.url, w.name, w.token);
  const sh = need(S.mainShas, "writer shas");

  await check(
    "protocol: ls-remote negotiates v2 (packet trace shows version 2)",
    async () => {
      const r = await git(["-c", "protocol.version=2", "ls-remote", wUrl], {
        env: { GIT_TRACE_PACKET: "1" },
      });
      expect(r.code === 0, `ls-remote exited ${r.code}: ${oneLine(r.stderr)}`);
      expect(
        /<\s*version 2/.test(r.stderr),
        'no "version 2" in the packet trace: server did not advertise v2',
      );
    },
  );

  await check(
    "shallow: clone --depth 1 is shallow with exactly one commit",
    async () => {
      const d = path.join(tmp, "shallow");
      await gitOk(["clone", "-q", "--depth", "1", wUrl, d]);
      expectEq(
        await gitOk(["rev-parse", "--is-shallow-repository"], { cwd: d }),
        "true",
        "is-shallow-repository",
      );
      expectEq(
        await gitOk(["rev-list", "--count", "origin/main"], { cwd: d }),
        "1",
        "commits reachable from origin/main",
      );
      expectEq(await rev(d, "origin/main"), sh.main2, "tip of origin/main");
    },
  );

  await check(
    "filter: clone --filter=blob:none omits blobs (server honoured the filter)",
    async () => {
      const d = path.join(tmp, "filtered");
      await gitOk([
        "clone",
        "-q",
        "--filter=blob:none",
        "--no-checkout",
        wUrl,
        d,
      ]);
      const r = await git(
        ["rev-list", "--objects", "--missing=print", "--all"],
        { cwd: d },
      );
      expect(r.code === 0, `rev-list exited ${r.code}: ${oneLine(r.stderr)}`);
      const missing = r.stdout.split("\n").filter((l) => l.startsWith("?"));
      expect(
        missing.length >= 2,
        `expected missing blobs, found ${missing.length}: server ignored the filter`,
      );
    },
  );
}

// ---------------------------------------------------------------- reader, outsiders

async function readerPhase(S: State, tmp: string) {
  const r = need(S.agents.reader, "reader agent");
  const rUrl = authUrl(need(S.repos.main, "main repo").url, r.name, r.token);
  const R = path.join(tmp, "reader");

  await check("reader: clone succeeds", () => gitOk(["clone", "-q", rUrl, R]));
  await check("reader: fetch succeeds", () =>
    gitOk(["fetch", "-q", "origin"], { cwd: R }),
  );
  await check("reader: push is refused", async () => {
    const res = await git(["push", "origin", "HEAD:refs/heads/reader-try"], {
      cwd: R,
    });
    expect(res.code !== 0, "reader push was accepted");
    const refs = await lsRemote(rUrl);
    expect(!("refs/heads/reader-try" in refs), "reader push created a ref");
  });
}

async function refusalPhase(S: State, tmp: string) {
  const url = need(S.repos.main, "main repo").url;
  const outsider = need(S.agents.outsider, "outsider agent");
  const writer = need(S.agents.writer, "writer agent");
  const attempts: [string, string][] = [
    ["outsider: clone refused", authUrl(url, outsider.name, outsider.token)],
    ["no credentials: clone refused", authUrl(url)],
    [
      "wrong token: clone refused",
      authUrl(url, writer.name, `${writer.token}x`),
    ],
  ];
  let i = 0;
  for (const [name, u] of attempts) {
    const dest = path.join(tmp, `refused-${i++}`);
    await check(name, async () => {
      const res = await git(["clone", "-q", u, dest]);
      expect(res.code !== 0, "clone succeeded");
      notServerError(res.stderr);
    });
  }

  // Pushes the host must refuse: from an agent with no grant, and with no credentials. Each is a
  // refusal, not a server error, and leaves no ref behind.
  const wUrl = authUrl(url, writer.name, writer.token);
  const P = path.join(tmp, "refused-push");
  const pushes: [string, string][] = [
    [
      "outsider: push refused, no ref created",
      authUrl(url, outsider.name, outsider.token),
    ],
    ["no credentials: push refused, no ref created", authUrl(url)],
  ];
  let j = 0;
  for (const [name, u] of pushes) {
    const ref = `refs/heads/refused-${j++}`;
    await check(name, async () => {
      if (!existsSync(P)) {
        await gitOk(["clone", "-q", wUrl, P]);
        await commitFile(P, "refused.txt", "refused\n", "refused");
      }
      const res = await git(["push", u, `HEAD:${ref}`], { cwd: P });
      expect(res.code !== 0, "push succeeded");
      notServerError(res.stderr);
      expect(
        !(ref in (await lsRemote(wUrl))),
        `${ref} exists after a refused push`,
      );
    });
  }

  // Administration without the token, or with a wrong one, is refused on every endpoint.
  await check(
    "admin: no token and a wrong token are refused on every endpoint",
    async () => {
      const bad: string[] = [];
      for (const [method, p, body, refused] of guardedCalls(
        need(S.repos.main, "main repo").name,
      ))
        for (const token of [null, `${TOKEN}x`]) {
          const r = await admin(method, p, body, token);
          if (!refused.includes(r.status))
            bad.push(
              `${method} ${p} ${token === null ? "without a token" : "with a wrong token"}: HTTP ${r.status}`,
            );
        }
      expect(bad.length === 0, bad.join("; "));
    },
  );
}

/** A refusal is an answer, not a failure: git's stderr must not show a 5xx from the host. */
function notServerError(stderr: string) {
  expect(
    !/\b(?:error|returned error):? 5\d\d\b|HTTP 5\d\d/.test(stderr),
    `refused with a server error: ${oneLine(stderr)}`,
  );
}

async function logPhase(S: State, tmp: string) {
  const repo = need(S.repos.main, "main repo");
  const w = need(S.agents.writer, "writer agent");
  const sh = need(S.mainShas, "writer shas");
  await check(
    "log: every ref update, in order, attributed, with old and new",
    async () => {
      const log = await getLog(repo.name);
      expectJson(
        normLog(log),
        [
          [w.name, "refs/heads/main", Z, sh.main1],
          [w.name, "refs/heads/feature", Z, sh.feature1],
          [w.name, "refs/heads/main", sh.main1, sh.main2],
          [w.name, "refs/heads/feature", sh.feature1, Z],
        ],
        "log",
      );
      checkChain(log, await lsRemote(authUrl(repo.url, w.name, w.token)));
    },
  );
  await check(
    "log: a push is attributed to its pusher, not the commit's author or committer",
    async () => {
      const d = path.join(tmp, "attributed");
      const other = need(S.agents.outsider, "outsider agent").name;
      const reader = need(S.agents.reader, "reader agent").name;
      await gitOk(["clone", "-q", authUrl(repo.url, w.name, w.token), d]);
      writeFileSync(path.join(d, "attributed.txt"), "someone else's\n");
      await gitOk(["add", "-A"], { cwd: d });
      await gitOk(["commit", "-q", "-m", "written by someone else"], {
        cwd: d,
        env: {
          GIT_AUTHOR_NAME: other,
          GIT_AUTHOR_EMAIL: `${other}@localhost.invalid`,
          GIT_COMMITTER_NAME: reader,
          GIT_COMMITTER_EMAIL: `${reader}@localhost.invalid`,
        },
      });
      const sha = await rev(d, "HEAD");
      await gitOk(["push", "-q", "origin", "HEAD:refs/heads/attributed"], {
        cwd: d,
      });
      const log = await getLog(repo.name);
      expectJson(
        normLog(log.slice(-1)),
        [[w.name, "refs/heads/attributed", Z, sha]],
        "last log entry",
      );
    },
  );
}

// ---------------------------------------------------------------- concurrency

async function concurrencyPhase(S: State, tmp: string) {
  expect(
    S.conc.length === CONC,
    `have ${S.conc.length} of ${CONC} concurrency agents`,
  );
  const agents = S.conc;
  const n = agents.length;
  const repo = need(S.repos.conc, "conc repo");
  const agent = (i: number) => need(agents[i], `concurrency agent ${i}`);
  const urlOf = (i: number) => authUrl(repo.url, agent(i).name, agent(i).token);
  const dirs = agents.map((_, i) => path.join(tmp, "conc", `a${i}`));
  const dir = (i: number) => need(dirs[i], `concurrency clone ${i}`);
  mkdirSync(path.join(tmp, "conc"), { recursive: true });
  const expectedRace: [string, string, string, string][] = [];
  const lanes: [string, string, string, string][] = [];
  let baseSha: string | undefined;

  await check(`concurrency: ${n} writers, first agent seeds main`, async () => {
    await gitOk(["clone", "-q", urlOf(0), dir(0)]);
    await gitOk(["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: dir(0) });
    baseSha = await commitFile(dir(0), "base.txt", "base\n", "base");
    await gitOk(["push", "-q", "origin", "HEAD:refs/heads/main"], {
      cwd: dir(0),
    });
    expectEq(
      (await lsRemote(urlOf(0)))["refs/heads/main"],
      baseSha,
      "main after seeding",
    );
  });
  need(baseSha, "seed commit");

  await check(
    `concurrency: ${n - 1} more clones of the seeded repo`,
    async () => {
      for (let i = 1; i < n; i++)
        await gitOk(["clone", "-q", urlOf(i), dir(i)]);
    },
  );

  // Each round: every agent builds one commit on the same base and pushes to
  // refs/heads/race at once. Round 0 creates the ref; later rounds fast-forward it.
  for (let r = 0; r < ROUNDS; r++) {
    await check(
      `concurrency: round ${r}: ${n} concurrent pushes to race, exactly one wins`,
      async () => {
        const before = await lsRemote(urlOf(0));
        const old = before["refs/heads/race"] ?? null;
        const base = old ?? need(before["refs/heads/main"], "main tip");

        await Promise.all(
          dirs.map(async (d, i) => {
            await gitOk(["fetch", "-q", "origin"], { cwd: d });
            await gitOk(["checkout", "-q", "-f", "-B", "work", base], {
              cwd: d,
            });
            await commitFile(
              d,
              `rounds/r${r}-a${i}.txt`,
              `round ${r} agent ${i}\n`,
              `round ${r} from ${agent(i).name}`,
            );
          }),
        );

        const results = await Promise.all(
          dirs.map((d) =>
            git(["push", "origin", "HEAD:refs/heads/race"], { cwd: d }),
          ),
        );
        const won: number[] = [];
        const lost: number[] = [];
        results.forEach((res, i) => (res.code === 0 ? won : lost).push(i));
        expect(
          won.length === 1,
          `expected exactly one winner, got ${won.length}; ${lost.map((i) => `${agent(i).name}: ${oneLine(need(results[i], `push ${i}'s result`).stderr, 120)}`).join("; ")}`,
        );
        for (const i of lost) {
          const res = need(results[i], `push ${i}'s result`);
          expect(
            /rejected/.test(res.stderr),
            `${agent(i).name} lost without a clean rejection: ${oneLine(res.stderr)}`,
          );
        }
        const w = need(won[0], "the winner");
        const sha = await rev(dir(w), "HEAD");
        expectedRace.push([agent(w).name, "refs/heads/race", old ?? Z, sha]);
        expectEq(
          (await lsRemote(urlOf(0)))["refs/heads/race"],
          sha,
          "race tip after round",
        );
      },
    );
  }

  await check(
    `concurrency: ${n} concurrent pushes to different branches all succeed`,
    async () => {
      const results = await Promise.all(
        dirs.map((d, i) =>
          git(["push", "origin", `HEAD:refs/heads/lane-${i}`], { cwd: d }),
        ),
      );
      results.forEach((res, i) =>
        expect(
          res.code === 0,
          `${agent(i).name} lane push exited ${res.code}: ${oneLine(res.stderr)}`,
        ),
      );
      for (let i = 0; i < n; i++)
        lanes.push([
          agent(i).name,
          `refs/heads/lane-${i}`,
          Z,
          await rev(dir(i), "HEAD"),
        ]);
      const refs = await lsRemote(urlOf(0));
      for (const [, ref, , sha] of lanes) expectEq(refs[ref], sha, ref);
    },
  );

  await check(
    "concurrency: log matches the final state, per-ref order intact",
    async () => {
      const log = await getLog(repo.name);
      if (log.length !== 1 + ROUNDS + n) {
        // Name the entries that differ, so a lost or extra update can be traced to its push.
        const want = [
          [agent(0).name, "refs/heads/main", Z, baseSha],
          ...expectedRace,
          ...lanes,
        ].map((e) => JSON.stringify(e));
        const got = normLog(log).map((e) => JSON.stringify(e));
        const missing = want.filter((e) => !got.includes(e));
        const extra = got.filter((e) => !want.includes(e));
        throw new Error(
          `log length: expected ${1 + ROUNDS + n}, got ${log.length}; missing ${missing.length > 0 ? missing.join(" ") : "none"}; unexpected ${extra.length > 0 ? extra.join(" ") : "none"}`,
        );
      }
      expectJson(
        normLog(log.filter((e) => e.ref === "refs/heads/main")),
        [[agent(0).name, "refs/heads/main", Z, baseSha]],
        "main entries",
      );
      expectJson(
        normLog(log.filter((e) => e.ref === "refs/heads/race")),
        expectedRace,
        "race entries",
      );
      const gotLanes = normLog(
        log.filter((e) => e.ref.startsWith("refs/heads/lane-")),
      )
        .map((x) => JSON.stringify(x))
        .sort();
      expectJson(
        gotLanes,
        lanes.map((x) => JSON.stringify(x)).sort(),
        "lane entries",
      );
      checkChain(log, await lsRemote(urlOf(0)));
    },
  );

  await check(
    "concurrency: fresh clone passes git fsck and matches final race",
    async () => {
      const d = path.join(tmp, "conc", "fresh");
      await gitOk(["clone", "-q", urlOf(1), d]);
      await gitOk(["fsck", "--full"], { cwd: d });
      expectEq(
        await rev(d, "origin/race"),
        need(expectedRace.at(-1), "race history")[3],
        "race in fresh clone",
      );
    },
  );
}

// ---------------------------------------------------------------- large repo

// ---------------------------------------------------------------- duplicate objects

// The same objects arriving in more than one push must never reach a client twice
// ("The same object ... appears twice in the pack"), and a push whose updates are all
// refused must leave nothing behind.
async function duplicatesPhase(S: State, tmp: string) {
  const w = need(S.agents.writer, "writer agent");
  let url: string | undefined;
  await check("duplicates: create repo", async () => {
    const repo = await createRepo("dups", { writers: [w.name], readers: [] });
    S.repos.dups = repo;
    url = authUrl(repo.url, w.name, w.token);
  });
  const src = path.join(tmp, "dups-src");

  await check(
    "duplicates: an atomic push refused by the server updates nothing",
    async () => {
      await gitOk(["clone", "-q", need(url, "dups url"), src]);
      await gitOk(["checkout", "-q", "-b", "main"], { cwd: src });
      await commitFile(src, "a.txt", "one\n", "c1");
      await gitOk(["push", "-q", "origin", "main"], { cwd: src });
      await commitFile(src, "b.txt", "two\n", "c2");
      await gitOk(["tag", "-a", "tg", "-m", "tg"], { cwd: src });
      // A branch may only point to a commit: the server refuses refs/heads/bad, so --atomic
      // refuses refs/heads/a too.
      const r = await git(
        [
          "push",
          "--atomic",
          "origin",
          "HEAD:refs/heads/a",
          "tg:refs/heads/bad",
        ],
        { cwd: src },
      );
      expect(r.code !== 0, "push of a tag to refs/heads/bad was accepted");
      const refs = await lsRemote(url!);
      expect(
        refs["refs/heads/a"] === undefined &&
          refs["refs/heads/bad"] === undefined,
        `refused refs exist: ${Object.keys(refs).join(" ")}`,
      );
    },
  );

  await check(
    "duplicates: the same objects pushed again to other refs",
    async () => {
      // Same tips as the refused push (the commit and the tag), so git sends an identical pack.
      await gitOk(
        ["push", "-q", "origin", "HEAD:refs/heads/b", "refs/tags/tg"],
        { cwd: src },
      );
    },
  );

  await check(
    "duplicates: identical objects pushed concurrently to two refs",
    async () => {
      await commitFile(src, "c.txt", "three\n", "c3");
      const src2 = path.join(tmp, "dups-src2");
      cpSync(src, src2, { recursive: true });
      const [p, q] = await Promise.all([
        git(["push", "-q", "origin", "HEAD:refs/heads/p"], { cwd: src }),
        git(["push", "-q", "origin", "HEAD:refs/heads/q"], { cwd: src2 }),
      ]);
      expect(
        p.code === 0 && q.code === 0,
        `pushes exited ${p.code}, ${q.code}: ${oneLine(p.stderr + q.stderr)}`,
      );
    },
  );

  for (const v of ["2", "0"]) {
    await check(
      `duplicates: protocol v${v} clone has every object once and passes fsck --strict`,
      async () => {
        const d = path.join(tmp, `dups-clone-v${v}`);
        await gitOk([
          "-c",
          `protocol.version=${v}`,
          "-c",
          "fetch.fsckObjects=true",
          "clone",
          "-q",
          url!,
          d,
        ]);
        await gitOk(["fsck", "--full", "--strict"], { cwd: d });
        const branches = (
          await gitOk(
            ["for-each-ref", "--format=%(refname)", "refs/remotes/origin/"],
            { cwd: d },
          )
        )
          .split("\n")
          .filter((r) => r !== "refs/remotes/origin/HEAD")
          .sort();
        const want = ["b", "main", "p", "q"].map(
          (b) => `refs/remotes/origin/${b}`,
        );
        expectJson(branches, want, "remote branches");
      },
    );
  }

  await check(
    "duplicates: the log has no entry for the refused push",
    async () => {
      const refs = (await getLog(need(S.repos.dups, "dups repo").name)).map(
        (e) => e.ref,
      );
      expect(
        !refs.includes("refs/heads/a") && !refs.includes("refs/heads/bad"),
        `log: ${refs.join(" ")}`,
      );
    },
  );
}

// Many small pushes: each adds a pack. Clones and fetches must keep working (and, with the
// server's subrequest budget enforced, stay within it) however many packs a repo has.
const MANY_PUSHES = 220;
async function manyPushesPhase(S: State, tmp: string) {
  const w = need(S.agents.writer, "writer agent");
  let url: string | undefined;
  await check("many pushes: create repo", async () => {
    const repo = await createRepo("many", { writers: [w.name], readers: [] });
    S.repos.many = repo;
    url = authUrl(repo.url, w.name, w.token);
  });
  const src = path.join(tmp, "many-src");
  const early = path.join(tmp, "many-early");
  const pushes: { sha: string; code: number; stderr: string }[] = [];
  await check(
    `many pushes: ${MANY_PUSHES} sequential pushes of one commit each`,
    async () => {
      await gitOk(["clone", "-q", need(url, "many url"), src]);
      await gitOk(["checkout", "-q", "-b", "main"], { cwd: src });
      const t0 = performance.now();
      // Every push runs, whatever an earlier one answered: a failed push's commit rides on the
      // next one, and the log check below tells a refusal from a push answered ok and then lost.
      for (let i = 0; i < MANY_PUSHES; i++) {
        const sha = await commitFile(
          src,
          `f${i % 17}.txt`,
          `push ${i}\n`,
          `push ${i}`,
        );
        const r = await git(["push", "-q", "origin", "main"], { cwd: src });
        pushes.push({ sha, code: r.code, stderr: r.stderr });
        if (i === 9) await gitOk(["clone", "-q", url!, early]);
      }
      timing(
        `${MANY_PUSHES} pushes: ${((performance.now() - t0) / MANY_PUSHES).toFixed(0)} ms each`,
      );
      const failed = pushes.flatMap((p, i) =>
        p.code === 0 ? [] : [`push ${i}: ${oneLine(p.stderr, 160)}`],
      );
      expect(
        failed.length === 0,
        `${MANY_PUSHES - failed.length} of ${MANY_PUSHES} pushes exited 0; ${failed.join("; ")}`,
      );
    },
  );
  const head = async () =>
    (await gitOk(["rev-parse", "HEAD"], { cwd: src })).trim();
  for (const v of ["2", "0"]) {
    await check(
      `many pushes: protocol v${v} clone is complete and passes fsck --strict (timed)`,
      async () => {
        const d = path.join(tmp, `many-clone-v${v}`);
        const t0 = performance.now();
        await gitOk([
          "-c",
          `protocol.version=${v}`,
          "-c",
          "fetch.fsckObjects=true",
          "clone",
          "-q",
          url!,
          d,
        ]);
        timing(
          `clone after ${MANY_PUSHES} pushes (v${v}): ${(performance.now() - t0).toFixed(0)} ms`,
        );
        await gitOk(["fsck", "--full", "--strict"], { cwd: d });
        const got = (
          await gitOk(["rev-parse", "origin/main"], { cwd: d })
        ).trim();
        expect(got === (await head()), `clone has ${got}`);
      },
    );
  }
  await check("many pushes: an early clone fetches the rest", async () => {
    await gitOk(["-c", "fetch.fsckObjects=true", "fetch", "-q"], {
      cwd: early,
    });
    const got = (
      await gitOk(["rev-parse", "origin/main"], { cwd: early })
    ).trim();
    expect(got === (await head()), `fetch has ${got}`);
  });
  await check("many pushes: the log has every update", async () => {
    const log = await getLog(need(S.repos.many, "many repo").name);
    const logged = new Set(log.map((e) => e.new));
    // The failure that matters most: a push answered ok whose update isn't in the log.
    const lost = pushes.flatMap((p, i) =>
      p.code === 0 && !logged.has(p.sha) ? [i] : [],
    );
    expect(
      lost.length === 0,
      `pushes answered ok but missing from the log: ${lost.join(", ")}`,
    );
    // A push that exited nonzero yet updated the ref was applied and reported failed.
    const applied = pushes.flatMap((p, i) =>
      p.code !== 0 && logged.has(p.sha) ? [i] : [],
    );
    expect(
      applied.length === 0,
      `pushes applied but answered with an error: ${applied.join(", ")}`,
    );
    expect(
      log.length === MANY_PUSHES,
      `log has ${log.length} of ${MANY_PUSHES} entries`,
    );
  });
  // More updates than a page of the log holds: one push creating PAGE_BRANCHES branches, then one
  // more push to main. Followed page by page, the log still has every update once, in order.
  await check(
    `many pushes: the log, followed page by page, has ${PAGE_BRANCHES} more updates in order`,
    async () => {
      const name = need(S.repos.many, "many repo").name;
      const before = await getLog(name);
      const tip = await head();
      const refs = Array.from(
        { length: PAGE_BRANCHES },
        (_, i) => `refs/heads/page-${String(i).padStart(4, "0")}`,
      );
      // One push of every branch, named on the command line (about 45 KB of arguments).
      await gitOk(["push", "-q", "origin", ...refs.map((r) => `${tip}:${r}`)], {
        cwd: src,
      });
      const last = await commitFile(src, "after-pages.txt", "x\n", "after");
      await gitOk(["push", "-q", "origin", "main"], { cwd: src });
      const pages = await getLogPages(name);
      const log = pages.flat();
      info(
        `log of ${log.length} entries in ${pages.length} pages (${pages.map((p) => p.length).join(", ")})`,
      );
      expectJson(
        normLog(log.slice(0, before.length)),
        normLog(before),
        "the entries before, unchanged and first",
      );
      const created = log.slice(before.length, before.length + PAGE_BRANCHES);
      expectJson(
        created.map((e) => e.ref).sort(),
        refs,
        "each new branch once, after the earlier entries",
      );
      for (const e of created)
        expect(
          e.agent === w.name && zn(e.old) === Z && e.new === tip,
          `branch entry ${JSON.stringify(e)}`,
        );
      expectJson(
        normLog(log.slice(before.length + PAGE_BRANCHES)),
        [[w.name, "refs/heads/main", tip, last]],
        "the push after them, last",
      );
      checkChain(log, await lsRemote(url!));
    },
  );
}
const PAGE_BRANCHES = 1500;

function xorshift(seed: number) {
  // A zero state stays zero: start from 1 instead.
  let s = seed >>> 0 !== 0 ? seed >>> 0 : 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
}

// The owner's large repository, as described to the program (2026-12-09): built with
// `git fast-import`, 3,000 commits over 2,000 small text files that change a little each
// commit, plus 40 incompressible 256 KB binaries (one rewritten every third commit), then
// `git gc --aggressive`: one ~275 MiB pack of ~59,000 objects with deep delta chains.
// Deterministic. Generated once into CACHE/<version>, then reused.
const GEN_VERSION = "owner-v1";
async function largeRepo(tmp: string): Promise<{ dir: string; gen: Gen }> {
  const dir = path.join(CACHE, `${GEN_VERSION}.git`);
  const meta = path.join(CACHE, `${GEN_VERSION}.json`);
  try {
    const gen = JSON.parse(readFileSync(meta, "utf8")) as Gen;
    info(`large repo: cached at ${dir}`);
    return { dir, gen };
  } catch {}
  // Generated inside this run's temp dir, so an interrupted generation goes with it.
  const work = path.join(tmp, "large-gen.git");
  info(
    `large repo: generating once into ${dir} (gc --aggressive takes minutes)`,
  );
  const gen = await generateLarge(work);
  mkdirSync(CACHE, { recursive: true });
  rmSync(dir, { recursive: true, force: true });
  try {
    renameSync(work, dir);
  } catch {
    cpSync(work, dir, { recursive: true }); // another filesystem
  }
  writeFileSync(meta, JSON.stringify(gen));
  return { dir, gen };
}

async function generateLarge(dir: string): Promise<Gen> {
  const t0 = performance.now();
  const COMMITS = 3000,
    TEXTS = 2000,
    BINS = 40,
    BIN_SIZE = 256 * 1024,
    BIN_EVERY = 3,
    EDITS = 8;
  const rnd = xorshift(0x2545f491);
  const vocab = Array.from({ length: 3000 }, () => {
    let w = "";
    for (let k = 0, n = 3 + (rnd() % 8); k < n; k++)
      w += String.fromCharCode(97 + (rnd() % 26));
    return w;
  });
  const line = () =>
    Array.from(
      { length: 5 + (rnd() % 10) },
      () => vocab[rnd() % vocab.length],
    ).join(" ");
  const randomBuf = (n: number) => {
    const b = Buffer.alloc(n);
    for (let o = 0; o + 4 <= n; o += 4) b.writeUInt32LE(rnd(), o);
    return b;
  };
  await gitOk(["init", "-q", "--bare", dir]);
  await gitOk(["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: dir });
  const fi = spawn("git", ["fast-import", "--quiet", "--done"], {
    cwd: dir,
    env: GIT_ENV,
    stdio: ["pipe", "ignore", "pipe"],
  });
  let err = "";
  fi.stderr.on("data", (d) => (err += d));
  const exited = new Promise<number | null>((resolve) =>
    fi.on("exit", resolve),
  );
  const write = (b: string | Buffer) =>
    fi.stdin.write(b)
      ? undefined
      : new Promise<void>((r) => fi.stdin.once("drain", r));
  const texts = Array.from({ length: TEXTS }, () =>
    Array.from({ length: 40 + (rnd() % 120) }, line),
  );
  const tpath = (i: number) =>
    `src/m${String(i % 50).padStart(2, "0")}/f${String(i).padStart(4, "0")}.txt`;
  const bpath = (i: number) => `assets/b${String(i).padStart(2, "0")}.bin`;
  let when = 1_700_000_000;
  for (let c = 0; c < COMMITS; c++) {
    const files: [string, Buffer][] = [];
    if (c === 0) {
      for (const [i, t] of texts.entries())
        files.push([tpath(i), Buffer.from(`${t.join("\n")}\n`)]);
      for (let i = 0; i < BINS; i++)
        files.push([bpath(i), randomBuf(BIN_SIZE)]);
    } else {
      for (let k = 0; k < EDITS; k++) {
        const i = rnd() % TEXTS;
        const t = texts[i];
        if (t === undefined) throw new Error(`no text file ${i} of ${TEXTS}`);
        const j = rnd() % t.length;
        if (rnd() % 3 === 0) t.splice(j, 0, line());
        else t[j] = line();
        files.push([tpath(i), Buffer.from(`${t.join("\n")}\n`)]);
      }
      if (c % BIN_EVERY === 0)
        files.push([bpath(rnd() % BINS), randomBuf(BIN_SIZE)]);
    }
    const msg = `commit ${c}\n`;
    when += 60;
    await write(
      `commit refs/heads/main\ncommitter Gen <gen@example.invalid> ${when} +0000\ndata ${Buffer.byteLength(msg)}\n${msg}`,
    );
    for (const [f, data] of files) {
      await write(`M 100644 inline ${f}\ndata ${data.length}\n`);
      await write(data);
      await write("\n");
    }
    await write("\n");
  }
  fi.stdin.end("done\n");
  const code = await exited;
  if (code !== 0)
    throw new Error(`git fast-import exited ${code}: ${oneLine(err)}`);
  await gitOk(["gc", "-q", "--aggressive", "--prune=now"], {
    cwd: dir,
    timeout: LONG,
  });
  const packs = readdirSync(path.join(dir, "objects", "pack")).filter((f) =>
    f.endsWith(".pack"),
  );
  const bytes = packs.reduce(
    (a, f) => a + statSync(path.join(dir, "objects", "pack", f)).size,
    0,
  );
  const objects = Number(
    /in-pack: (\d+)/.exec(
      await gitOk(["count-objects", "-v"], { cwd: dir }),
    )?.[1] ?? 0,
  );
  const gen = {
    commits: COMMITS,
    objects,
    bytes,
    mb: bytes / 1048576,
    head: await rev(dir, "refs/heads/main"),
  };
  info(
    `generated ${gen.commits} commits, ${gen.objects} objects, ${gen.mb.toFixed(1)} MiB pack in ${((performance.now() - t0) / 1000).toFixed(1)} s`,
  );
  return gen;
}

// Imports (docs/using/repositories.md, "Large pushes"): the large repository as a bundle, uploaded in
// parts of at most partSize through the API, then completed; clone and fsck the result.
async function importPhase(S: State, tmp: string) {
  if (SKIP_LARGE) {
    info("import skipped (BATTERY_SKIP_LARGE=1)");
    return;
  }
  const { src, gen } = need(S.large, "generated large repo");
  const w = need(S.agents.writer, "writer agent");
  const auth = { authorization: `Bearer ${w.token}` };
  let repo: Repo | undefined;
  await check("import: create repo", async () => {
    repo = await createRepo("imported", { writers: [w.name], readers: [] });
  });
  const bundle = path.join(tmp, "large.bundle");
  await check(
    `import: upload a ${gen.mb.toFixed(0)} MB bundle in parts and complete it (timed)`,
    async () => {
      // The bundle carries refs/heads/main; the import creates it from the bundle's refs.
      await gitOk(["update-ref", "refs/heads/main", "HEAD"], { cwd: src });
      await gitOk(["bundle", "create", bundle, "refs/heads/main"], {
        cwd: src,
        timeout: LONG,
      });
      const data = readFileSync(bundle);
      const t0 = performance.now();
      const api = `${BASE}/api/repos/${need(repo, "repo").name}/imports`;
      const start = await fetch(api, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ size: data.length }),
      });
      if (start.status !== 201)
        throw new Error(
          `start: HTTP ${start.status} ${oneLine(await start.text())}`,
        );
      const { id, partSize } = (await start.json()) as {
        id: string;
        partSize: number;
      };
      const parts: unknown[] = [];
      for (let n = 1, at = 0; at < data.length; n++, at += partSize) {
        const r = await fetch(`${api}/${id}/parts/${n}`, {
          method: "PUT",
          headers: auth,
          body: data.subarray(at, at + partSize),
        });
        if (!r.ok)
          throw new Error(
            `part ${n}: HTTP ${r.status} ${oneLine(await r.text())}`,
          );
        parts.push(await r.json());
      }
      const uploaded = (performance.now() - t0) / 1000;
      const done = await fetch(`${api}/${id}/complete`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ parts }),
      });
      const out = await done.text();
      expect(done.ok, `complete: HTTP ${done.status} ${oneLine(out)}`);
      const s = (performance.now() - t0) / 1000;
      timing(
        `import: ${parts.length} parts, ${s.toFixed(1)} s, ${(gen.mb / s).toFixed(1)} MB/s (upload ${uploaded.toFixed(1)} s, complete ${(s - uploaded).toFixed(1)} s)`,
      );
    },
  );
  await check(
    "import: the log attributes the import to the agent",
    async () => {
      expectJson(
        normLog(await getLog(need(repo, "repo").name)),
        [[w.name, "refs/heads/main", Z, gen.head]],
        "log",
      );
    },
  );
  const clone = path.join(tmp, "imported-clone");
  await check("import: clone the imported repo and fsck it", async () => {
    await gitOk(["clone", "-q", authUrl(repo!.url, w.name, w.token), clone], {
      timeout: LONG,
    });
    await gitOk(["fsck", "--full"], { cwd: clone, timeout: LONG });
    expectEq(await rev(clone, "origin/main"), gen.head, "commit");
  });
}

async function largePhase(S: State, tmp: string) {
  if (SKIP_LARGE) {
    info("large repo skipped (BATTERY_SKIP_LARGE=1)");
    return;
  }
  const repo = need(S.repos.large, "large repo");
  const w = need(S.agents.writer, "writer agent");
  const wUrl = authUrl(repo.url, w.name, w.token);
  const src = path.join(tmp, "large", "src");
  const clone = path.join(tmp, "large", "clone");
  const made = need(
    await check(
      "large: the owner-shaped repo (3,000 commits, deep deltas), generated once and cached",
      () => largeRepo(tmp),
    ),
    "generated repo",
  );
  const { gen } = made;
  // As the outside battery does: a bare clone of the cached repo, made before the clock starts.
  await gitOk(["clone", "-q", "--bare", made.dir, src], { timeout: LONG });
  S.large = { src, gen };
  const mb = gen.mb.toFixed(0);
  if (STRICT) {
    info(
      "single large push skipped (strict: over the 100 MB request cap); see the import phase",
    );
    return;
  }

  await check(
    `large: push ${mb} MiB, ${gen.commits} commits, ${gen.objects} objects (timed)`,
    async () => {
      const t0 = performance.now();
      await gitOk(["push", "-q", wUrl, "main"], { cwd: src, timeout: LONG });
      const s = (performance.now() - t0) / 1000;
      timing(`large push: ${s.toFixed(1)} s, ${(gen.mb / s).toFixed(1)} MiB/s`);
    },
  );

  await check("large: log has one attributed ref update for main", async () => {
    expectJson(
      normLog(await getLog(repo.name)),
      [[w.name, "refs/heads/main", Z, gen.head]],
      "log",
    );
  });

  await check(`large: full clone of ${mb} MB (timed)`, async () => {
    const t0 = performance.now();
    await gitOk(["clone", "-q", wUrl, clone], { timeout: LONG });
    const s = (performance.now() - t0) / 1000;
    timing(`large clone: ${s.toFixed(1)} s, ${(gen.mb / s).toFixed(1)} MB/s`);
  });

  await check("large: git fsck the clone", () =>
    gitOk(["fsck", "--full"], { cwd: clone, timeout: LONG }),
  );

  await check("large: clone matches the pushed commit and tree", async () => {
    expectEq(await rev(clone, "origin/main"), gen.head, "commit");
    expectEq(
      await rev(clone, "origin/main^{tree}"),
      await rev(src, "HEAD^{tree}"),
      "tree",
    );
  });
}

// ---------------------------------------------------------------- main

// This run's temp dir, removed on every exit path (success, failure, SIGINT, SIGTERM, SIGHUP,
// a crash) unless BATTERY_KEEP=1. Its path is printed first, so a leftover can be removed by
// its recorded path, never by a glob that could catch another run's live dir.
let TMP: string | undefined;
function removeTmp() {
  if (TMP === undefined || KEEP) return;
  const t = TMP;
  TMP = undefined;
  try {
    rmSync(t, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    console.error(`could not remove ${t}: ${(e as Error).message}`);
  }
}
process.on("exit", removeTmp);

// ---------------------------------------------------------------- large-phase lock
//
// A ref on the githost remote, created atomically: `git push --force-with-lease=<ref>:` is
// refused if the ref exists. The lock is a commit (empty tree) whose message names the holder
// and the start time. A lock older than LOCK_STALE_MS is broken with a compare-and-swap on the
// stale holder's commit. Release deletes the ref only if it is still ours, on every exit path
// (the finally around the phases, signals, and process exit).

let LOCK: { remote: string; sha: string } | null = null; // { remote, sha } while held
const when = (ms: number) =>
  Number.isFinite(ms) ? new Date(ms).toISOString() : "unknown";
const lockGit = (args: string[]) =>
  execFileSync("git", args, {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** The lock's remote, or "" for no lock. */
function lockRemote(): string {
  if (process.env.BATTERY_LOCK === "0") return "";
  if (env("BATTERY_LOCK_REMOTE") !== "") return env("BATTERY_LOCK_REMOTE");
  try {
    return lockGit(["remote", "get-url", "origin"]);
  } catch {
    return "";
  }
}

async function acquireLargeLock() {
  const remote = lockRemote();
  if (remote === "") {
    info("large-phase lock: none (BATTERY_LOCK=0, or no githost remote)");
    return;
  }
  const holder = `${REPO_ROOT} pid ${process.pid}`;
  const tree = lockGit(["hash-object", "-t", "tree", "-w", "/dev/null"]);
  let waiting = 0;
  for (;;) {
    const start = new Date().toISOString();
    const sha = lockGit([
      "commit-tree",
      tree,
      "-m",
      `battery-large lock\n\nholder: ${holder}\nstart: ${start}\n`,
    ]);
    try {
      lockGit([
        "push",
        "-q",
        `--force-with-lease=${LOCK_REF}:`,
        remote,
        `${sha}:${LOCK_REF}`,
      ]);
      LOCK = { remote, sha };
      info(
        `large-phase lock: taken (${LOCK_REF} on ${remote}${waiting > 0 ? `, after ${Math.round(waiting / 1000)} s` : ""})`,
      );
      return;
    } catch {}
    // Held: read the holder's commit.
    let cur = "";
    let msg = "";
    try {
      cur = lockGit(["ls-remote", remote, LOCK_REF]).split(/\s/)[0] ?? "";
      if (cur !== "") {
        lockGit(["fetch", "-q", remote, LOCK_REF]);
        msg = lockGit(["log", "-1", "--format=%B", cur]);
      }
    } catch {}
    if (cur === "") continue; // released meanwhile
    const since = Date.parse(/^start: (.+)$/m.exec(msg)?.[1] ?? "");
    const who = /^holder: (.+)$/m.exec(msg)?.[1] ?? "unknown";
    if (!Number.isFinite(since) || Date.now() - since > LOCK_STALE_MS) {
      try {
        lockGit([
          "push",
          "-q",
          `--force-with-lease=${LOCK_REF}:${cur}`,
          remote,
          `${sha}:${LOCK_REF}`,
        ]);
        LOCK = { remote, sha };
        info(
          `large-phase lock: broke a stale lock (${who}, since ${when(since)}) and took it`,
        );
        return;
      } catch {
        continue; // someone else broke or released it first
      }
    }
    if (waiting % 60_000 === 0)
      info(`large-phase lock: waiting for ${who} (since ${when(since)})`);
    await new Promise((r) => setTimeout(r, 15_000));
    waiting += 15_000;
  }
}

function releaseLargeLock() {
  if (LOCK === null) return;
  const { remote, sha } = LOCK;
  LOCK = null;
  try {
    lockGit([
      "push",
      "-q",
      `--force-with-lease=${LOCK_REF}:${sha}`,
      remote,
      `:${LOCK_REF}`,
    ]);
    info("large-phase lock: released");
  } catch (e) {
    console.error(
      `large-phase lock: could not release (${oneLine((e as ExecError).stderr ?? (e as Error).message)}); it goes stale in 30 min`,
    );
  }
}
process.on("exit", releaseLargeLock);

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), "battery-"));
  TMP = tmp;
  info(`temp dir ${tmp}${KEEP ? " (kept: BATTERY_KEEP=1)" : ""}`);
  const home = path.join(tmp, "home");
  mkdirSync(home);
  writeFileSync(path.join(home, "gitconfig"), "");
  // A clean environment: no user config, no system config, no prompts. The one exception is how
  // this machine reaches the network: a caller behind a proxy (a sandbox) keeps its proxy, and
  // the git config it passes on the command line (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT and
  // its pairs: the proxy's login), or a deployed host can't be reached at all. Loopback stays
  // direct.
  const PASSED =
    /^(https?_proxy|all_proxy|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_(KEY|VALUE)_\d+)$/i;
  const network = Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] => PASSED.test(e[0]) && e[1] !== undefined,
    ),
  );
  const noProxy = ["127.0.0.1", "localhost", env("NO_PROXY")]
    .filter((v) => v !== "")
    .join(",");
  GIT_ENV = {
    ...network,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "battery",
    GIT_AUTHOR_EMAIL: "battery@localhost.invalid",
    GIT_COMMITTER_NAME: "battery",
    GIT_COMMITTER_EMAIL: "battery@localhost.invalid",
    LC_ALL: "C",
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    ...(env("TMPDIR") !== "" ? { TMPDIR: env("TMPDIR") } : {}),
  };

  const S: State = { agents: {}, conc: [], repos: {}, mainShas: null };
  try {
    if (SERVE) {
      const logPath = path.join(tmp, "serve.log");
      // A client may start as soon as the port accepts connections, before "ready" (the owner's
      // battery does): a request sent then must wait and succeed, not fail.
      let readySeen = false;
      let spawned!: () => void;
      const early = earlyRequest(
        () => readySeen,
        new Promise<void>((r) => (spawned = r)),
      );
      await check(`serve: pnpm ${SERVE_SCRIPT} prints ready`, async () => {
        SERVER = await startServer(logPath, spawned);
        readySeen = true;
      });
      if (SERVER !== null) {
        await check(
          "serve: a request sent as soon as the port opens, before ready, succeeds",
          async () => {
            const r = await early;
            if (!r.beforeReady)
              throw new Error("the port opened only at ready; nothing to test");
            if (r.status !== (REAL ? 200 : 201))
              throw new Error(
                `${EARLY_PATH} sent before ready: ${r.status} ${r.body.slice(0, 200)}`,
              );
          },
        );
      }
      if (SERVER === null) {
        // Nothing else may run: whatever holds the port isn't the host under test, and a
        // stale server could pass checks for it. The log goes with the temp dir, so show it.
        let tail = "";
        try {
          tail = readFileSync(logPath, "utf8")
            .trimEnd()
            .split("\n")
            .slice(-20)
            .join("\n");
        } catch {}
        console.log(`--- last lines of serve.log ---\n${tail}\n---`);
        throw new Error(
          `${SERVE_SCRIPT} did not start; no checks run against this port`,
        );
      }
      // Serve must stay up for the whole run: an early exit is a failure, whatever follows.
      SERVER.on("exit", (code, signal) => {
        if (!STOPPING)
          report(
            false,
            `serve: ${SERVE_SCRIPT} stays up for the whole run`,
            0,
            `exited early (code ${code}, signal ${signal})`,
          );
      });
    }
    await phase("setup", () => setup(S));
    await phase("writer", () => writerPhase(S, tmp));
    await phase("protocol, shallow, filter", () => cheapClonePhase(S, tmp));
    await phase("reader", () => readerPhase(S, tmp));
    await phase("refusals", () => refusalPhase(S, tmp));
    await phase("log", () => logPhase(S, tmp));
    await phase("concurrency", () => concurrencyPhase(S, tmp));
    await phase("duplicates", () => duplicatesPhase(S, tmp));
    await phase("many pushes", () => manyPushesPhase(S, tmp));
    if (!SKIP_LARGE) await acquireLargeLock();
    try {
      await phase("large", () => largePhase(S, tmp));
      await phase("import", () => importPhase(S, tmp));
    } finally {
      releaseLargeLock();
    }
  } finally {
    if (SERVER !== null) await stopServer(SERVER);
    // The mock IdP is an HTTP server in this process: left open, it keeps the run from exiting.
    await IDP?.close();
    // A failure keeps the serve log, which would otherwise go with the temp dir: what the host
    // said is often the only account of what went wrong.
    const serveLog = path.join(tmp, "serve.log");
    if (failed > 0 && !KEEP && existsSync(serveLog)) {
      const kept = path.join(tmpdir(), `battery-serve-${process.pid}.log`);
      copyFileSync(serveLog, kept);
      info(`kept the serve log: ${kept}`);
    }
    if (KEEP) info(`kept ${tmp}`);
    else removeTmp();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 && passed > 0 ? 0 : 1;
}

const sigs: [NodeJS.Signals, number][] = [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
];
for (const [sig, code] of sigs) {
  process.once(
    sig,
    () =>
      void (async () => {
        if (SERVER !== null) await stopServer(SERVER).catch(() => {});
        removeTmp();
        process.exit(code);
      })(),
  );
}

main().catch((e) => {
  console.error(errMsg(e));
  process.exitCode = 1;
});
