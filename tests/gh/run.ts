#!/usr/bin/env node
// The real GitHub CLI against githost (docs/api/gh.md, "gh"): a pinned gh release
// (tests/gh/fetch-gh.ts) drives the host as an agent, the way it would drive GitHub.
//
//   node tests/gh/run.ts --serve [--system] [--only api,repo,issue,pr,run] [--record]
//
// --system serves the split system (`pnpm serve:system`, every Worker in config/workers.ts) in
// place of the gateway (`pnpm acceptance:serve`), so the same checks measure the system before the
// switch.
//
// Transport: GH_HOST=github.localhost, with HTTP_PROXY/HTTPS_PROXY at the suite's own proxy
// (tests/gh/egress.ts), which passes the host's names on to serve and records anything else. gh sends
// REST to http://api.github.localhost/…, GraphQL to http://api.github.localhost/graphql, and git to
// http://github.localhost/<owner>/<repo>.git. scripts/gh-local.ts maps these to /api/v3,
// /api/graphql and the git paths. The gh binary is unmodified, with a clean HOME and config.
//
// The query catalog (tests/gh/catalog.json): every GraphQL operation gh sends is read from its
// GH_DEBUG=api trace, normalized (whitespace collapsed) and hashed. An operation that isn't in the
// catalog fails the gh call that sent it, and the run. `--record` adds unknown operations to
// the catalog instead (when moving the pin; review the diff). REST calls are recorded beside them,
// and checked the same way.
//
// Groups (one module each, tests/gh/cmd-<group>.ts): api, repo, issue, pr, run. Node built-ins only.
// Exit status 0 iff every check passes.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { servePort } from "../port.ts";
import { startEgress } from "./egress.ts";
import { ghPath, VERSION } from "./fetch-gh.ts";
import type {
  Agent,
  GhCall,
  GhCtx,
  GhOpts,
  GhResult,
  GhUser,
} from "./types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
// In this order; a group whose module isn't here yet is skipped.
const GROUPS = ["api", "repo", "issue", "pr", "run"].filter((g) =>
  existsSync(join(here, `cmd-${g}.ts`)),
);
const argOf = (k: string) => process.argv.find((a, i, all) => all[i - 1] === k);
const onlyArg = argOf("--only") ?? "";
const only = onlyArg !== "" ? onlyArg.split(",") : GROUPS;
const unknownGroups = only.filter((g) => !GROUPS.includes(g));
if (unknownGroups.length > 0) {
  console.error(
    `error: unknown group ${unknownGroups.join(", ")} (groups: ${GROUPS.join(", ")})`,
  );
  process.exit(2);
}
const RECORD = process.argv.includes("--record");
// What doesn't work yet, by name: these are skipped, and each skip is printed as PENDING with its
// reason, so nothing passes silently. `--pending` runs them anyway (for whoever is making them
// work). A group (`repo`) or a group's part (`api:graphql`). Remove an entry when it passes.
const PENDING = new Map<string, string>();
const RUN_PENDING = process.argv.includes("--pending");
/** Why `key` is pending, or "" when it isn't (or --pending runs it anyway). */
const pendingReason = (key: string): string =>
  RUN_PENDING ? "" : (PENDING.get(key) ?? "");
const SERVE = process.argv.includes("--serve");
const SYSTEM = process.argv.includes("--system");
// The system serves these and main's gateway doesn't: they run with --system.
if (!SYSTEM)
  PENDING.set(
    "issue:meta",
    "labels, assignees and milestones through GraphQL, and comment edits: the system serves them, main's gateway doesn't (--system runs them)",
  );
if (!SYSTEM)
  PENDING.set(
    "pr:meta",
    "reviewers, labels and assignees on create and edit, ready --undo, reopen and comment edits through GraphQL: the system serves them, main's gateway doesn't (--system runs them)",
  );

// Fetch (or find) the pinned gh before starting anything: it's the only step that may need the network.
let GH: string;
try {
  GH = ghPath();
} catch (e) {
  console.error(
    `FAIL gh ${VERSION} not cached and couldn't be fetched: run node tests/gh/fetch-gh.ts once with network (${String((e as Error).message).split("\n")[0]})`,
  );
  process.exit(1);
}

/** The environment variable `k`, or `fallback` where it's unset or empty. */
const envOr = (k: string, fallback: string): string => {
  const v = process.env[k] ?? "";
  return v !== "" ? v : fallback;
};
const PORT = SERVE ? await servePort() : Number(envOr("PORT", "8790"));
const TOKEN = envOr("ACCEPTANCE_TOKEN", `gh-test-${process.pid}`);
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), "githost-gh-"));
console.log(`scratch: ${tmp}`);
let serverPid: number | undefined;
process.on("exit", () => {
  if (serverPid !== undefined)
    try {
      process.kill(-serverPid, "SIGTERM");
    } catch {}
  rmSync(tmp, { recursive: true, force: true });
});
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.once(sig, () => process.exit(code));

// Every request the suite's proxy refused (another host, CONNECT): gh or git trying to reach beyond
// the host, through the proxy it was given (tests/gh/egress.ts). Any is a failure.
const egress = await startEgress(PORT, join(tmp, "egress-refused.log"));
process.on("exit", () => egress.close());

// ---- the catalog ----
const CATALOG = join(here, "catalog.json");
interface GraphqlOp {
  operation: string | null;
  sha256: string;
  commands: string[];
  query: string;
  variables: unknown;
}
interface RestOp {
  method: string;
  path: string;
  commands: string[];
}
const catalog = JSON.parse(readFileSync(CATALOG, "utf8")) as {
  graphql: GraphqlOp[];
  rest: RestOp[];
};
/** A GraphQL document as the catalog keys it: whitespace runs collapsed, then SHA-256. */
const normalize = (q: string) =>
  q
    .replace(/\s+/g, " ")
    .replace(/\s*([{}(),:!@$=])\s*/g, "$1")
    .trim();
const opHash = (q: string) =>
  createHash("sha256").update(normalize(q)).digest("hex").slice(0, 16);
const byHash = new Map(catalog.graphql.map((o) => [o.sha256, o] as const));
const restKey = (m: string, p: string) => `${m} ${p}`;
const restKnown = new Set(catalog.rest.map((r) => restKey(r.method, r.path)));
/** An operation gh sent that the catalog lacks. */
interface UnknownOp {
  command: string;
  kind: string;
  name?: string | null;
  method?: string;
  path?: string;
  sha256?: string | undefined;
}
const unknown: UnknownOp[] = []; // operations gh sent that the catalog lacks
const seen = { graphql: new Set<string>(), rest: new Set<string>() };

/** Parse gh's GH_DEBUG=api trace: REST requests and GraphQL operations, in order. */
function traceOf(stderr: string): GhCall[] {
  const calls: GhCall[] = [];
  const re =
    /^\* Request to (\S+)\n> (\w+) (\S+) HTTP\/1\.1\n[\s\S]*?(?=^\* Request took|^\* Request to |(?![\s\S]))/gm;
  for (const m of stderr.matchAll(re)) {
    const [block, url, method] = m;
    if (url === undefined || method === undefined)
      throw new Error(
        `gh trace: a request without its url or method: ${block}`,
      );
    const u = new URL(url);
    const [, query, variables] =
      /^GraphQL query:\n([\s\S]*?)\nGraphQL variables: (.*)$/m.exec(block) ??
      [];
    if (query !== undefined && variables !== undefined) {
      const name =
        /^\s*(?:query|mutation|subscription)\s+(\w+)/m.exec(query)?.[1] ?? null;
      calls.push({ kind: "graphql", url: u.href, name, query, variables });
    } else
      calls.push({
        kind: "rest",
        method,
        host: u.host,
        path: u.pathname,
        query: u.search,
      });
  }
  return calls;
}

/** A REST path as the catalog keys it: this run's names and numbers become placeholders. */
let subst: [string, string][] = [];
const template = (path: string) => {
  let p = path;
  for (const [from, to] of subst) p = p.split(from).join(to);
  return p
    .replace(/\/[0-9a-f]{40}(?=\/|$)/g, "/{sha}")
    .replace(/\/\d+(?=\/|$)/g, "/{n}");
};

function checkCatalog(calls: GhCall[], command: string) {
  const problems: string[] = [];
  for (const c of calls) {
    if (c.kind === "graphql") {
      const h = opHash(c.query);
      seen.graphql.add(h);
      if (byHash.has(h)) {
        const op = byHash.get(h)!;
        if (RECORD && !op.commands.includes(command)) op.commands.push(command);
        continue;
      }
      if (RECORD) {
        const op: GraphqlOp = {
          operation: c.name,
          sha256: h,
          commands: [command],
          query: c.query,
          variables: JSON.parse(c.variables !== "" ? c.variables : "{}"),
        };
        catalog.graphql.push(op);
        byHash.set(h, op);
        continue;
      }
      unknown.push({ command, ...c, sha256: h });
      problems.push(
        `GraphQL ${c.name ?? "(anonymous)"} ${h} is not in tests/gh/catalog.json`,
      );
    } else {
      // API calls: to api.github.localhost (gh-local maps them to /api/v3), or to a URL the
      // gateway built (Link, jobs_url: PUBLIC_ORIGIN/api/v3/…). git and the UI are not API calls.
      let path = c.path;
      if (c.host === `127.0.0.1:${PORT}` && path.startsWith("/api/v3/"))
        path = path.slice("/api/v3".length);
      else if (c.host !== "api.github.localhost") continue;
      const k = restKey(c.method, template(path));
      seen.rest.add(k);
      if (restKnown.has(k)) {
        const r = catalog.rest.find((x) => restKey(x.method, x.path) === k)!;
        if (RECORD && !r.commands.includes(command)) r.commands.push(command);
        continue;
      }
      if (RECORD) {
        catalog.rest.push({
          method: c.method,
          path: template(path),
          commands: [command],
        });
        restKnown.add(k);
        continue;
      }
      unknown.push({ command, ...c });
      problems.push(`REST ${k} is not in tests/gh/catalog.json`);
    }
  }
  return problems;
}

// ---- checks ----
let failures = 0;
async function check(name: string, fn: () => unknown) {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(
      `FAIL ${name}: ${String((e as Error).message)
        .split("\n")
        .slice(0, 400)
        .join("\n  ")}`,
    );
  }
}
const expect: (c: boolean, msg: string) => asserts c = (c, msg) => {
  if (!c) throw new Error(msg);
};
const eq = (a: unknown, b: unknown, what: string) =>
  expect(
    JSON.stringify(a) === JSON.stringify(b),
    `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
  );

async function admin<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  return await callAs(TOKEN, method, path, body);
}

/**
 * A call as the repository's administrator: on main's gateway the acceptance token, its built-in
 * site admin; on the split system `agent`, made one of the repository's admins (POST
 * /acceptance/repos's `admins`), since there the acceptance token is no caller of the REST API.
 */
async function repoAdmin<T = unknown>(
  agent: Agent,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  return await callAs(SYSTEM ? agent.token : TOKEN, method, path, body);
}

async function callAs<T>(
  token: string,
  method: string,
  path: string,
  body: unknown,
): Promise<T> {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text}`);
  return JSON.parse(text) as T;
}

// gh's environment is built from an allowlist: nothing of ours reaches it (proxies, git config,
// credentials, and the variables gh reads to detect an AI agent: CLAUDECODE, AI_AGENT, …, which
// add calls, internal/agents/detect.go). Telemetry is off: it would go to cafe.github.com, and
// HTTPS_PROXY at the suite's proxy refuses that anyway (CONNECT → 403).
const KEEP = [
  "PATH",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "USER",
  "LOGNAME",
  "SHELL",
];
function ghEnv(home: string, token: string) {
  const env: Record<string, string> = {};
  for (const k of KEEP)
    if (process.env[k] !== undefined) env[k] = process.env[k];
  return Object.assign(env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".state"),
    XDG_DATA_HOME: join(home, ".local/share"),
    GH_CONFIG_DIR: join(home, ".config/gh"),
    GH_HOST: "github.localhost",
    GH_TOKEN: token,
    // URLs the gateway builds (Link pagination, a run's jobs_url) use PUBLIC_ORIGIN,
    // http://127.0.0.1:$PORT, which gh reaches directly and counts as an enterprise host: it sends
    // GH_ENTERPRISE_TOKEN there. In production they are https://<GH_HOST>/api/v3/…, the same host.
    GH_ENTERPRISE_TOKEN: token,
    HTTP_PROXY: egress.url,
    http_proxy: egress.url,
    HTTPS_PROXY: egress.url,
    https_proxy: egress.url,
    NO_PROXY: "",
    no_proxy: "",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1",
    GH_PAGER: "cat",
    PAGER: "cat",
    NO_COLOR: "1",
    CLICOLOR: "0",
    GH_DEBUG: "api",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GH_EDITOR: "true",
    GH_TELEMETRY: "false",
    DO_NOT_TRACK: "1",
    TZ: "UTC",
  });
}

/** A gh user: its own HOME, gh config, and a git credential for http://github.localhost. */
function ghUser(agent: Agent): GhUser {
  const home = join(tmp, `home-${agent.name}`);
  mkdirSync(join(home, ".config/gh"), { recursive: true });
  // gh's own git credential helper serves only https hosts, and for `gh repo clone` gh clears
  // every other helper for the host (`-c credential.http://github.localhost.helper=`). So on this
  // http path git gets the agent's name and token from GIT_ASKPASS, which git asks before giving
  // up (GIT_TERMINAL_PROMPT=0) and gh leaves alone (docs/api/gh.md "gh").
  writeFileSync(
    join(home, ".gitconfig"),
    `[user]\n\tname = ${agent.name}\n\temail = ${agent.name}@users.noreply.github.localhost\n[init]\n\tdefaultBranch = main\n`,
  );
  const askpass = join(home, "git-askpass.sh");
  const q = (v: string) => `'${String(v).replace(/'/g, "'\\''")}'`;
  writeFileSync(
    askpass,
    `#!/bin/sh\ncase "$1" in\n  Username*) printf '%s\\n' ${q(agent.name)} ;;\n  *) printf '%s\\n' ${q(agent.token)} ;;\nesac\n`,
    { mode: 0o700 },
  );
  const env = { ...ghEnv(home, agent.token), GIT_ASKPASS: askpass };
  /** Run gh; resolves {code, stdout, stderr, calls}. Throws if it sent an operation not in the catalog. */
  const gh = (args: string[], { cwd = tmp, input, ok = true }: GhOpts = {}) =>
    new Promise<GhResult>((resolve, reject) => {
      const child = execFile(
        GH,
        args,
        { cwd, env, maxBuffer: 64 << 20, timeout: 180_000 },
        (err, stdout, stderr) => {
          const code =
            err !== null ? (typeof err.code === "number" ? err.code : 1) : 0;
          const calls = traceOf(stderr);
          const command =
            args[0] === "api" ? "gh api" : `gh ${args.slice(0, 2).join(" ")}`;
          const problems = checkCatalog(calls, command);
          const r = { code, stdout, stderr, calls };
          const tail = () =>
            `\n--- stdout\n${stdout.slice(-1500)}\n--- stderr (tail)\n${stderr.slice(-20000)}`;
          if (problems.length > 0)
            return reject(
              new Error(
                `gh ${args.join(" ")}: ${problems.join("; ")}${tail()}`,
              ),
            );
          if (ok && code !== 0)
            return reject(
              new Error(`gh ${args.join(" ")} exited ${code}${tail()}`),
            );
          resolve(r);
        },
      );
      if (input !== undefined) child.stdin!.end(input);
      else child.stdin!.end();
    });
  const git = (args: string[], cwd?: string) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  return { agent, home, env, gh, git };
}

async function serve() {
  const log = createWriteStream(join(tmp, "serve.log"));
  const child = spawn("pnpm", [SYSTEM ? "serve:system" : "acceptance:serve"], {
    cwd: root,
    // The real runner runs this suite's jobs. A runner without a working sandbox refuses jobs
    // (docs/using/ci.md, Isolation); this suite checks gh against the Actions API, not the sandbox, and
    // its own workflows are trusted, so it opts in explicitly where no sandbox can start.
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  serverPid = child.pid;
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 600_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (c) =>
      log.end(() =>
        reject(
          new Error(
            `serve exited ${c}:\n${readFileSync(join(tmp, "serve.log"), "utf8").split("\n").slice(-40).join("\n")}`,
          ),
        ),
      ),
    );
  });
}

if (SERVE) await serve();
const R = `gh${Date.now().toString(36)}`;
async function mkAgent(name: string): Promise<Agent> {
  const made: unknown = await admin("POST", "/acceptance/agents", {
    name: `${name}-${R}`,
  });
  // GraphQL's viewer, which main's gateway and the system both answer.
  const r = await fetch(BASE + "/api/graphql", {
    method: "POST",
    headers: {
      authorization: `Bearer ${made !== null && typeof made === "object" && "token" in made ? String(made.token) : ""}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ query: "{ viewer { login } }" }),
  });
  const answer: unknown = JSON.parse(await r.text());
  const data: unknown =
    answer !== null && typeof answer === "object" && "data" in answer
      ? answer.data
      : null;
  const user: unknown =
    data !== null && typeof data === "object" && "viewer" in data
      ? data.viewer
      : null;
  if (
    made === null ||
    typeof made !== "object" ||
    !("name" in made) ||
    typeof made.name !== "string" ||
    !("token" in made) ||
    typeof made.token !== "string" ||
    user === null ||
    typeof user !== "object" ||
    !("login" in user) ||
    typeof user.login !== "string"
  )
    throw new Error(`no agent ${name}: ${JSON.stringify([made, user])}`);
  return { name: made.name, token: made.token, login: user.login };
}
subst = [[R, "{R}"]];
let pendings = 0;
/** check(), unless `key` is pending: then it's reported as PENDING and not run. */
async function checkUnlessPending(
  key: string,
  name: string,
  fn: () => unknown,
) {
  const why = pendingReason(key);
  if (why === "") return check(name, fn);
  pendings++;
  console.log(`PENDING ${name}: ${why}`);
}
const ctx: GhCtx = {
  R,
  BASE,
  SYSTEM,
  PORT,
  GH_VERSION: VERSION,
  tmp,
  admin,
  repoAdmin,
  mkAgent,
  ghUser,
  check,
  checkUnlessPending,
  expect,
  eq,
  root,
};
console.log(`gh ${VERSION} at ${GH}; host ${BASE}`);
await check(`gh is the pinned release (${VERSION})`, async () => {
  const v = execFileSync(GH, ["--version"], { encoding: "utf8" });
  expect(v.startsWith(`gh version ${VERSION} `), v);
});
await check(
  "the suite's proxy records what it refuses (so the egress checks below can see it)",
  async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: Number(new URL(egress.url).port),
        method: "CONNECT",
        path: "egress-probe.invalid:443",
        agent: false,
      });
      req.on(
        "connect",
        (res, socket) => (socket.destroy(), resolve(res.statusCode)),
      );
      req.on("response", (res) => resolve(res.statusCode));
      req.on("error", reject);
      req.end();
    });
    eq(status, 403, "CONNECT");
    eq(egress.refused(), ["CONNECT egress-probe.invalid:443"], "refused log");
    egress.clear();
  },
);
for (const g of GROUPS.filter((g) => only.includes(g))) {
  if (pendingReason(g) !== "") {
    pendings++;
    console.log(`PENDING group ${g}: ${pendingReason(g)}`);
    continue;
  }
  const t = Date.now();
  const mod = (await import(join(here, `cmd-${g}.ts`))) as {
    default: (ctx: GhCtx) => Promise<void>;
  };
  // A group's setup (outside its checks) failing fails the group, not the run.
  await check(`group ${g}`, () => mod.default(ctx));
  await check(
    `group ${g}: nothing tried to reach beyond the host (no request refused by the proxy)`,
    async () => {
      const seenNow = egress.refused();
      expect(seenNow.length === 0, `refused: ${seenNow.join("; ")}`);
    },
  );
  console.log(`INFO group ${g}: ${Date.now() - t} ms`);
}
await check("every operation gh sent is in the query catalog", async () => {
  expect(
    unknown.length === 0,
    unknown
      .map(
        (u) =>
          `${u.command}: ${u.kind} ${u.name ?? `${u.method} ${u.path}`}${u.sha256 !== undefined ? ` ${u.sha256}` : ""}`,
      )
      .join("\n"),
  );
});
if (RECORD) {
  writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + "\n");
  console.log(
    `recorded: catalog now has ${catalog.graphql.length} GraphQL operations and ${catalog.rest.length} REST calls`,
  );
}
console.log(
  `INFO operations seen: ${seen.graphql.size} GraphQL, ${seen.rest.size} REST`,
);
if (pendings > 0)
  console.log(
    `INFO ${pendings} pending (not run): see PENDING in tests/gh/run.ts`,
  );
console.log(failures > 0 ? `${failures} failed` : "all passed");
process.exit(failures > 0 ? 1 : 0);
