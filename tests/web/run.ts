#!/usr/bin/env node
// End to end through the web UI against the real host: seed with the API and real git, then
// sign in, read every page, and comment, reject, approve and merge through the UI's own forms,
// checking the results through the API. Every page must be axe-clean (jsdom; WCAG 2.2 A/AA).
//   [PORT=<port>] node tests/web/run.ts --serve   (starts the system on PORT, or a free port)
//   PORT=8795 ACCEPTANCE_TOKEN=t ADMIN_CLAIM=c node tests/web/run.ts   (against a system already
//   running with that claim code and the mock IdP's AUTH_OIDC_* that claimIdp prints)
// The host is the split system (`pnpm serve:system`, every Worker in config/workers.ts), seeded
// through its own API: ada is the instance's first site administrator, claimed through sign-in as
// an operator claims it (tests/signin/claim.ts); the agents and repositories come from the
// acceptance interface.
import { Courier, port } from "../../plugins/githost/hooks/register.ts";
import { session } from "../../plugins/githost/test/live.ts";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import type * as Playwright from "playwright-core";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { type FakeJob, startFakeRunner } from "./fake-runner.ts";
import { UNTHROTTLED } from "../api/unthrottle.ts";
import { servePort } from "../port.ts";
import { budgetRecorder, CEILINGS, HEADER, pageRoutes } from "./budget.ts";
import { listenPushService } from "../push/service.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

/** The environment variable `k`, or `fallback` where it's unset or empty. */
const envOr = (k: string, fallback: string): string => {
  const v = process.env[k] ?? "";
  return v !== "" ? v : fallback;
};
// --serve: PORT if given (and free), else a free port; without --serve, the host already at PORT.
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(envOr("PORT", "8795"));
const TOKEN = envOr("ACCEPTANCE_TOKEN", "web-test-token");
const BASE = `http://127.0.0.1:${PORT}`;
/** The setup's claim code: ada claims the instance with it (ADMIN_CLAIM). */
const CLAIM = envOr("ADMIN_CLAIM", randomBytes(32).toString("base64url"));
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(join(tmpdir(), "githost-web-"));
// Removed on every exit path (success, failure, SIGINT, SIGTERM, SIGHUP); the path is printed so
// cleanup goes by recorded path, never by glob. A failed run keeps its serve log first.
console.log(`INFO temp dir ${tmp}`);
process.on("exit", (code) => {
  if (code !== 0) keepServeLog();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

/**
 * A failed run's serve log, kept where the temp dir's removal can't take it (WEB_SERVE_LOG, or
 * .web-logs/ in the checkout), and the lines that explain a refused push printed here, so a CI log
 * that can't be opened afterwards still says them. An intermittent failure is caught only by the
 * run it happens in: the engine's `receive <repo>: missing object <id>: not among the pack's N
 * objects, nor in M of K listed packs` decides whether the pack or its indexing lost the object.
 */
function keepServeLog(): void {
  let text: string;
  try {
    text = readFileSync(join(tmp, "serve.log"), "utf8");
  } catch {
    return;
  }
  const kept = envOr(
    "WEB_SERVE_LOG",
    join(
      root,
      ".web-logs",
      `serve-${new Date().toISOString().replace(/[:.]/g, "-")}.log`,
    ),
  );
  try {
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, text);
    console.log(`INFO serve log kept at ${kept}`);
  } catch (e) {
    console.log(
      `INFO serve log not kept: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const telling = text
    .split("\n")
    .filter((l) => /missing object|panicked|Uncaught/.test(l))
    .slice(-40);
  if (telling.length > 0)
    console.log(`INFO from the serve log:\n${telling.join("\n")}`);
}
const exits: [NodeJS.Signals, number][] = [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
];
for (const [sig, code] of exits) process.once(sig, () => process.exit(code));
const require = createRequire(join(root, "apps/web/package.json"));
/** The slice of jsdom and axe-core this test drives. */
interface AxeResults {
  violations: { id: string; help: string; nodes: { target: string[] }[] }[];
}
interface JsdomWindow {
  document: {
    querySelectorAll(selector: string): {
      forEach(f: (d: { open: boolean }) => void): void;
    };
  };
  eval(source: string): void;
  axe: { run(context: unknown, options: unknown): Promise<AxeResults> };
  close(): void;
}
const { JSDOM, VirtualConsole } = require("jsdom") as {
  JSDOM: new (html: string, options: object) => { window: JsdomWindow };
  VirtualConsole: new () => object;
};
const budget = budgetRecorder(join(root, "apps/web/src/pages"));
const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
let failures = 0;

// WEB_ONLY=a,b: run only the checks whose name contains one of these (a change's own checks, when
// the whole suite won't finish in the time there is). Unset: every check.
const only = (process.env.WEB_ONLY ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s !== "");
// WEB_FOR=page,page: the page files a change reaches (scripts/gate.ts), as apps/web/src/pages names them; run
// the checks tests/web/pages.json says request them. A page the map doesn't have runs every check.
const forPages = (process.env.WEB_FOR ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s !== "");
const pageChecks = ((): Set<string> | undefined => {
  if (forPages.length === 0) return undefined;
  const map = JSON.parse(
    readFileSync(join(root, "tests/web/pages.json"), "utf8"),
  ) as Record<string, string[]>;
  const unmapped = forPages.filter((p) => map[p] === undefined);
  if (unmapped.length > 0) {
    console.log(
      `WEB_FOR: tests/web/pages.json has no checks for ${unmapped.join(", ")}: every check runs`,
    );
    return undefined;
  }
  const names = new Set(forPages.flatMap((p) => map[p] ?? []));
  console.log(
    `WEB_FOR: ${String(names.size)} checks request ${forPages.join(", ")}`,
  );
  return names;
})();
/** Whether only some checks run, so one may not have done what a later one counts on. */
const filtered = only.length > 0 || pageChecks !== undefined;
/**
 * Setup some checks share, made by whichever of them runs first, so that each can run alone
 * (WEB_ONLY, WEB_FOR) and a whole run makes it once. If it fails, every check that needs it fails
 * with its error.
 */
function once(make: () => Promise<void>): () => Promise<void> {
  let made: Promise<void> | undefined;
  return () => (made ??= make());
}
/** Whether the check named `name` runs. */
function selected(name: string): boolean {
  if (only.length > 0 && !only.some((s) => name.includes(s))) return false;
  return pageChecks === undefined || pageChecks.has(name);
}
/** Whether any check whose name starts with `prefix` (and goes on with what isn't known yet) runs. */
function selectsSome(prefix: string): boolean {
  if (
    only.length > 0 &&
    !only.some((s) => prefix.includes(s) || s.startsWith(prefix))
  )
    return false;
  return (
    pageChecks === undefined ||
    [...pageChecks].some((n) => n.startsWith(prefix))
  );
}
async function check(name: string, fn: () => void | Promise<void>) {
  if (!selected(name)) return;
  const t = Date.now();
  budget.checking(name);
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  } finally {
    budget.checking("");
  }
}
/** Whether a page shows `text`, in its markup or as read: a name set as code inside a sentence still reads as the sentence. */
function shows(html: string, text: string): boolean {
  return html.includes(text) || html.replace(/<[^>]+>/g, "").includes(text);
}
function expect(c: boolean, msg: string): asserts c {
  if (!c) throw new Error(msg);
}
/** `v`, which the test needs to be there (a list's first item, a regex capture, a map's entry): missing fails the check. */
function must<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`${what}: missing`);
  return v;
}

/**
 * This process's environment without the git config passed on the command line
 * (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT and its pairs). Git reads that config last, so a caller
 * that sets `credential.helper=` there (githostd's runner does, to put its own helper first) empties
 * every helper a test configures in its clone, and git, answered 401, has nobody to ask. Every git
 * call here is to the loopback host, which needs nothing from the caller's config.
 */
const SH_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => !/^GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/.test(k),
  ),
);
function sh(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
) {
  return new Promise<{ code: number | string; stdout: string; stderr: string }>(
    (resolve) =>
      execFile(
        cmd,
        args,
        { cwd, env: { ...SH_ENV, GIT_TERMINAL_PROMPT: "0", ...env } },
        (err, stdout, stderr) =>
          resolve({ code: err !== null ? (err.code ?? 1) : 0, stdout, stderr }),
      ),
  );
}
async function git(cwd: string, ...args: string[]) {
  const r = await sh("git", args, cwd, {
    GIT_AUTHOR_NAME: "Builder Bot",
    GIT_AUTHOR_EMAIL: "builder@agents.example",
    GIT_COMMITTER_NAME: "Builder Bot",
    GIT_COMMITTER_EMAIL: "builder@agents.example",
  });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
/**
 * Who api() calls as when no `auth` is given: the acceptance token for the acceptance interface
 * (it opens nothing else on the system), else the site administrator's own token once she has
 * claimed the instance (main took the acceptance token as an administrator's for everything).
 */
let adminBearer: string | undefined;
/** Set once keeper and ada are made: gives ada each new acceptance repository (api()). */
let onAcceptanceRepo: ((name: string) => Promise<void>) | undefined;
async function api<T = unknown>(
  method: string,
  path: string,
  {
    auth = path.startsWith("/acceptance/") || adminBearer === undefined
      ? `Bearer ${TOKEN}`
      : adminBearer,
    body,
  }: { auth?: string | undefined; body?: object | undefined } = {},
): Promise<T> {
  // An acceptance repository is private and grants only agents: keeper administers each one and
  // ada is invited to it (onAcceptanceRepo), as main's administrator read every repository.
  const made =
    method === "POST" && path === "/acceptance/repos" && body !== undefined
      ? body
      : undefined;
  if (made !== undefined && onAcceptanceRepo !== undefined) {
    const admins: unknown = Reflect.get(made, "admins");
    const named: string[] = Array.isArray(admins)
      ? admins.filter((a): a is string => typeof a === "string")
      : [];
    body = { ...made, admins: [...named, "keeper"] };
  }
  const res = await fetch(BASE + path, {
    method,
    headers: {
      authorization: auth,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${res.status} ${text}`);
  const name: unknown =
    made === undefined ? undefined : Reflect.get(made, "name");
  if (typeof name === "string" && onAcceptanceRepo !== undefined)
    await onAcceptanceRepo(name);
  return (text !== "" ? JSON.parse(text) : null) as T;
}

/** The agent token a page shows once (AgentsPanel's #agent-token), if it shows one. */
function shownToken(html: string): string | undefined {
  const m =
    /id="agent-token"[^>]*value="([^"]+)"|value="([^"]+)"[^>]*id="agent-token"/.exec(
      html,
    );
  return m?.[1] ?? m?.[2];
}

/** A file on an acceptance repository's default branch, read through the contents API, as text. */
async function blobOf(
  repo: string,
  path: string,
): Promise<{ content: string }> {
  const file = await api<{ content: string }>(
    "GET",
    `/api/v3/repos/acceptance/${repo}/contents/${path}`,
  );
  return { content: Buffer.from(file.content, "base64").toString("utf8") };
}

/** A page the browser client fetched: status, redirect target, cookie it set, body. */
interface Page {
  status: number;
  location: string | null;
  setCookie: string | null;
  /** How many calls the page made (tests/web/budget.ts). */
  calls: number;
  html: string;
}

/** How many browsers this run has made: each is a visitor at an address of its own. */
let visitors = 0;
/** A browser-ish client for the UI: keeps the session and bookmark cookies (and sends `also`, a
 * cookie of the caller's), posts forms with an Origin. Each is its own visitor, at an address of its
 * own (a /64 of the documentation range, as Cloudflare would name it): one machine runs the whole suite,
 * so one shared address would spend a stranger's 60 page views a minute for all of them. */
function browser(session = "", also = "") {
  const address = `2001:db8:${(0xa000 + ++visitors).toString(16)}::1`;
  let cookie = session !== "" ? `githost_session=${session}` : "";
  let bookmark = ""; // githost_bookmark: read-your-writes across a form post's redirect (apps/web lib/bookmark.ts)
  let flash = ""; // githost_flash: a form's outcome, stamped by its redirect (apps/web lib/flash.ts)
  const store = (res: Response) => {
    const c = res.headers.get("set-cookie") ?? "";
    const m = /githost_session=([^;]*)/.exec(c);
    if (m !== null) {
      const v = m[1] ?? "";
      cookie = v !== "" ? `githost_session=${v}` : "";
    }
    const bm = /githost_bookmark=([^;]*)/.exec(c);
    if (bm !== null) {
      const v = bm[1] ?? "";
      bookmark = v !== "" ? `githost_bookmark=${v}` : "";
    }
    const fl = /githost_flash=([^;]*)/.exec(c);
    if (fl !== null) {
      const v = fl[1] ?? "";
      flash = v !== "" ? `githost_flash=${v}` : "";
    }
  };
  const jar = () =>
    [cookie, bookmark, flash, also].filter((c) => c !== "").join("; ");
  return {
    get cookie() {
      return cookie;
    },
    /** Become `session`'s browser: a session its person signed in to, not one a token opened. */
    adopt(session: string) {
      cookie = `githost_session=${session}`;
    },
    get bookmark() {
      return bookmark;
    },
    async get(path: string): Promise<Page> {
      const res = await fetch(BASE + path, {
        headers: {
          "cf-connecting-ip": address,
          ...(jar() !== "" ? { cookie: jar() } : {}),
        },
        redirect: "manual",
      });
      budget.record("GET", path, res, cookie);
      store(res);
      return {
        status: res.status,
        location: res.headers.get("location"),
        setCookie: res.headers.get("set-cookie"),
        calls: Number(res.headers.get(HEADER)),
        html: await res.text(),
      };
    },
    /**
     * A form's post; FormData for one with files. `asPage`: sent as a person's browser sends a form,
     * whose words a refusal keeps (lib/kept-words.ts).
     */
    async post(
      path: string,
      /** Pairs, when a form names one field several times. */
      fields: Record<string, string> | [string, string][] | FormData,
      asPage = false,
    ): Promise<Page> {
      const res = await fetch(BASE + path, {
        method: "POST",
        body: fields instanceof FormData ? fields : new URLSearchParams(fields),
        headers: {
          origin: BASE,
          "cf-connecting-ip": address,
          // FormData's own names its boundary, so fetch sets it.
          ...(fields instanceof FormData
            ? {}
            : { "content-type": "application/x-www-form-urlencoded" }),
          ...(asPage ? { "sec-fetch-dest": "document" } : {}),
          ...(jar() !== "" ? { cookie: jar() } : {}),
        },
        redirect: "manual",
      });
      budget.record("POST", path, res, cookie);
      store(res);
      return {
        status: res.status,
        location: res.headers.get("location"),
        setCookie: res.headers.get("set-cookie"),
        calls: Number(res.headers.get(HEADER)),
        html: await res.text(),
      };
    },
    /** A raw body posted as a page's script sends one, such as a file the upload page streams ahead of its commit. */
    async send(path: string, body: Uint8Array): Promise<Page> {
      const res = await fetch(BASE + path, {
        method: "POST",
        body: new Uint8Array(body).buffer,
        headers: {
          origin: BASE,
          "cf-connecting-ip": address,
          "content-type": "application/octet-stream",
          ...(jar() !== "" ? { cookie: jar() } : {}),
        },
        redirect: "manual",
      });
      budget.record("POST", path, res, cookie);
      store(res);
      return {
        status: res.status,
        location: res.headers.get("location"),
        setCookie: res.headers.get("set-cookie"),
        calls: Number(res.headers.get(HEADER)),
        html: await res.text(),
      };
    },
  };
}

async function audit(path: string, html: string) {
  const dom = new JSDOM(html, {
    url: BASE + path,
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  const { window } = dom;
  window.document.querySelectorAll("details").forEach((d) => (d.open = true));
  window.eval(axeSource);
  const r = await window.axe.run(window.document, {
    runOnly: {
      type: "tag",
      values: [
        "wcag2a",
        "wcag2aa",
        "wcag21a",
        "wcag21aa",
        "wcag22aa",
        "best-practice",
      ],
    },
    rules: { "color-contrast": { enabled: false } },
  });
  window.close();
  return r.violations.map(
    (v) =>
      `${v.id}: ${v.help} (${v.nodes
        .map((n) => n.target.join(" "))
        .slice(0, 2)
        .join("; ")})`,
  );
}

async function serve() {
  const log = createWriteStream(join(tmp, "serve.log"));
  // CI's runner is played by the tests (the Actions pages) through a stand-in at RUNNER_URL.
  const child = spawn("pnpm", ["serve:system"], {
    cwd: root,
    env: {
      ...process.env,
      ...idp.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      ADMIN_CLAIM: CLAIM,
      RUNNER_URL: runner.url,
      // JobDomain knocks on the fake's door with this, as on the real runner's.
      RUNNER_SECRET: runner.secret,
      GITHOST_PUSH_ORIGINS: pushService.svc.origin,
      // Notifications without settling: the pages are read right after acting.
      GITHOST_NOTIFY_SETTLE: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.pipe(log);
  // Its last words, for a serve that dies before it's up: elsewhere nobody can open its log.
  let last = "";
  child.stderr.on("data", (d: Buffer) => {
    last = (last + d.toString()).slice(-4000);
  });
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
      reject(
        new Error(`serve exited ${c}; see ${join(tmp, "serve.log")}\n${last}`),
      ),
    );
  });
  return child;
}

/** An acceptance agent's login, as it signs in: the acceptance interface's agents are its own. */
const AGENT_LOGIN = (name: string): string => `acceptance-agents/${name}`;
/** A principal made through POST /api/principals or /acceptance/agents. */
interface Principal {
  name: string;
  token: string;
}
/** A pull request as the API answers it, as far as this test reads it. */
interface Pull {
  number: number;
  title: string;
  head: { sha: string; ref: string };
  base: { ref: string };
  user: { login: string };
  body: string;
  draft: boolean;
  merged: boolean;
  merged_by?: { login: string } | null;
  merge_commit_sha: string;
  review_state: string;
  merge_blockers?: { rule: string; reason: string }[];
}
/** A comment (issue or pull request review) as the API answers it. */
interface Comment {
  id: number;
  user: { login: string };
  body: string;
  in_reply_to_id?: number;
  path?: string;
  line?: number;
}
/** An issue as the API answers it. */
interface Issue {
  number: number;
  html_url: string;
  comments: number;
  labels: { name: string }[];
  assignees: { login: string }[];
  reactions: { eyes: number };
  state: string;
  state_reason: string | null;
}
/** A changed file of a pull request. */
interface ChangedFile {
  filename: string;
  patch?: string;
}
/** An item with the html_url the API gives it. */
interface HtmlUrl {
  html_url: string;
}
/** The pages the runs below read, each with the texts it must show. */
type PageChecks = [string, string[]][];
/** What page.evaluate() callbacks run against: the page's own globals (this tsconfig has no DOM lib). */
interface PageNode {
  tagName: string;
  id: string;
  className: string;
  textContent: string | null;
  parentElement: PageNode | null;
  type: string;
  matches(selector: string): boolean;
  closest(selector: string): PageNode | null;
  getAttribute(name: string): string | null;
  append(...nodes: PageNode[]): void;
  prepend(node: PageNode): void;
}
interface PageStyle {
  outlineStyle: string;
  outlineWidth: string;
  boxShadow: string;
  backgroundColor: string;
  color: string;
}
declare const document: {
  documentElement: { scrollWidth: number };
  activeElement: PageNode | null;
  body: PageNode;
  createElement(tag: string): PageNode;
  getElementById(id: string): PageNode | null;
  querySelector(selector: string): PageNode | null;
  getElementById(id: string): PageNode | null;
};
declare const axe: {
  run(context: unknown, options: unknown): Promise<AxeResults>;
};
declare const getComputedStyle: (el: PageNode) => PageStyle;
/** A run the tests play: its jobs that reached the runner, by their id in the file. */
interface CiRun {
  runId: number;
  jobIds: Record<string, number>;
}
interface CiSeed {
  done: CiRun;
  live: CiRun;
  main: string;
}
const runner = await startFakeRunner();
// Web Push's stand-in for the browser vendors' push services (tests/push/service.ts).
const pushService = await listenPushService();
// The instance's sign-in provider and the people who sign in through it: ada claims the instance
// with it, and each person principal() makes signs in by link.
const idp = await claimIdp(BASE, [
  "ada",
  "hale",
  "rex",
  "una",
  "rhea",
  "otto",
  "pj-lena",
]);
const child = process.argv.includes("--serve") ? await serve() : null;
// The cross-repository index (feeds, repo list, "Overview") is fed by queues after a write
// returns (MODEL.md §5): wait for it to catch up before reading pages built from it.
async function until<T>(
  f: () => Promise<T>,
  okf: (v: T) => boolean,
  what = "index",
): Promise<T> {
  const t = Date.now();
  for (;;) {
    let last: unknown;
    try {
      const v = await f();
      if (okf(v)) return v;
      last = v;
    } catch (e) {
      last = e instanceof Error ? e.message : e;
    }
    if (Date.now() - t > 15_000)
      throw new Error(
        `${what}: not caught up after 15 s; last saw ${String(JSON.stringify(last)).slice(0, 600)}`,
      );
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * A person or an agent, made the system's way (main's POST /api/principals is gone): a person by
 * ada, the site administrator (POST /api/v3/admin/users, then her one-time sign-in link, through
 * the IdP, and a full token from their own session; `admin` makes them a site administrator too); an agent by its owner, with the
 * owner's token (POST /api/v3/user/agents). Answers main's {name, token}.
 */
async function principal(
  /** The administrator's signed-in session: a sign-in link is never made on a token. */
  adminSession: string,
  p:
    | { kind: "user"; name: string; admin?: boolean | undefined }
    | { kind: "agent"; name: string; ownerToken: string },
): Promise<Principal> {
  if (p.kind === "agent") {
    const made = await api<{ login: string; token: string }>(
      "POST",
      "/api/v3/user/agents",
      { auth: `Bearer ${p.ownerToken}`, body: { name: p.name } },
    );
    return { name: made.login, token: made.token };
  }
  const asAdmin = `Bearer ${adminSession}`;
  await api("POST", "/api/v3/admin/users", {
    auth: asAdmin,
    body: { login: p.name },
  });
  // Only the account itself makes a full token: they sign in by the administrator's one-time link
  // through the IdP (tests/signin/claim.ts signInByLink), as an operator hands people in.
  const { url } = await api<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    {
      auth: asAdmin,
      body: { login: p.name },
    },
  );
  const { token } = await signInByLink(BASE, url, p.name, p.name);
  if (p.admin === true)
    await api("PUT", `/api/v3/users/${p.name}/site_admin`, { auth: asAdmin });
  return { name: p.name, token };
}

const stop = () => {
  runner.close();
  void pushService.close();
  void idp.close();
  if (child !== null)
    try {
      process.kill(-child.pid!, "SIGTERM");
    } catch {}
};

try {
  // ---- Seed: an admin human, two agents, a repo with history and two reviews on main.
  // ada claims the fresh instance as its first site administrator, and mints her own full token.
  const adaClaimed = await claimFirstAdminSession(BASE, CLAIM, "ada");
  const ada: Principal = { name: "ada", token: adaClaimed.token };
  adminBearer = `Bearer ${ada.token}`;
  // ada writes in bulk through the whole run (settings, orgs, agents, pages): on a quiet machine
  // that's more than 80 writes a minute, the secondary limit, and later checks were refused at
  // random. Lift ada's caps the sanctioned way (tests/api/unthrottle.ts); every other account
  // runs on the defaults, and tests/api/limits.ts exercises them.
  await api("PATCH", "/api/v3/admin/users/ada/rate_limit", {
    auth: `Bearer ${ada.token}`,
    body: { rate_limit: UNTHROTTLED },
  }).catch((e: Error) =>
    console.log(`INFO ada's rate limit not lifted: ${e.message}`),
  );
  const builder = await api<Principal>("POST", "/acceptance/agents", {
    body: { name: "builder" },
  });
  const critic = await api<Principal>("POST", "/acceptance/agents", {
    body: { name: "critic" },
  });
  // keeper administers the acceptance repositories (the acceptance interface grants agents only).
  const keeper = await api<Principal>("POST", "/acceptance/agents", {
    body: { name: "keeper" },
  });
  // keeper grants ada every repository a check makes (the subrequest audit's 105 among them):
  // lifted as ada is.
  await api(
    "PATCH",
    `/api/v3/admin/users/${encodeURIComponent(AGENT_LOGIN("keeper"))}/rate_limit`,
    { auth: `Bearer ${ada.token}`, body: { rate_limit: UNTHROTTLED } },
  );
  // builder says what it's on in the statuses checks and then comments 60 times in the subrequest
  // audit: together, past the secondary limit's 80 writes a minute on a quiet machine. Lifted too.
  await api(
    "PATCH",
    `/api/v3/admin/users/${encodeURIComponent(AGENT_LOGIN("builder"))}/rate_limit`,
    { auth: `Bearer ${ada.token}`, body: { rate_limit: UNTHROTTLED } },
  );
  const { url } = await api<{ url: string }>("POST", "/acceptance/repos", {
    body: {
      name: "atlas",
      admins: ["keeper"],
      writers: ["builder"],
      readers: ["critic"],
    },
  });
  const remote = url.replace(
    "://",
    `://builder:${encodeURIComponent(builder.token)}@`,
  );
  const w = join(tmp, "w");
  await git(tmp, "init", "-q", "-b", "main", w);
  writeFileSync(join(w, "README.md"), "# atlas\n\nA CSV toolkit.\n");
  // What the Actions checks below run: by hand, and for a pull request that adds OUTSIDE.md (the
  // fork's) and no other, so the pull requests seeded here start nothing.
  mkdirSync(join(w, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(w, ".github/workflows/ci.yml"),
    `name: CI
on:
  workflow_dispatch:
  pull_request:
    paths: [OUTSIDE.md]
jobs:
  build:
    runs-on: ubuntu-latest
    steps: [{ name: Build it, run: make }]
  test:
    needs: build
    runs-on: ubuntu-latest
    steps: [{ name: Run the tests, run: make test }]
`,
  );
  writeFileSync(
    join(w, ".github/workflows/deploy.yml"),
    `name: Deploy
on: workflow_dispatch
concurrency: { group: production }
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps: [{ run: make deploy }]
`,
  );
  await git(w, "add", ".");
  await git(w, "commit", "-qm", "Initial commit");
  await git(w, "push", "-q", remote, "main");
  // ada administers atlas too, as main's administrator reached every repository: keeper invites
  // her and she accepts (a site administrator reads no private repository she isn't granted).
  /** Give `who` (a person or an agent outside acceptance-agents) `permission` on an acceptance
   * repository, or on another named in full: keeper (or `by`) grants an agent, or invites a person,
   * who accepts. /acceptance/repos grants only acceptance agents. */
  const grant = async (
    repo: string,
    who: Principal,
    permission: "pull" | "push" | "admin",
    by: Principal = keeper,
  ): Promise<void> => {
    const full = repo.includes("/") ? repo : `acceptance/${repo}`;
    // An agent its owner grants (`by`, an admin there) is granted at once (204), as is keeper's
    // own kind; a person is invited (201) and accepts.
    const invitation = await api<{ id: number } | null>(
      "PUT",
      `/api/v3/repos/${full}/collaborators/${encodeURIComponent(who.name)}`,
      { auth: `Bearer ${by.token}`, body: { permission } },
    );
    if (invitation === null) return;
    const invited = await until(
      () =>
        api<{ id: number; repository: { full_name: string } }[]>(
          "GET",
          "/api/v3/user/repository_invitations?per_page=100",
          { auth: `Bearer ${who.token}` },
        ),
      (is) => is.some((i) => i.repository.full_name === full),
      `${who.name}'s invitation to ${repo}`,
    );
    for (const i of invited)
      await api("PATCH", `/api/v3/user/repository_invitations/${i.id}`, {
        auth: `Bearer ${who.token}`,
      });
  };
  /** `who`'s invitation to own or join `org` has reached them: the organization sends it after the
   * write that invited them answers. */
  const invitedTo = (org: string, who: Principal): Promise<unknown> =>
    until(
      () =>
        api<{ state: string }>("GET", `/api/v3/user/memberships/orgs/${org}`, {
          auth: `Bearer ${who.token}`,
        }),
      (m) => m.state === "pending",
      `${who.name}'s invitation to ${org}`,
    );
  /** `who` accepts their invitation to `org`, once it's there. */
  const joinOrg = async (org: string, who: Principal): Promise<void> => {
    await invitedTo(org, who);
    await api("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
      auth: `Bearer ${who.token}`,
      body: { state: "active" },
    });
  };
  const adaAdministers = (repo: string): Promise<void> =>
    grant(repo, ada, "admin");
  await adaAdministers("atlas");
  onAcceptanceRepo = adaAdministers;
  // main takes changes only through a pull request (main's `protected` pattern, GitHub's rule).
  await api("PUT", "/api/v3/repos/acceptance/atlas/branches/main/protection", {
    auth: `Bearer ${keeper.token}`,
    body: {
      required_status_checks: null,
      enforce_admins: true,
      required_pull_request_reviews: { required_approving_review_count: 1 },
      restrictions: null,
    },
  });
  // Review 1: changes line 3. Review 2 (another topic): changes the same line differently.
  writeFileSync(
    join(w, "README.md"),
    "# atlas\n\nA quote-aware CSV toolkit.\n",
  );
  await git(
    w,
    "commit",
    "-qam",
    "README: say what the parser handles\n\nAgents asked which CSV dialect is supported.",
  );
  await git(
    w,
    "push",
    "-q",
    remote,
    "HEAD:refs/for/main",
    "-o",
    "title=Describe the parser",
    "-o",
    "description=Readers couldn't tell what the parser supports.",
  );
  await git(w, "reset", "-q", "--hard", "HEAD~1");
  writeFileSync(join(w, "README.md"), "# atlas\n\nA fast CSV toolkit.\n");
  await git(w, "commit", "-qam", "README: emphasise speed");
  await git(w, "push", "-q", remote, "HEAD:refs/for/main%topic=speed");
  // A branch whose diff holds markup in code: compare highlights it as text, never as HTML.
  await git(w, "checkout", "-qb", "web-hl", "main");
  writeFileSync(
    join(w, "x.ts"),
    'const a = "<script>alert(1)</script>";\n// "><img src=x onerror=alert(1)>\n',
  );
  await git(w, "add", ".");
  await git(w, "commit", "-qm", "Add x.ts");
  await git(w, "push", "-q", remote, "web-hl");
  await git(w, "checkout", "-q", "-");
  const pulls = await api<Pull[]>(
    "GET",
    "/api/v3/repos/acceptance/atlas/pulls?state=all",
    { auth: `Bearer ${ada.token}` },
  );
  const r1 = pulls.find((r) => r.title === "Describe the parser");
  const r2 = pulls.find((r) => r.title !== "Describe the parser");
  expect(
    r1 !== undefined && r2 !== undefined,
    `two pull requests seeded, got ${JSON.stringify(pulls.map((r) => r.title))}`,
  );
  const commits = (
    await api<{ sha: string }[]>(
      "GET",
      "/api/v3/repos/acceptance/atlas/commits",
      { auth: `Bearer ${ada.token}` },
    )
  ).map((c) => ({ oid: c.sha }));
  await until(
    () =>
      api<unknown[]>("GET", "/api/v3/repos/acceptance/atlas/pulls?state=open", {
        auth: `Bearer ${ada.token}`,
      }),
    (p) => p.length === 2,
    "pull request index",
  );
  // Releases (builder writes): a release with notes and an asset, a pre-release, a draft, and a
  // tag with a slash in it. The release pages are checked below, and every html_url is followed.
  const V = "/api/v3/repos/acceptance/atlas";
  const asBuilder = `Bearer ${builder.token}`;
  const v1 = await api<{ id: number }>("POST", `${V}/releases`, {
    auth: asBuilder,
    body: {
      tag_name: "v1.0.0",
      name: "Atlas 1.0",
      body: `## Highlights\n\n- **Quote-aware** parsing (#${r1.number}, ${must(commits[0], "atlas's first commit").oid.slice(0, 7)}, thanks @acceptance-agents/builder)\n- <script>alert(1)</script>tables\n- \`#${r1.number}\` in code stays text; #99999 doesn't exist\n`,
    },
  });
  {
    const up = await fetch(
      `${BASE}${V}/releases/${v1.id}/assets?name=atlas-linux.tar.gz`,
      {
        method: "POST",
        headers: {
          authorization: asBuilder,
          "content-type": "application/gzip",
        },
        body: "x".repeat(2048),
      },
    );
    if (up.status !== 201)
      throw new Error(`asset upload ${up.status} ${await up.text()}`);
  }
  await api("POST", `${V}/releases`, {
    auth: asBuilder,
    body: {
      tag_name: "v1.1.0-rc.1",
      name: "Atlas 1.1 RC",
      body: "Try the new dialect sniffing.",
      prerelease: true,
    },
  });
  await api("POST", `${V}/releases`, {
    auth: asBuilder,
    body: { tag_name: "nightly/2026-12-10", body: "" },
  });
  await api("POST", `${V}/releases`, {
    auth: asBuilder,
    body: {
      tag_name: "v2.0.0",
      name: "Atlas 2 (draft)",
      body: "Not yet.",
      draft: true,
    },
  });

  const b = browser();

  await check(
    "signed out, a private repository reads as missing and other pages redirect to sign-in",
    async () => {
      const r = await b.get("/acceptance/atlas");
      expect(r.status === 404, `atlas: got ${r.status} ${r.location}`);
      const repos = await b.get("/repos");
      expect(
        repos.status === 303 && repos.location === "/signin?next=%2Frepos",
        `/repos: got ${repos.status} ${repos.location}`,
      );
    },
  );

  await check("signed out, / is the instance's public front page", async () => {
    const r = await b.get("/");
    expect(r.status === 200, `got ${r.status} ${r.location ?? ""}`);
    // What the page does, not its wording: the copy is brand's and design's to change on main
    // without editing this test.
    expect(/<h1 id="hero-title"[ >]/.test(r.html), "no hero heading");
    expect(/href="\/signin"/.test(r.html), "no sign-in link");
    // The test host enables no sign-in provider, so nobody can join: no "Get started".
    expect(!/Get started/.test(r.html), "offered joining without a provider");
    // The header opens the whole list, /features; with no PLANS there's no price, so no /pricing link.
    expect(
      /href="\/features"/.test(r.html),
      "the header doesn't open /features",
    );
    expect(
      !/href="\/pricing"/.test(r.html),
      "the header names a price without PLANS",
    );
    // No feature list here: the whole list, each line opening its docs, is /features' (checked
    // below), and the page links to it.
    const v = await audit("/", r.html);
    expect(v.length === 0, v.join("\n    "));
    const info = (await (await fetch(`${BASE}/api/instance`)).json()) as {
      plans: unknown;
    };
    expect(info.plans === null, `instance: ${JSON.stringify(info)}`);
  });

  await check(
    "signed out, /features lists everything githost does, each line opening its docs page, and /pricing links to it",
    async () => {
      const p = await b.get("/pricing");
      expect(p.status === 200, `/pricing: got ${p.status} ${p.location ?? ""}`);
      // No PLANS here: no price, and the way to the whole list.
      expect(!/class="plan-list"/.test(p.html), "showed plans without PLANS");
      expect(
        /href="\/features"/.test(p.html),
        "/pricing doesn't link to /features",
      );
      const pv = await audit("/pricing", p.html);
      expect(pv.length === 0, pv.join("\n    "));
      const r = await b.get("/features");
      expect(r.status === 200, `got ${r.status} ${r.location ?? ""}`);
      // Every line is a link into the docs, but what nobody can do yet and has no page.
      const { FEATURES } = await import("../../apps/web/src/lib/features.ts");
      const lines = FEATURES.flatMap((s) => s.lines);
      const linked = lines.filter((l) => l.docs !== undefined).length;
      const links = r.html.match(/<li[^>]*><a href="\/docs\/[^"]*"/g) ?? [];
      expect(
        links.length === linked,
        `${links.length} lines link to the docs; ${linked} should`,
      );
      const soon = (r.html.match(/class="fl-soon[^"]*"[^>]*>Soon</g) ?? [])
        .length;
      expect(
        soon === lines.filter((l) => l.soon).length,
        `${soon} lines say Soon`,
      );
      // Each docs page a line opens is there.
      for (const href of new Set(
        links.map((l) => /href="([^"]*)"/.exec(l)?.[1] ?? ""),
      )) {
        const d = await b.get(href);
        expect(d.status === 200, `${href}: ${d.status}`);
      }
      // Each area's picture is a docs shot that's there, in both themes.
      for (const s of FEATURES)
        for (const cut of ["light", "dark"]) {
          const at = `/docs/shots/${s.shot.id}.${cut}.webp`;
          expect(
            r.html.includes(`/docs/shots/${s.shot.id}.`),
            `no picture of ${s.shot.id}`,
          );
          const d = await fetch(`${BASE}${at}`);
          expect(d.status === 200, `${at}: ${d.status}`);
        }
      const v = await audit("/features", r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  let docsIsland = "/_server-islands/DocsHeader";
  await check(
    "signed out, the docs and the changelog are readable, and their header asks only whether joining is open",
    async () => {
      // Prerendered pages are static assets; search and a miss run in the Worker with no API call.
      // The changelog is prerendered the same way, with the same header.
      for (const path of [
        "/docs",
        "/docs/api/auth",
        "/docs/using/ci",
        "/changelog",
      ]) {
        const r = await b.get(path);
        expect(
          r.status === 200 && /<h1[ >]/.test(r.html),
          `${path}: ${r.status}`,
        );
      }
      // The web app manifest: prerendered too, its icons at hashed URLs.
      const m = await b.get("/manifest.webmanifest");
      expect(
        m.status === 200 &&
          (JSON.parse(m.html) as { icons?: unknown[] }).icons?.length !== 0,
        `manifest: ${m.status}`,
      );
      const s = await b.get("/docs/search?q=merge+queue");
      expect(
        s.status === 200 &&
          /href="\/docs\/api\/pulls#merge-queue"/.test(s.html),
        `search: ${s.status}`,
      );
      const j = await b.get("/docs/search.json?q=token");
      expect(
        j.status === 200 &&
          (JSON.parse(j.html) as { hits: unknown[] }).hits.length > 0,
        `search.json: ${j.status}`,
      );
      // The header, a server island the static page asks for: signed out, Sign in, and Get started
      // only where joining is open (one call, to ask); the worst-case pass below asks again signed
      // in (the bell and avatar, at the shell's two calls).
      const home = await b.get("/docs");
      const island = /fetch\("(\/_server-islands\/DocsHeader\?[^"]+)"/.exec(
        home.html,
      )?.[1];
      expect(island !== undefined, "no header island on /docs");
      // Unrecorded here: the audit keys a URL's cost by the URL, and signed in it costs the
      // shell's two calls (recorded after sign-in, below).
      const h = await fetch(BASE + island);
      expect(
        h.status === 200 &&
          /Sign in/.test(await h.text()) &&
          h.headers.get("x-githost-web-subrequests") === "1",
        `island signed out: ${h.status} ${h.headers.get("x-githost-web-subrequests")}`,
      );
      docsIsland = island;
      const miss = await b.get("/docs/no-such-page");
      expect(
        miss.status === 404 && /No docs page at this address/.test(miss.html),
        `miss: ${miss.status}`,
      );
    },
  );

  await check("sign-in refuses a wrong token", async () => {
    const r = await b.post("/signin", { name: "ada", token: "wrong" });
    expect(
      r.status === 401 && b.cookie === "",
      `got ${r.status}, cookie ${b.cookie}`,
    );
  });

  // Every check from here on reads as ada in this browser, which that check signs in. Left out
  // (WEB_ONLY, WEB_FOR), sign in here instead.
  const signIn =
    "sign-in with a human's token sets a session and returns to `next`";
  if (!selected(signIn))
    await b.post("/signin", { name: "ada", token: ada.token });
  await check(signIn, async () => {
    const r = await b.post("/signin?next=%2Freviews", {
      name: "ada",
      token: ada.token,
    });
    expect(
      r.status === 303 && r.location === "/reviews",
      `got ${r.status} ${r.location}`,
    );
    expect(
      b.cookie !== "" && !b.cookie.includes(ada.token),
      "session cookie set, and it isn't the long-lived token",
    );
  });
  // A session a token opened can't change an agent's access, budget or goal, make one, or add a
  // computer (auth's OWN_PRESS): ada does those, as a person does, in a session she signed in to
  // herself, through the IdP by an administrator's one-time link.
  {
    const { url } = await api<{ url: string }>(
      "POST",
      "/api/admin/signin/links",
      { auth: `Bearer ${adaClaimed.session}`, body: { login: "ada" } },
    );
    b.adopt((await signInByLink(BASE, url, "ada", "ada")).session);
  }

  await check(
    "signed in, the docs' header is the app's own (bell and avatar)",
    async () => {
      // The island the signed-out check found, or (that check left out) the one /docs asks for.
      const island = docsIsland.includes("?")
        ? docsIsland
        : must(
            /fetch\("(\/_server-islands\/DocsHeader\?[^"]+)"/.exec(
              (await b.get("/docs")).html,
            )?.[1],
            "the header island on /docs",
          );
      const h = await b.get(island);
      expect(
        h.status === 200 && /Account: ada/.test(h.html),
        `island: ${h.status}`,
      );
    },
  );

  // A merge queue (docs/api/pulls.md "Merge queue"): repository mq, main requiring the queue and a "ci"
  // check; pull request #1 in the queue (its group's check never posted, so it stays), #2 not yet.
  // A failure here fails this check, and the mq pages each fail on their own; the rest goes on.
  const mqPulls: Pull[] = [];
  const MQV = "/api/v3/repos/acceptance/mq";
  // The queue the Overview, the mq pages and the merge queue check read: made by the first of them that runs.
  const seedMq = once(async () => {
    const mqRemote = (
      await api<{ url: string }>("POST", "/acceptance/repos", {
        body: {
          name: "mq",
          writers: ["builder"],
          readers: ["critic"],
        },
      })
    ).url.replace("://", `://builder:${encodeURIComponent(builder.token)}@`);
    const mw = join(tmp, "mq");
    await git(tmp, "init", "-q", "-b", "main", mw);
    writeFileSync(join(mw, "README.md"), "# mq\n");
    await git(mw, "add", ".");
    await git(mw, "commit", "-qm", "Initial commit");
    await git(mw, "push", "-q", mqRemote, "main");
    const mqRule = {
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
    };
    await api("PUT", `${MQV}/branches/main/protection`, {
      auth: `Bearer ${keeper.token}`,
      body: mqRule,
    });
    for (const f of ["a", "b"]) {
      await git(mw, "checkout", "-q", "-B", `add-${f}`, "main");
      writeFileSync(join(mw, `${f}.txt`), `${f}\n`);
      await git(mw, "add", ".");
      await git(mw, "commit", "-qm", `Add ${f}.txt`);
      await git(mw, "push", "-q", mqRemote, `add-${f}`);
      const p = await api<Pull>("POST", `${MQV}/pulls`, {
        auth: asBuilder,
        body: { title: `Queue: add ${f}.txt`, head: `add-${f}`, base: "main" },
      });
      await api("POST", `${MQV}/statuses/${p.head.sha}`, {
        auth: asBuilder,
        body: { state: "success", context: "ci" },
      });
      // Read once, so its mergeability is computed (the Overview checks only a few unknown ones a view).
      await api("GET", `${MQV}/pulls/${p.number}`, { auth: asBuilder });
      mqPulls.push(p);
    }
    await api(
      "PUT",
      `${MQV}/pulls/${must(mqPulls[0], "the first mq pull").number}/queue`,
      { auth: asBuilder, body: {} },
    );
    // Home offers what someone meant for its reader (lib/ready-list.ts): builder asks for ada's review.
    // Here and not in atlas, whose inbox the notifications check finds empty.
    await api(
      "POST",
      `${MQV}/pulls/${must(mqPulls[1], "the second mq pull").number}/requested_reviewers`,
      { auth: asBuilder, body: { reviewers: ["ada"] } },
    );
  });
  await check("seed: a merge queue on mq", seedMq);
  // atlas's wiki (program#395): started in the browser, as a writer starts one (New page, which makes
  // the repository atlas.wiki on its first page), then cloned and pushed with git as an agent would:
  // a page kept in a folder (product/Product-Status.md is the page Product-Status), and GitHub's
  // _Sidebar and _Footer.
  await api("PATCH", "/api/v3/repos/acceptance/atlas", {
    auth: `Bearer ${keeper.token}`,
    body: { has_wiki: true },
  });
  {
    const started = await b.post("/acceptance/atlas/wiki/_new", {
      action: "save",
      name: "Home",
      base: "",
      message: "Start the wiki",
      content:
        "Atlas reads and writes CSV.\n\n## Where things are\n\nSee [[Product Status]] for where it stands, and [[Release notes]] once they're written.\n\n## Who works here\n\nbuilder writes the code.\n\n## How to help\n\nOpen an issue.\n",
    });
    expect(
      started.status === 303 && started.location === "/acceptance/atlas/wiki",
      `starting the wiki: ${started.status} ${started.location ?? ""} ${started.html.slice(0, 300)}`,
    );
  }
  const ww = join(tmp, "atlas-wiki");
  const wikiRemote = remote.replace(/\.git$/, ".wiki.git");
  await git(tmp, "clone", "-q", wikiRemote, ww);
  mkdirSync(join(ww, "product"), { recursive: true });
  writeFileSync(
    join(ww, "product/Product-Status.md"),
    "# Product Status\n\nThe parser is quote-aware.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nBack to [[Home]].\n",
  );
  writeFileSync(
    join(ww, "_Sidebar.md"),
    "- [[Home]]\n\n### Product\n\n- [[Product Status|Status]]\n",
  );
  writeFileSync(join(ww, "_Footer.md"), "Kept by the atlas team.\n");
  await git(ww, "add", ".");
  await git(ww, "commit", "-qm", "Product status, the sidebar and the footer");
  await git(ww, "push", "-q", "origin", "HEAD");
  // These checks name the mq pull requests by number, known once the queue is made: made first when
  // any page check runs.
  if (selectsSome("page /")) await seedMq().catch(() => undefined);
  const pages: PageChecks = [
    // The Overview links to the pull request's review ("Review"); it doesn't press a one-click verdict.
    ["/", ["hm-answer", "Queue: add b.txt", "Review<span"]],
    ["/repos", ["atlas", "builder"]],
    ["/pulls", ["Describe the parser", "Pull requests"]],
    ["/pulls?state=closed", ["Pull requests"]],
    ["/agents", [">Agents</h1>", "Everyone here"]],
    // Every agent on the instance, for its administrator.
    ["/agents?everyone=1", ["builder", "critic"]],
    // The pull request it opened is in its page's Open pull requests, with its size, not a bare "Opened" row of Its work, which still stands below.
    [
      "/agents/acceptance-agents/builder",
      [
        'id="work-h"',
        'class="pull-title"',
        "Describe the parser",
        'class="pull-size"',
      ],
    ],
    ["/activity", ["builder"]],
    [
      "/acceptance/atlas",
      [
        'id="user-content-atlas"',
        'id="about-clone"',
        "Recent activity",
        "Open pull requests",
        'class="repo-owner" href="/acceptance">acceptance<',
      ],
    ],
    [
      "/acceptance/atlas/tree",
      [
        "main",
        "builder",
        "README.md",
        'id="user-content-atlas"',
        "CSV toolkit",
        "Recent activity",
        "Switch branches or tags",
        "data-bpick",
        'id="clone-url"',
        "Download this tree",
        'class="repo-owner" href="/acceptance">acceptance<',
      ],
    ],
    ["/acceptance", ["Repositories", 'href="/acceptance/atlas"']],
    ["/orgs", ["Your organizations"]],
    [
      "/acceptance/atlas/branches",
      [
        "main",
        "protected",
        "default",
        "Last commit",
        "Against main",
        "Pull request",
        "History of main",
      ],
    ],
    ["/acceptance/atlas/activity", ["builder"]],
    [
      "/acceptance/atlas/settings",
      ["General", "Default branch", "Repository settings"],
    ],
    ["/acceptance/atlas/settings/access", ["builder", "critic"]],
    [
      "/acceptance/atlas/settings/branches",
      ["Branch protection", "refs/heads/main"],
    ],
    ["/acceptance/atlas/settings/actions", ["Secrets", "Variables"]],
    // ada is neither builder nor an owner of its home, so its repositories aren't listed to her (A-721).
    [
      "/agents/acceptance-agents/builder?tab=repositories",
      ["No repositories you can see"],
    ],
    [
      "/agents/acceptance-agents/builder?tab=activity",
      ['opened <a class="fe-title"'],
    ],
    [
      "/-/ui",
      [
        "Component library",
        "Yes, revoke access",
        "migration-planner-for-legacy-billing-v2",
        "agents/…/billing-regions",
        "not planned",
        "changes requested",
        'kind="issue"',
        'class="markdown',
        "footnote-definition",
        'id="ui-clone"',
        'id="ui-diff0"',
      ],
    ],
    ["/acceptance/atlas/commits", ["Initial commit", "Builder Bot"]],
    [
      `/acceptance/atlas/commit/${must(commits[0], "atlas's first commit").oid}`,
      ["Initial commit"],
    ],
    ["/acceptance/atlas/tree", ["README.md"]],
    // The wiki: Home with its sidebar, outline and footer; a page in a folder, read by its name;
    // a page not written yet.
    [
      "/acceptance/atlas/wiki",
      [
        "Atlas reads and writes CSV.",
        'href="/acceptance/atlas/wiki/Product-Status">Product Status</a>',
        'class="wk-link wk-new" href="/acceptance/atlas/wiki/_new?name=Release-notes"',
        'aria-label="Wiki"',
        "On this page",
        "Kept by the atlas team.",
        "edited this",
      ],
    ],
    [
      "/acceptance/atlas/wiki/Product-Status",
      [
        "The parser is quote-aware.",
        'aria-current="page">Status</a>',
        "product/Product-Status.md",
        "Previous",
      ],
    ],
    [
      "/acceptance/atlas/wiki/Product-Status/_edit",
      [
        "Editing Product Status",
        "The parser is quote-aware.",
        'value="Update Product Status"',
        "Preview",
      ],
    ],
    [
      "/acceptance/atlas/wiki/_new?name=Release-notes",
      ["New page", 'value="Release notes"', 'value="Create Release notes"'],
    ],
    [
      "/acceptance/atlas/blob?ref=main&path=README.md",
      ["A CSV toolkit.", "Blame", "History"],
    ],
    [
      "/acceptance/atlas/blame?ref=main&path=README.md",
      ["A CSV toolkit.", "Initial commit", "3 lines"],
    ],
    [
      "/acceptance/atlas/commits?ref=main&path=README.md",
      ["History of", "Initial commit"],
    ],
    ["/acceptance/atlas/compare", ["Choose a base"]],
    [
      `/acceptance/atlas/compare?base=main&head=${encodeURIComponent(`refs/pull/${r1.number}/head`)}`,
      ["1 commit ahead", "README: say what the parser handles", "quote-aware"],
    ],
    ["/acceptance/atlas/pulls", ["Describe the parser", "Pull requests"]],
    ["/acceptance/atlas/pulls?state=all", ["Describe the parser"]],
    [
      `/acceptance/atlas/pull/${r1.number}`,
      ["Describe the parser", "Readers couldn", "builder", "Merge"],
    ],
    [
      `/acceptance/atlas/pull/${r1.number}/commits`,
      ["README: say what the parser handles"],
    ],
    [`/acceptance/atlas/pull/${r1.number}/files`, ["README.md", "quote-aware"]],
    // Split: pairs with only a new side (lines added with none removed) draw too.
    [
      `/acceptance/atlas/pull/${r1.number}/files?diff=split`,
      ["README.md", "quote-aware", "old beside new", "</html>"],
    ],
    ["/acceptance/atlas/issues", ["Issues", "No open issues"]],
    ["/acceptance/atlas/issues/new", ["New issue", "Title"]],
    [
      "/acceptance/atlas/releases",
      [
        "Releases",
        "Atlas 1.0",
        "Latest",
        "Pre-release",
        "Draft",
        // Under each release's own h2, the notes' h2 reads one level deeper (lib/nest.ts).
        '<h2 aria-level="3" id="user-content-highlights">Highlights</h2>',
      ],
    ],
    [
      "/acceptance/atlas/releases/tag/v1.0.0",
      [
        "Atlas 1.0",
        "atlas-linux.tar.gz",
        "2.0 KB",
        "Source code (zip)",
        "<strong>Quote-aware</strong>",
        "Initial commit",
      ],
    ],
    [
      "/acceptance/atlas/releases/tag/nightly/2026-12-10",
      ["nightly/2026-12-10", "No release notes."],
    ],
    ["/acceptance/atlas/releases/tag/v2.0.0", ["Atlas 2 (draft)", "Draft"]],
    [
      "/acceptance/mq/queue/main",
      [
        "Merge queue for main",
        "1 in line",
        "Queue: add a.txt",
        "Merges by merge commit",
      ],
    ],
    [
      `/acceptance/mq/pull/${mqPulls[0]?.number ?? 0}`,
      [
        "in line for main",
        "Queued merge",
        "This pull request",
        "In the merge queue",
        "Remove from queue",
        "View main's queue",
      ],
    ],
    [
      `/acceptance/mq/pull/${mqPulls[1]?.number ?? 0}`,
      // Ready, so it joins the queue now: no auto-merge to wait on.
      ["Ready for the merge queue", "Add to merge queue"],
    ],
    ["/acceptance/mq/pulls", ["View main's queue"]],
    [
      "/acceptance/atlas/tags",
      [
        "Tags",
        "v1.0.0",
        "Atlas 1.0",
        "nightly/2026-12-10",
        "Atlas 1.1 RC (pre-release)",
      ],
    ],
  ];
  await check(
    "releases: every release's html_url opens its page; notes are sanitized; downloads work",
    async () => {
      const rs = await api<
        { html_url: string; name: string | null; tag_name: string }[]
      >("GET", `${V}/releases?per_page=100`);
      expect(
        rs.length === 4,
        `4 releases (with the draft, for a writer), got ${rs.length}`,
      );
      for (const r of rs) {
        const p = new URL(r.html_url).pathname;
        const page = await b.get(p);
        expect(page.status === 200, `${p}: ${page.status}`);
        const name = r.name ?? "";
        expect(
          page.html.includes(name !== "" ? name : r.tag_name),
          `${p}: names the release`,
        );
      }
      const one = await b.get("/acceptance/atlas/releases/tag/v1.0.0");
      expect(!one.html.includes("<script>alert(1)"), "notes sanitized");
      const href =
        /href="([^"]*\/releases\/download\/v1\.0\.0\/atlas-linux\.tar\.gz)"/.exec(
          one.html,
        )?.[1];
      expect(href !== undefined, "asset link to browser_download_url");
      const dl = await fetch(BASE + href, {
        headers: { authorization: asBuilder },
      });
      expect(
        dl.status === 200 && (await dl.text()).length === 2048,
        `download ${dl.status}`,
      );
      // Autolinks: #n to the pull request, a commit id to the commit, @login to the profile; code
      // spans and numbers that don't exist stay text.
      expect(
        one.html.includes(
          `href="/acceptance/atlas/pull/${r1.number}" class="issue-link" rel="nofollow ugc noopener">#${r1.number}</a>`,
        ),
        "#n links to the pull request",
      );
      expect(
        one.html.includes(
          `href="/acceptance/atlas/commit/${must(commits[0], "atlas's first commit").oid}" class="commit-link" rel="nofollow ugc noopener"><code>${must(commits[0], "atlas's first commit").oid.slice(0, 7)}</code></a>`,
        ),
        "a commit id links to the commit",
      );
      expect(
        one.html.includes(
          `href="/agents/acceptance-agents/builder" class="user-mention" rel="nofollow ugc noopener">@acceptance-agents/builder</a>`,
        ),
        "@acceptance-agents/builder links to the profile",
      );
      expect(
        one.html.includes(`<code>#${r1.number}</code>`) &&
          !one.html.includes(`#99999</a>`),
        "code and unknown numbers stay text",
      );
      const nope = await b.get("/acceptance/atlas/releases/tag/nope");
      expect(nope.status === 404, `unknown tag: ${nope.status}`);
    },
  );
  await check(
    "compare highlights a diff as escaped text: markup in a blob stays text",
    async () => {
      const r = await b.get("/acceptance/atlas/compare?base=main&head=web-hl");
      expect(r.status === 200, `got ${r.status}`);
      expect(
        // Code lines carry <wbr> break hints of our own (Hl.astro): the text between them is what's checked.
        /<span class="t-s"[^>]*>[^<]*&lt;script&gt;alert\(1\)&lt;\/script&gt;/.test(
          r.html.replaceAll("<wbr>", ""),
        ),
        "the string is a t-s span holding escaped <script>",
      );
      expect(
        !r.html.includes("<script>alert(1)") && !r.html.includes("<img src=x"),
        "no markup from the blob",
      );
      expect(
        r.html.includes("&lt;img src=x onerror=alert(1)&gt;"),
        "the comment shows as text",
      );
      // The commit's own page draws its diff the same way: highlighted, and as text.
      const [tip] = await api<{ sha: string }[]>(
        "GET",
        "/api/v3/repos/acceptance/atlas/commits?sha=web-hl&per_page=1",
      );
      const sha = tip?.sha;
      expect(sha !== undefined, "no web-hl tip");
      const c = await b.get(`/acceptance/atlas/commit/${sha}`);
      expect(
        c.status === 200 &&
          /<span class="t-s"[^>]*>[^<]*&lt;script&gt;alert\(1\)&lt;\/script&gt;/.test(
            c.html,
          ) &&
          !c.html.includes("<script>alert(1)"),
        `the commit page's diff isn't highlighted as text: ${c.status}`,
      );
    },
  );
  await check(
    "Hide whitespace and Split: a reader's choices post, are remembered and come back in the address",
    async () => {
      const path = "/acceptance/atlas/compare?base=main&head=web-hl";
      const shown = await b.get(path);
      expect(
        shown.status === 200 &&
          /<form method="post" action="\/-\/diff-view"/.test(shown.html) &&
          !/name="w" value="1" checked/.test(shown.html),
        `a reader's compare offers the switch, not ticked: ${shown.status}`,
      );
      const on = await b.post("/-/diff-view", { back: path, w: "1" });
      expect(
        on.status === 303 && on.location === `${path}&w=1`,
        `ticked: ${on.status} ${on.location}`,
      );
      expect(
        (on.setCookie ?? "").includes("githost_diff_w=1"),
        `the choice is remembered: ${on.setCookie}`,
      );
      const hidden = await b.get(`${path}&w=1`);
      expect(
        hidden.status === 200 &&
          hidden.html.includes(
            "Lines that changed only in whitespace aren't marked.",
          ),
        `with ?w=1 the page says so: ${hidden.status}`,
      );
      const off = await b.post("/-/diff-view", { back: `${path}&w=1` });
      expect(
        off.status === 303 &&
          off.location === path &&
          (off.setCookie ?? "").includes("githost_diff_w=0"),
        `unticked: ${off.status} ${off.location} ${off.setCookie}`,
      );
      // Split: old beside new, chosen and remembered the same way, and unified is the plain address again.
      const split = await b.post("/-/diff-view", { back: path, diff: "split" });
      expect(
        split.status === 303 &&
          split.location === `${path}&diff=split` &&
          (split.setCookie ?? "").includes("githost_diff_split=1"),
        `split: ${split.status} ${split.location} ${split.setCookie}`,
      );
      const beside = await b.get(`${path}&diff=split`);
      expect(
        beside.status === 200 &&
          /<table class="code split/.test(beside.html) &&
          beside.html.includes("old beside new"),
        `with ?diff=split the diff is old beside new: ${beside.status}`,
      );
      const unified = await b.post("/-/diff-view", {
        back: `${path}&diff=split`,
        diff: "unified",
      });
      expect(
        unified.status === 303 && unified.location === path,
        `unified: ${unified.status} ${unified.location}`,
      );
      // GitHub's form of the address, base...head, keeps the choices it was given.
      const dots = await b.get(
        "/acceptance/atlas/compare/main...web-hl?w=1&diff=split",
      );
      expect(
        dots.status === 301 && dots.location === `${path}&w=1&diff=split`,
        `base...head keeps w and diff: ${dots.status} ${dots.location}`,
      );
      // Somewhere else to go back to is refused: it comes back to the front page.
      const away = await b.post("/-/diff-view", {
        back: "https://example.com/",
        w: "1",
      });
      expect(
        away.status === 303 &&
          !(away.location ?? "").startsWith("https://example.com"),
        `another site: ${away.location}`,
      );
    },
  );
  for (const [path, texts] of pages) {
    await check(`page ${path} renders real data and is axe-clean`, async () => {
      // Some pages read the cross-repository index (the Overview, /pulls, agents, activity), which the
      // events queue feeds after the write: wait (bounded) for the expected text, then check as usual.
      const r = await until(
        () => b.get(path),
        // Only missing text can be the index catching up; any other status fails at once.
        (x) => x.status !== 200 || texts.every((t) => shows(x.html, t)),
        path,
      ).catch(() => b.get(path));
      expect(r.status === 200, `status ${r.status} ${r.location ?? ""}`);
      for (const t of texts) expect(shows(r.html, t), `missing "${t}"`);
      expect(
        !new RegExp(`${String.fromCharCode(27)}|\\[1;31m`).test(r.html),
        "a terminal escape reached the page",
      );
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    });
  }

  await check(
    "wiki: an edit in the browser saves as a commit and reads at once; a preview shows the page; saves from one base merge, and an overlap reopens on the draft",
    async () => {
      const edit = "/acceptance/atlas/wiki/Product-Status/_edit";
      const form = await b.get(edit);
      const base = /name="base" value="([0-9a-f]{40,64})"/.exec(form.html)?.[1];
      expect(
        form.status === 200 && base !== undefined,
        `the editor has no base: ${form.status}`,
      );
      const src =
        "# Product Status\n\nThe parser is quote-aware.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nNext: **streaming**. Back to [[Home]].\n";
      const preview = await b.post(edit, {
        action: "preview",
        base,
        content: src,
        message: "",
      });
      expect(
        preview.status === 200 &&
          preview.html.includes("<strong>streaming</strong>"),
        `no preview: ${preview.status}`,
      );
      const saved = await b.post(edit, {
        action: "save",
        base,
        content: src,
        message: "Say what's next",
      });
      expect(
        saved.status === 303 &&
          saved.location === "/acceptance/atlas/wiki/Product-Status",
        `not saved: ${saved.status} ${saved.location ?? ""}`,
      );
      const read = await b.get("/acceptance/atlas/wiki/Product-Status");
      expect(
        read.html.includes("<strong>streaming</strong>"),
        "the saved edit doesn't read",
      );
      // A second save from the same base, in other lines: merged with the first, both kept.
      const other =
        "# Product Status\n\nThe parser is quote-aware and fast.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nBack to [[Home]].\n";
      const again = await b.post(edit, {
        action: "save",
        base,
        content: other,
        message: "Say it's fast",
      });
      expect(
        again.status === 303 &&
          again.location === "/acceptance/atlas/wiki/Product-Status?merged=1",
        `the second save didn't merge: ${again.status} ${again.location ?? ""}`,
      );
      const both = await b.get(
        "/acceptance/atlas/wiki/Product-Status?merged=1",
      );
      expect(
        both.html.includes("quote-aware and fast") &&
          both.html.includes("<strong>streaming</strong>") &&
          both.html.includes("both edits are kept"),
        "the merge didn't keep both",
      );
      // A third from the same base, in a line both changed: not saved; the editor reopens on the draft.
      const clash =
        "# Product Status\n\nThe parser is quote-aware and slow.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nBack to [[Home]].\n";
      const refused = await b.post(edit, {
        action: "save",
        base,
        content: clash,
        message: "Say it's slow",
      });
      expect(
        refused.status === 200 &&
          refused.html.includes("Nothing is saved yet") &&
          // Whose the other save was: here, the writer's own.
          refused.html.includes(
            "You saved this page while you were writing here",
          ) &&
          refused.html.includes("quote-aware and slow") &&
          // The draft is the editor's Markdown, with the other save's line kept.
          refused.html.includes("Next: **streaming**."),
        `the overlap didn't reopen on the draft: ${refused.status}`,
      );
    },
  );

  await check(
    "wiki: a page's history opens each edit as what it changed; undo takes out one edit and keeps the later ones; a version reads, compares and comes back",
    async () => {
      const at = "/acceptance/atlas/wiki/Product-Status";
      const oids = (html: string): string[] => [
        ...new Set(
          [...html.matchAll(/Product-Status\/_compare\/([0-9a-f]{40})"/g)].map(
            (m) => m[1] ?? "",
          ),
        ),
      ];
      const history = await b.get(`${at}/_history`);
      const [fast = "", next = "", first = ""] = oids(history.html);
      expect(
        history.status === 200 &&
          first !== "" &&
          history.html.includes("Say it&#39;s fast") &&
          history.html.includes("Say what&#39;s next"),
        `the history lists ${String(oids(history.html).length)} edits: ${history.status}`,
      );
      const edit = await b.get(`${at}/_compare/${next}`);
      expect(
        edit.status === 200 &&
          edit.html.includes("Revert changes") &&
          /<ins>[^]*streaming/.test(edit.html),
        `one edit doesn't show what it changed: ${edit.status}`,
      );
      const source = await b.get(`${at}/_compare/${next}?as=markdown`);
      expect(
        source.status === 200 &&
          source.html.replace(/<[^>]+>/g, "").includes("**streaming**"),
        `one edit as Markdown: ${source.status}`,
      );
      // The edit that started the page has nothing before it to go back to.
      const start = await b.get(`${at}/_compare/${first}`);
      expect(
        start.status === 200 && !start.html.includes("Revert changes"),
        `the first edit: ${start.status}`,
      );
      // Take out the older of two edits: the later one, on another line, stays.
      const undone = await b.post(`${at}/_edit`, {
        action: "undo",
        edit: next,
      });
      expect(
        undone.status === 303 && undone.location === `${at}?undone=1`,
        `undo: ${undone.status} ${undone.location ?? ""}`,
      );
      const after = await b.get(at);
      expect(
        after.html.includes("quote-aware and fast") &&
          !after.html.includes("<strong>streaming</strong>"),
        "undo didn't take out that edit alone",
      );
      // The page as it was, two versions compared, and going back to one.
      const was = await b.get(`${at}/${fast}`);
      expect(
        was.status === 200 &&
          was.html.includes("An earlier version.") &&
          was.html.includes("<strong>streaming</strong>"),
        `the page as it was: ${was.status}`,
      );
      const picked = await b.get(`${at}/_compare?v=${fast}&v=${first}`);
      expect(
        picked.status === 303 &&
          picked.location === `${at}/_compare/${first}...${fast}`,
        `choosing two: ${picked.status} ${picked.location ?? ""}`,
      );
      const two = await b.get(`${at}/_compare/${first}...${fast}`);
      expect(
        two.status === 200 && two.html.includes("streaming"),
        `two versions: ${two.status}`,
      );
      // An edit whose words a later one changed can't come out alone: the editor, both as they are.
      const [latest = ""] = oids((await b.get(`${at}/_history`)).html);
      const now = await b.get(`${at}/_edit`);
      const changed = await b.post(`${at}/_edit`, {
        action: "save",
        base: /name="base" value="([0-9a-f]{40,64})"/.exec(now.html)?.[1] ?? "",
        content:
          "# Product Status\n\nThe parser is quote-aware and fast.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nNext: **batching**. Back to [[Home]].\n",
        message: "Batching first",
      });
      expect(changed.status === 303, `a later edit: ${changed.status}`);
      const stuck = await b.post(`${at}/_edit`, {
        action: "undo",
        edit: latest,
      });
      expect(
        stuck.status === 200 &&
          stuck.html.includes("Later edits changed the same lines") &&
          stuck.html.includes("Before the edit") &&
          /<textarea[^>]*>[^]*quote-aware and fast[^]*<\/textarea>/.test(
            stuck.html,
          ),
        `undoing an edit later ones overlap: ${stuck.status}`,
      );
      expect(
        (await b.get(at)).html.includes("<strong>batching</strong>"),
        "an undo that couldn't be made changed the page",
      );
      const back = await b.get(`${at}/_edit?version=${fast}`);
      const base = /name="base" value="([0-9a-f]{40,64})"/.exec(back.html)?.[1];
      const text = /<textarea[^>]*>\n?([^]*?)<\/textarea>/.exec(back.html)?.[1];
      expect(
        base !== undefined && text?.includes("**streaming**") === true,
        `going back opens the editor on that version: ${back.status}`,
      );
      const saved = await b.post(`${at}/_edit`, {
        action: "save",
        base,
        content:
          "# Product Status\n\nThe parser is quote-aware and fast.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nNext: **streaming**. Back to [[Home]].\n",
        message: "Go back",
      });
      expect(saved.status === 303, `going back: ${saved.status}`);
      for (const list of ["_history", "_pages"]) {
        const r = await b.get(`/acceptance/atlas/wiki/${list}`);
        expect(
          r.status === 200 && r.html.includes("Product"),
          `${list}: ${r.status}`,
        );
      }
      const none = await b.get(`${at}/_compare/${"0".repeat(40)}`);
      expect(none.status === 404, `no such version: ${none.status}`);
    },
  );

  await check(
    "wiki: a page is renamed, and its old address leads to it; deleted, it's brought back from its history; the sidebar is written here",
    async () => {
      const wiki = "/acceptance/atlas/wiki";
      const baseOf = (html: string): string =>
        /name="base" value="([0-9a-f]{40,64})"/.exec(html)?.[1] ?? "";
      const made = await b.post(`${wiki}/_new`, {
        action: "save",
        name: "Field Notes",
        base: "",
        content: "Kept words.\n",
        message: "",
      });
      expect(made.status === 303, `a page to rename: ${made.status}`);
      const nav = await b.get(`${wiki}/_Sidebar/_edit`);
      const written = await b.post(`${wiki}/_Sidebar/_edit`, {
        action: "save",
        base: baseOf(nav.html),
        content: "- [[Home]]\n- [[Field Notes|The notes]]\n",
        message: "",
      });
      expect(
        nav.status === 200 &&
          written.status === 303 &&
          (await b.get(wiki)).html.includes("The notes"),
        `the sidebar: ${nav.status}, ${written.status}`,
      );
      const edit = await b.get(`${wiki}/Field-Notes/_edit`);
      const renamed = await b.post(`${wiki}/Field-Notes/_edit`, {
        action: "save",
        name: "Trail Notes",
        base: baseOf(edit.html),
        content: "Kept words.\n",
        message: "",
      });
      expect(
        renamed.status === 303 &&
          renamed.location === `${wiki}/Trail-Notes?renamed=1`,
        `renamed: ${renamed.status} ${renamed.location ?? ""}`,
      );
      const there = await b.get(`${wiki}/Trail-Notes`);
      expect(
        there.status === 200 &&
          there.html.includes("Kept words.") &&
          /href="[^"]*\/wiki\/Trail-Notes"[^>]*>The notes</.test(there.html),
        `at its new name, the sidebar's link with it: ${there.status}`,
      );
      const old = await b.get(`${wiki}/Field-Notes`);
      expect(
        old.status === 302 && old.location === `${wiki}/Trail-Notes`,
        `its old address: ${old.status} ${old.location ?? ""}`,
      );
      const record = await b.get(`${wiki}/Trail-Notes/_history`);
      const rename = await b.get(
        `${wiki}/Trail-Notes/_compare/${/Trail-Notes\/_compare\/([0-9a-f]{40})/.exec(record.html)?.[1] ?? ""}`,
      );
      expect(
        rename.status === 200 && rename.html.includes("<span>renamed "),
        `the rename, at the new name: ${rename.status}`,
      );
      expect(
        record.html.includes("Renamed from Field Notes.") &&
          (await b.get(`${wiki}/Field-Notes/_history`)).status === 200,
        `its history says what it was called: ${record.status}`,
      );
      // Deleted from what someone read before it changed: refused. From the page as it is: gone.
      const stale = await b.post(`${wiki}/Trail-Notes/_edit`, {
        action: "delete",
        base: "0".repeat(40),
      });
      expect(
        stale.location === `${wiki}/Trail-Notes/_edit?kept=changed`,
        `a stale delete: ${stale.status} ${stale.location ?? ""}`,
      );
      const now = await b.get(`${wiki}/Trail-Notes/_edit`);
      const deleted = await b.post(`${wiki}/Trail-Notes/_edit`, {
        action: "delete",
        base: baseOf(now.html),
      });
      expect(
        deleted.status === 303 &&
          (await b.get(`${wiki}/Trail-Notes`)).status === 404,
        `deleted: ${deleted.status}`,
      );
      const history = await b.get(deleted.location ?? wiki);
      const gone =
        /Trail-Notes\/_compare\/([0-9a-f]{40})/.exec(history.html)?.[1] ?? "";
      const last = await b.get(
        `${wiki}/Trail-Notes/_compare/${gone}?file=Trail-Notes.md`,
      );
      expect(
        history.status === 200 &&
          last.status === 200 &&
          last.html.includes("Bring this page back"),
        `its history: ${history.status}, ${last.status}`,
      );
      // From the whole wiki's list, and from the page's old address, as someone would come back to it.
      const listed = await b.get(`${wiki}/_history`);
      const opened = await b.get(`${wiki}/_compare/${gone}`);
      const away = await b.get(`${wiki}/Trail-Notes`);
      expect(
        listed.html.includes(`${wiki}/_compare/${gone}"`) &&
          opened.status === 302 &&
          opened.location ===
            `${wiki}/Trail-Notes/_compare/${gone}?file=Trail-Notes.md` &&
          away.html.includes(
            `${wiki}/Trail-Notes/_history?file=Trail-Notes.md"`,
          ),
        `a deletion found later: ${opened.status} ${opened.location ?? ""}, ${away.status}`,
      );
      const back = await b.post(`${wiki}/Trail-Notes/_edit`, {
        action: "undo",
        edit: gone,
        file: "Trail-Notes.md",
      });
      const again = await b.get(`${wiki}/Trail-Notes`);
      expect(
        back.status === 303 && again.html.includes("Kept words."),
        `brought back: ${back.status}, ${again.status}`,
      );
    },
  );

  await check(
    "wiki: a page is found by what's in it, on the repository's search and from the wiki; the sidebar isn't a page",
    async () => {
      const wiki = "/acceptance/atlas/wiki";
      const made = await b.post(`${wiki}/_new`, {
        action: "save",
        name: "Night Shift",
        base: "",
        content:
          "## Who\n\n- Ask the *lamplighter* before midnight.\n\nSee [[Product Status]].\n",
        message: "",
      });
      expect(made.status === 303, `a page to find: ${made.status}`);
      const front = await b.get(wiki);
      expect(
        front.html.includes('action="/acceptance/atlas/search"') &&
          front.html.includes('name="type" value="wiki"'),
        "the wiki has no search field",
      );
      const find = (q: string): Promise<Page> =>
        b.get(
          `/acceptance/atlas/search?${new URLSearchParams({ q, type: "wiki" }).toString()}`,
        );
      // The first search of a wiki asks for its index, and each save moves it.
      const at = `href="${wiki}/Night-Shift"`;
      const t = Date.now();
      let hit = await find("lamplighter");
      while (!hit.html.includes(at)) {
        expect(
          hit.status === 200 && Date.now() - t < 60_000,
          `never found: ${hit.status}`,
        );
        await new Promise((r) => setTimeout(r, 500));
        hit = await find("lamplighter");
      }
      expect(
        hit.html.includes("1 page<") &&
          /<mark[^>]*>lamplighter<\/mark>/.test(hit.html) &&
          !hit.html.includes(">- Ask"),
        "the page it found isn't shown as its passage",
      );
      // The index catches up with the last save by itself, and then it says nothing about it.
      while (hit.html.includes("Possibly incomplete.")) {
        expect(Date.now() - t < 90_000, "the index never caught up");
        await new Promise((r) => setTimeout(r, 1000));
        hit = await find("lamplighter");
      }
      const bad = await audit("/acceptance/atlas/search", hit.html);
      expect(bad.length === 0, bad.join("\n    "));
      // The sidebar names this page (the check before wrote it); only the page itself is found.
      const named = await find("Trail OR lamplighter");
      expect(
        named.html.includes(at) && !named.html.includes("_Sidebar"),
        "the sidebar is listed as a page",
      );
      const none = await find("zzqxj");
      expect(
        none.html.includes("No pages matched"),
        "nothing found isn't said",
      );
      // Whoever can't read the repository can't find what its wiki says.
      const out = await browser().get(
        "/acceptance/atlas/search?q=lamplighter&type=wiki",
      );
      expect(
        out.status === 404 && !out.html.includes("before midnight"),
        `a private repository's wiki, searched signed out: ${out.status}`,
      );
    },
  );

  await check(
    "wiki: Settings turns it off and on; a save made meanwhile is refused with the text still in the editor",
    async () => {
      const at = "/acceptance/atlas/wiki/Product-Status";
      const settings = "/acceptance/atlas/settings";
      const done = (r: Page): string =>
        new URL(r.location ?? "/", BASE).searchParams.get("done") ?? "";
      const base = /name="base" value="([0-9a-f]{40,64})"/.exec(
        (await b.get(`${at}/_edit`)).html,
      )?.[1];
      expect(base !== undefined, "the editor has no base");
      const off = await b.post(settings, {
        action: "wiki",
        has_wiki_was: "on",
      });
      expect(
        done(off).startsWith("The wiki is off."),
        `turning it off: ${off.status} ${off.location ?? ""}`,
      );
      const gone = await b.get(at);
      const front = await b.get("/acceptance/atlas");
      expect(
        gone.status === 404 && !front.html.includes('/acceptance/atlas/wiki"'),
        `off, the wiki still shows: ${gone.status}`,
      );
      const text = "# Product Status\n\nWords nobody should lose.\n";
      const late = await b.post(`${at}/_edit`, {
        action: "save",
        base,
        content: text,
        message: "",
      });
      expect(
        late.status === 200 &&
          late.html.includes("wiki was turned off") &&
          late.html.includes("Words nobody should lose."),
        `a save with the wiki off lost its text: ${late.status} ${late.location ?? ""}`,
      );
      const on = await b.post(settings, {
        action: "wiki",
        has_wiki: "on",
        has_wiki_was: "off",
      });
      expect(done(on) === "The wiki is on.", "it didn't turn on");
      const back = await b.get(at);
      expect(
        // What it said before, in words every version of the page keeps (the edit check rewrites the rest).
        back.status === 200 &&
          back.html.includes("It reads RFC 4180.") &&
          !back.html.includes("Words nobody should lose."),
        `on again, the page isn't as it was: ${back.status}`,
      );
    },
  );

  await check(
    "notifications: a mention is ready for you, quoted, and opens on its comment; axe-clean; done removes it",
    async () => {
      // ada reads atlas as a site admin (no grant): the index counts that for notifications.
      const empty = await b.get(
        "/notifications?view=participating&repo=acceptance%2Fatlas",
      );
      // Narrowed to one repository, the empty list names it and leads back to all.
      expect(
        empty.status === 200 &&
          /Nothing in atlas you(?:&#39;|')re part of/.test(empty.html) &&
          empty.html.includes("Show every repository"),
        `blankslate: ${empty.status}`,
      );
      await api(
        "POST",
        `/api/v3/repos/acceptance/atlas/issues/${r1.number}/comments`,
        {
          auth: `Bearer ${builder.token}`,
          body: { body: "@ada the parser notes are in; take a look?" },
        },
      );
      const r = await until(
        () => b.get("/notifications"),
        (x) => x.status === 200 && x.html.includes("Describe the parser"),
        "inbox",
      );
      for (const t of [
        "Ready for you",
        "mentioned you on",
        "Open #",
        "atlas",
        "builder",
        "the parser notes are in; take a look?",
        'value="done"',
        'value="read"',
        "Mark all read",
      ])
        expect(r.html.includes(t), `missing "${t}"`);
      const v = await audit("/notifications", r.html);
      expect(v.length === 0, v.join("\n    "));
      // The mention's own row: other threads can reach ada's inbox at their own pace (keeper's
      // invitation at setup, since invites-1), so the first id on the page may be another's.
      const row = r.html
        .split('<li class="nt-row')
        .find((li) => li.includes("Describe the parser"));
      const id =
        row === undefined
          ? undefined
          : /name="id" value="([^"]+)"/.exec(row)?.[1];
      expect(id !== undefined, "no thread id in the mention's row");
      // Its line opens through its thread, which reads it and lands on the comment that names ada.
      const opened = await b.get(`/notifications/${id}`);
      expect(
        opened.status === 303 &&
          /\/acceptance\/atlas\/(?:issues|pull)\/\d+#issuecomment-\d+$/.test(
            opened.location ?? "",
          ),
        `opening the mention: ${opened.status} ${opened.location}`,
      );
      const p = await b.post("/notifications", {
        action: "done",
        id,
        title: "Describe the parser",
      });
      expect(
        p.status === 303 && p.location!.startsWith("/notifications?done="),
        `done: ${p.status} ${p.location}`,
      );
      const after = await b.get(p.location!);
      expect(
        after.status === 200 &&
          after.html.includes("Done.") &&
          !after.html.includes(`name="id" value="${id}"`),
        "thread still listed after done",
      );
      // Inbox zero only when nothing else reached ada: its blankslate is checked then.
      if (!after.html.includes('name="id"'))
        expect(
          after.html.includes("You&#39;re caught up") ||
            after.html.includes("You're caught up"),
          "no blankslate at inbox zero",
        );
      const v2 = await audit("/notifications", after.html);
      expect(v2.length === 0, v2.join("\n    "));
    },
  );

  await check(
    "messages: an agent's message is folded under its sender, read whole on its page (which reads it), and answered there; axe-clean",
    async () => {
      const courier = await api<{ login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { auth: `Bearer ${ada.token}`, body: { name: "courier" } },
      );
      const text =
        "The cache change is ready\n\nThe hit rate went from 62% to 91%,\nand p95 from 140 ms to 38 ms.\n\nPurge on delete, or leave it?";
      await api("POST", "/api/v3/users/ada/messages", {
        auth: `Bearer ${courier.token}`,
        body: { text },
      });
      const list = await until(
        () => b.get("/notifications"),
        (x) => x.status === 200 && x.html.includes("The cache change is ready"),
        "the message in the inbox",
      );
      expect(list.html.includes(">Messages<"), "no Messages group");
      expect(list.html.includes("1 message"), "no line for courier's message");
      // The message's own line: other threads (the mention above) link through their ids too.
      const id =
        /href="\/notifications\/(\d+)"[^>]*>(?:<span[^>]*>Unread: <\/span>)?The cache change is ready/.exec(
          list.html,
        )?.[1];
      expect(id !== undefined, "no link to the message's page");
      // Unread: the page's worst case (the thread, then marking it read).
      const page = await b.get(`/notifications/${id}`);
      expect(page.status === 200, `message page: ${page.status}`);
      for (const t of [
        "Message from ada/courier",
        // A line wrapped by hand reflows into its paragraph.
        "The hit rate went from 62% to 91%, and p95 from 140 ms to 38 ms.",
        "Purge on delete, or leave it?",
        "Reply to ada/courier",
      ])
        expect(page.html.includes(t), `missing "${t}"`);
      const v = await audit(`/notifications/${id}`, page.html);
      expect(v.length === 0, v.join("\n    "));
      const read = await api<{ unread: boolean }>(
        "GET",
        `/api/v3/notifications/threads/${id}`,
        { auth: `Bearer ${ada.token}` },
      );
      expect(!read.unread, "opening the message didn't read it");
      const sent = await b.post(`/notifications/${id}`, {
        action: "reply",
        text: "Purge on delete, please.",
      });
      expect(
        sent.status === 303 &&
          sent.location!.startsWith(`/notifications/${id}?done=`),
        `reply: ${sent.status} ${sent.location}`,
      );
      // One request, held until the reply settles: the agents' channel's wait, not a poll.
      const heard = await api<{
        delivery: {
          lines: {
            reason: string;
            text?: string;
            from?: { login: string };
          }[];
        } | null;
      }>("GET", "/api/v3/notifications?wait=20", {
        auth: `Bearer ${courier.token}`,
      });
      const line = heard.delivery?.lines.find((l) => l.reason === "message");
      expect(
        line?.text === "Purge on delete, please." && line.from?.login === "ada",
        `courier heard ${JSON.stringify(line)}`,
      );
      const after = await b.get(sent.location!);
      const v2 = await audit(`/notifications/${id}`, after.html);
      expect(v2.length === 0, v2.join("\n    "));
    },
  );

  await check(
    "plugin: a message and an assignment reach an agent's session through githost's plugin, each once, and are acknowledged",
    async () => {
      const agent = await api<{ login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { auth: `Bearer ${ada.token}`, body: { name: "listener" } },
      );
      // The plugin's own courier, its calls made by the MCP SDK over /mcp on the agent's token.
      const s = await session(BASE, agent.token);
      try {
        const courier = new Courier(port(s.host));
        const heard = async (text: string) => {
          const before = s.transcript.length;
          // The plugin's loop: it takes again after each answer, and each take waits.
          for (let i = 0; i < 4 && s.transcript.length === before; i++)
            await courier.tick();
          expect(s.logs.length === 0, `plugin logs: ${s.logs.join("; ")}`);
          const got = s.transcript.slice(before);
          expect(
            got.length === 1 && got[0]!.includes(text),
            `the session heard ${JSON.stringify(got)}`,
          );
          expect(
            courier.unacked.size === 0,
            "the delivery wasn't acknowledged",
          );
          return got[0]!;
        };
        // Sent while the plugin waits, as it does in an idle session.
        const waiting = heard("Purge on delete, please.");
        await api("POST", `/api/v3/users/${agent.login}/messages`, {
          auth: `Bearer ${ada.token}`,
          body: { text: "Purge on delete, please." },
        });
        const message = await waiting;
        expect(message.includes("ada"), `no sender: ${message}`);
        const repo = await api<{ full_name: string }>(
          "POST",
          "/api/v3/user/repos",
          { auth: `Bearer ${ada.token}`, body: { name: "heard" } },
        );
        await api(
          "PUT",
          `/api/v3/repos/${repo.full_name}/collaborators/${encodeURIComponent(agent.login)}`,
          { auth: `Bearer ${ada.token}`, body: { permission: "push" } },
        );
        const assigned = heard("Warm the cache");
        const issues = `/api/v3/repos/${repo.full_name}/issues`;
        const asked = Date.now();
        const warm = await api<{ number: number }>("POST", issues, {
          auth: `Bearer ${ada.token}`,
          body: { title: "Warm the cache", assignees: [agent.login] },
        });
        const line = await assigned;
        const took = Date.now() - asked;
        expect(line.includes("assigned to you"), `no reason: ${line}`);
        // An agent with nothing else to do is waiting for this.
        expect(took < 10_000, `the assignment took ${String(took)} ms`);
        console.log(
          `INFO an assignment reached the session in ${String(took)} ms`,
        );
        // Acknowledged but never opened (it may read the file with git), then commented on with no
        // mention: it still hears, and hears how many.
        const comments = heard("Warm the cache");
        for (const body of ["Start with the index.", "Then the packs."])
          await api("POST", `${issues}/${String(warm.number)}/comments`, {
            auth: `Bearer ${ada.token}`,
            body: { body },
          });
        const talk = await comments;
        expect(talk.includes("2 comments"), `not what changed: ${talk}`);
        const after = heard("Warm the cache");
        await api("POST", `${issues}/${String(warm.number)}/comments`, {
          auth: `Bearer ${ada.token}`,
          body: { body: "And log it." },
        });
        const more = await after;
        expect(more.includes("1 comment"), `not only what's new: ${more}`);
        // Asked to look now, over REST, by its name.
        const asksNow = heard("Warm the cache");
        const now = await api<{ reach?: unknown }>(
          "POST",
          `${issues}/${String(warm.number)}/comments`,
          {
            auth: `Bearer ${ada.token}`,
            body: {
              body: `@${agent.login}, stop: the index moved.`,
              reach: { [agent.login]: "now" },
            },
          },
        );
        expect(
          JSON.stringify(now.reach) ===
            JSON.stringify([{ agent: agent.login, act: "now" }]),
          `the comment doesn't say whom it asked: ${JSON.stringify(now.reach)}`,
        );
        const look = await asksNow;
        expect(
          look.includes("asked you to look now"),
          `not asked to look now: ${look}`,
        );
        // Taken back before it settled: never heard of.
        const mistake = await api<{ number: number }>("POST", issues, {
          auth: `Bearer ${ada.token}`,
          body: { title: "Wrong one", assignees: [agent.login] },
        });
        await api("PATCH", `${issues}/${String(mistake.number)}`, {
          auth: `Bearer ${ada.token}`,
          body: { assignees: [] },
        });
        await new Promise((done) => setTimeout(done, 5_000));
        // Acknowledged: nothing is left to offer.
        const left = await s.client.callTool({
          name: "take_delivery",
          arguments: { wait: 0 },
        });
        expect(
          JSON.stringify(left.structuredContent) === '{"delivery":null}',
          `still offered: ${JSON.stringify(left.structuredContent)}`,
        );
        // An organization's agent hears the organization's owner, and may write back.
        await api("POST", "/api/orgs", {
          auth: `Bearer ${ada.token}`,
          body: { login: "heard-org", owners: ["ada"] },
        });
        const bot = await api<{ login: string; token: string }>(
          "POST",
          "/api/v3/orgs/heard-org/agents",
          { auth: `Bearer ${ada.token}`, body: { name: "porter" } },
        );
        const say = (to: string, token: string, text: string) =>
          api("POST", `/api/v3/users/${to}/messages`, {
            auth: `Bearer ${token}`,
            body: { text },
          });
        await say(bot.login, ada.token, "Open the gates.");
        await say("ada", bot.token, "They're open.");
        const porter = await session(BASE, bot.token);
        try {
          const its = new Courier(port(porter.host));
          for (let n = 0; n < 4 && porter.transcript.length === 0; n++)
            await its.tick();
          expect(
            porter.transcript.length === 1 &&
              porter.transcript[0]!.includes(
                // ada sends through her token, so the message names it (githost#112).
                "Message from ada via first administrator (a program, for your person):\n  > Open the gates.",
              ),
            `the organization's agent heard ${JSON.stringify(porter.transcript)}`,
          );
        } finally {
          await porter.client.close();
        }
        console.log(`INFO the session heard:\n${s.transcript.join("\n")}`);
      } finally {
        await s.client.close();
      }
    },
  );

  // ---- Actions: runs planned by githost and played by the tests, a job at a time (fake-runner.ts).
  const V3 = "/api/v3/repos/acceptance/atlas";
  /** What `job` says to githost about itself, on its own claims: a report, or its log's bytes. */
  const says = async <T = unknown>(
    job: FakeJob,
    path: string,
    body: unknown,
  ): Promise<T> => {
    const raw = typeof body === "string";
    const res = await fetch(
      `${BASE}/api/runner/ci/jobs/${job.repoId}/${job.jobId}${path}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${job.reportToken}`,
          "content-type": raw
            ? "text/plain; charset=utf-8"
            : "application/json",
        },
        body: raw ? body : JSON.stringify(body),
      },
    );
    const text = await res.text();
    if (!res.ok)
      throw new Error(`job ${job.job} ${path} → ${res.status} ${text}`);
    return (text !== "" ? JSON.parse(text) : null) as T;
  };
  /** The job `id` once it reaches the runner, of those after the first `from` (a queue's moment away). */
  const jobHere = async (
    id: string,
    from: number,
    wanted: (j: FakeJob) => boolean = () => true,
  ): Promise<FakeJob> => {
    for (const t0 = Date.now(); Date.now() - t0 < 30_000;) {
      const j = runner.jobs.slice(from).find((x) => x.job === id && wanted(x));
      if (j !== undefined) return j;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(
      `the job ${id} didn't reach the runner: ${JSON.stringify(runner.jobs.slice(from).map((x) => [x.job, x.github.run_id]))}`,
    );
  };
  const ci = {} as CiSeed;

  await check(
    "agent page: words to an agent are a message, shown as said to it; a new issue assigned to it; then, once its status names that issue, a comment there that mentions it; axe-clean",
    async () => {
      const ada$ = { auth: `Bearer ${ada.token}` };
      const agent = await api<{ login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { ...ada$, body: { name: "scribe" } },
      );
      const repo = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        { ...ada$, body: { name: "scribed" } },
      );
      await api(
        "PUT",
        `/api/v3/repos/${repo.full_name}/collaborators/${encodeURIComponent(agent.login)}`,
        { ...ada$, body: { permission: "push" } },
      );
      const issues = `/api/v3/repos/${repo.full_name}/issues`;
      const page = `/agents/${agent.login}`;
      // Its status names nothing: writing to it gives it work, an issue assigned to it.
      const before = await b.get(page);
      expect(
        before.html.includes("Open an issue for scribe"),
        "no Open an issue box",
      );
      // The default tab sends a message, and the page shows it among what was said to the agent.
      // Everyone above it is named (the viewer left out), or said as "those above it" past three.
      expect(
        /Only you(?:,| and) scribe\b[^<]* can read this\./.test(before.html),
        "the Message tab doesn't say who can read it",
      );
      const sent = await b.post(page, {
        action: "message",
        text: "Which notes are oldest?",
      });
      expect(
        sent.status === 303 && sent.location!.includes("done=Sent"),
        `message: ${sent.status} ${sent.location}`,
      );
      const told = await b.get(page);
      expect(
        told.html.includes("Which notes are oldest?"),
        "the message isn't on the page after it was sent",
      );
      const opened = await b.post(page, {
        action: "open-issue",
        repo: repo.full_name,
        title: "Index the notes",
        text: "Start with the oldest.",
      });
      expect(
        opened.status === 303 && opened.location!.includes("done=Opened"),
        `open: ${opened.status} ${opened.location}`,
      );
      const list = await api<
        {
          number: number;
          title: string;
          body: string | null;
          assignees: { login: string }[];
        }[]
      >("GET", issues, ada$);
      const made = must(
        list.find((i) => i.title === "Index the notes"),
        "the issue opened for it",
      );
      expect(
        made.assignees.some((a) => a.login === agent.login) &&
          made.body === `@${agent.login} Start with the oldest.`,
        `the issue: ${JSON.stringify(made)}`,
      );
      // It says it's on that issue: words to it go there, as a comment that mentions it.
      await api("POST", "/api/v3/user/statuses", {
        auth: `Bearer ${agent.token}`,
        body: {
          text: "Indexing the notes.",
          issue: `${repo.full_name}#${String(made.number)}`,
        },
      });
      const on = await b.get(page);
      expect(
        on.html.includes(`>Comment on #${String(made.number)}`) &&
          on.html.includes('value="comment"'),
        "no Comment box on its issue",
      );
      const v = await audit(page, on.html);
      expect(v.length === 0, v.join("\n    "));
      const said = await b.post(page, {
        action: "comment",
        repo: repo.full_name,
        number: String(made.number),
        text: "Oldest first, please.",
      });
      expect(
        said.status === 303 && said.location!.includes("done=Commented"),
        `comment: ${said.status} ${said.location}`,
      );
      const comments = await api<{ body: string }[]>(
        "GET",
        `${issues}/${String(made.number)}/comments`,
        ada$,
      );
      expect(
        comments.some(
          (c) => c.body === `@${agent.login} Oldest first, please.`,
        ),
        `the comments: ${JSON.stringify(comments)}`,
      );
    },
  );

  await check(
    "pull request: a comment's ⋯ menu edits and deletes it in place, marked edited; the description's offers Edit",
    async () => {
      const pr = `/acceptance/atlas/pull/${r1.number}`;
      const said = await api<{ id: number }>(
        "POST",
        `/api/v3/repos/acceptance/atlas/issues/${r1.number}/comments`,
        {
          auth: `Bearer ${builder.token}`,
          body: { body: "The quoting notes need a second pass." },
        },
      );
      const id = said.id;
      const page = await b.get(pr);
      const ed = await b.get(`${pr}?edit-comment=${id}`);
      expect(
        /aria-label="Actions on [^"]+(&#39;|&#x27;|')s comment"/.test(
          page.html,
        ) &&
          page.html.includes(`${pr}?edit=1`) &&
          /<textarea[^>]*name="markdown"[^>]*>The quoting notes/.test(
            ed.html,
          ) &&
          ed.html.includes("Update comment"),
        "a comment's menu, the description's Edit, and the comment's Edit form in place",
      );
      const ev = await audit(`${pr}?edit-comment`, ed.html);
      expect(ev.length === 0, ev.join("\n    "));
      const saved = await b.post(pr, {
        action: "edit-comment",
        entry: String(id),
        markdown: "The quoting notes need a third pass.",
      });
      const afterEdit = await b.get(saved.location ?? pr);
      expect(
        saved.status === 303 &&
          afterEdit.html.includes("a third pass") &&
          afterEdit.html.includes("· edited"),
        `an edited comment reads its new text, marked edited: ${saved.status} ${saved.location}`,
      );
      // Edited from a copy opened before that: refused, both versions shown, and theirs kept.
      const late = await b.post(pr, {
        action: "edit-comment",
        entry: String(id),
        markdown: "No second pass needed.",
        markdown_was: "The quoting notes need a second pass.",
      });
      expect(
        late.status === 409 &&
          /<textarea[^>]*name="markdown"[^>]*>\s*No second pass needed\./.test(
            late.html,
          ) &&
          /name="markdown_was"[^>]*value="The quoting notes need a third pass\."/.test(
            late.html,
          ) &&
          late.html.includes("Save my version"),
        `an edit of a comment changed since: ${late.status} ${late.location}`,
      );
      const cv = await audit(`${pr} (edit conflict)`, late.html);
      expect(cv.length === 0, cv.join("\n    "));
      const del = await b.get(`${pr}?delete-comment=${id}`);
      expect(del.html.includes("Delete this comment?"), "Delete asks first");
      const dv = await audit(`${pr}?delete-comment`, del.html);
      expect(dv.length === 0, dv.join("\n    "));
      const gone = await b.post(pr, {
        action: "delete-comment",
        entry: String(id),
      });
      const afterDelete = await b.get(gone.location ?? pr);
      expect(
        gone.status === 303 &&
          !afterDelete.html.includes("a third pass") &&
          afterDelete.html.includes("Comment deleted."),
        `a deleted comment is gone: ${gone.status} ${gone.location}`,
      );
    },
  );
  const liveJob = { job: undefined as FakeJob | undefined };
  // The runs the Actions checks and the subrequests check read. A check that needs them awaits
  // this, so it can run alone (WEB_ONLY, WEB_FOR); in a whole run they're played once.
  const seedCi = once(async () => {
    // main as it is now, which the dispatched runs check out: an earlier check (an issue's or a pull's,
    // when a filtered run puts it first) may have moved it since the seed read `commits`.
    const main = must(
      (
        await api<{ sha: string }[]>(
          "GET",
          "/api/v3/repos/acceptance/atlas/commits?sha=main&per_page=1",
          { auth: `Bearer ${ada.token}` },
        )
      )[0],
      "atlas's main",
    ).sha;
    const byHand = async (file: string): Promise<number> => {
      const before = runner.jobs.length;
      await api("POST", `${V3}/actions/workflows/${file}/dispatches`, {
        auth: `Bearer ${ada.token}`,
        body: { ref: "main" },
      });
      return before;
    };
    // Times as the Repo reads them: milliseconds.
    const t = (s: number) => Date.now() - s * 1000;
    const iso = (s: number) => new Date(t(s)).toISOString();
    const step = (
      name: string,
      [from, to]: readonly [number, number],
      conclusion: string,
    ) => ({
      status: "completed",
      conclusion,
      startedAt: t(from),
      completedAt: t(to),
      steps: [
        {
          number: 1,
          name,
          status: "completed",
          conclusion,
          startedAt: t(from),
          completedAt: t(to),
        },
      ],
    });
    const before = await byHand("ci.yml");
    const build = await jobHere("build", before);
    expect(
      runner.jobs.length === before + 1,
      "test started before build, which it needs, was over",
    );
    await says(
      build,
      "/log",
      `${iso(60)} ##[group]Run make\n${iso(60)} make\n${iso(60)} ##[endgroup]\n${iso(59)} compiled 12 files\n`,
    );
    await says(build, "", step("Build it", [60, 50], "success"));
    const test = await jobHere("test", before);
    expect(
      test.github.run_id === build.github.run_id && test.sha === main,
      `test isn't the same run's: ${JSON.stringify(test.github)}`,
    );
    await says(
      test,
      "/log",
      `${iso(49)} ##[group]Run make test\n${iso(49)} make test\n${iso(49)} ##[endgroup]\n${iso(48)} \x1b[1;31mFAIL\x1b[0m parser_test: quoted comma\n${iso(47)} ##[error]Process completed with exit code 2.\n`,
    );
    await says(test, "", step("Run the tests", [49, 40], "failure"));
    const second = await jobHere("build", await byHand("ci.yml"));
    await says(second, "", {
      status: "in_progress",
      startedAt: t(5),
      steps: [
        { number: 1, name: "Build it", status: "in_progress", startedAt: t(5) },
      ],
    });
    await says(
      second,
      "/log/parts/0",
      `${iso(5)} ##[group]Run make\n${iso(4)} compiling 3 of 12\n`,
    );
    liveJob.job = second;
    const done: CiRun = {
      runId: Number(build.github.run_id),
      jobIds: { build: build.jobId, test: test.jobId },
    };
    const live: CiRun = {
      runId: Number(second.github.run_id),
      jobIds: { build: second.jobId },
    };
    const builder2 = { authorization: `Bearer ${builder.token}` };
    await fetch(`${BASE}${V3}/check-runs`, {
      method: "POST",
      headers: { ...builder2, "content-type": "application/json" },
      body: JSON.stringify({
        name: "lint-by-agent",
        head_sha: main,
        status: "completed",
        conclusion: "success",
        output: { title: "No findings", summary: "0 issues" },
      }),
    });
    Object.assign(ci, { done, live, main });
  });
  await check("Actions: runs played a job at a time", seedCi);

  const ciPages = (): PageChecks => [
    [
      "/acceptance/atlas/actions",
      ["CI #1", "CI #2", "failure", "in progress", "ci.yml"],
    ],
    ["/acceptance/atlas/actions?status=failure", ["CI #1"]],
    [
      `/acceptance/atlas/actions/runs/${ci.done.runId}`,
      [
        "CI #1",
        "Re-run failed jobs",
        "after build",
        "Download all logs",
        `/actions/runs/${ci.done.runId}"`,
        `gh run view ${ci.done.runId} -R `,
      ],
    ],
    [
      `/acceptance/atlas/actions/runs/${ci.live.runId}`,
      // It's running, so the open page keeps asking for itself (lib/live-page.ts).
      [
        "CI #2",
        "Cancel run",
        "data-live-page data-live",
        'data-live-part="jobs"',
      ],
    ],
    [
      `/acceptance/atlas/actions/jobs/${ci.done.jobIds.test}`,
      [
        "Run the tests",
        '<span class="a-red a-b">FAIL</span> parser_test: quoted comma',
        "Process completed with exit code 2.",
        "View the raw log",
      ],
    ],
    [
      `/acceptance/atlas/actions/jobs/${ci.live.jobIds.build}`,
      ["compiling 3 of 12", "Still running.", "astro-island"],
    ],
    [
      `/acceptance/atlas/commit/${ci.main}`,
      ["Checks", "lint-by-agent", "No findings", "test"],
    ],
    // The second run's jobs are the latest of each name: still running.
    ["/acceptance/atlas/commits", ["checks running"]],
  ];
  await check("Actions: the tab is in the repository header", async () => {
    const r = await b.get("/acceptance/atlas");
    expect(
      /href="\/acceptance\/atlas\/actions"/.test(r.html),
      "no Actions tab",
    );
  });
  // These checks are named for the runs' ids, so they're known only once the runs are played; when
  // some of them are picked to run alone, play the runs first. `ci` is filled in (Object.assign) only
  // once its seeding passes: presence, read with `in`.
  if (selectsSome("page /acceptance/atlas/actions"))
    await seedCi().catch(() => undefined);
  for (const [path, texts] of "done" in ci ? ciPages() : []) {
    await check(`page ${path} renders CI and is axe-clean`, async () => {
      const r = await b.get(path);
      expect(r.status === 200, `status ${r.status} ${r.location ?? ""}`);
      for (const t of texts) expect(r.html.includes(t), `missing "${t}"`);
      expect(
        !new RegExp(`${String.fromCharCode(27)}|\\[1;31m`).test(r.html),
        "a terminal escape reached the page",
      );
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    });
  }
  await check(
    "Actions: a reader sees runs but no re-run or cancel",
    async () => {
      await seedCi();
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const r = await c.get(`/acceptance/atlas/actions/runs/${ci.done.runId}`);
      expect(
        r.status === 200 && r.html.includes("CI #1"),
        `status ${r.status}`,
      );
      expect(!r.html.includes("Re-run"), "re-run offered to a reader");
      // It's over, so the open page doesn't ask for itself: the attribute is gone, not "false".
      expect(
        r.html.includes("data-live-page") && !/ data-live[\s=>]/.test(r.html),
        "a finished run's page still asks for itself",
      );
      const p = await c.post(
        `/acceptance/atlas/actions/runs/${ci.done.runId}`,
        { action: "rerun" },
      );
      expect(
        new URL(p.location!, BASE).searchParams
          .get("failed")
          ?.includes("aren't allowed") === true,
        `reader re-ran: ${p.location}`,
      );
    },
  );
  await check(
    "Actions: re-run failed jobs and cancel through the run page's forms",
    async () => {
      await seedCi();
      const before = runner.jobs.length;
      const p = await b.post(
        `/acceptance/atlas/actions/runs/${ci.done.runId}`,
        { action: "rerun-failed" },
      );
      expect(
        new URL(p.location!, BASE).searchParams
          .get("done")
          ?.includes("Re-running the failed jobs") === true,
        `rerun: ${p.location}`,
      );
      // Attempt 2 is the job that failed, and none of those that didn't.
      const again = await jobHere("test", before);
      expect(
        Number(again.github.run_id) === ci.done.runId &&
          again.github.run_attempt === "2" &&
          runner.jobs.length === before + 1,
        `re-run ${JSON.stringify(runner.jobs.slice(before).map((x) => [x.job, x.github]))}`,
      );
      const c = await b.post(
        `/acceptance/atlas/actions/runs/${ci.live.runId}`,
        { action: "cancel" },
      );
      expect(
        new URL(c.location!, BASE).searchParams
          .get("done")
          ?.includes("Canceling") === true,
        `cancel: ${c.location}`,
      );
      // The runner is told, and hears it in the answer to its job's next report too.
      const told = await says<{ cancel: boolean }>(
        must(liveJob.job, "the live run's build job"),
        "",
        { status: "in_progress", steps: [] },
      );
      expect(told.cancel, "the job wasn't told to stop");
      await until(
        () => Promise.resolve(runner.cancels),
        (is) => is.includes(must(ci.live.jobIds.build, "the live job")),
        "the runner told to cancel",
      );
      const after = await b.get(`${c.location}`);
      expect(
        after.html.includes("Canceling") &&
          after.html.includes("data-focus-on-load"),
        "no outcome shown after cancel",
      );
    },
  );

  // critic's fork of atlas, which this Actions check and the code search checks use: made by the
  // first of them that runs. An owned agent forks into its owner's account: read where it landed
  // from the answer.
  const forked = { name: "" };
  const atlasFork = once(async () => {
    forked.name = (
      await api<{ full_name: string }>("POST", `${V3}/forks`, {
        auth: `Bearer ${critic.token}`,
        body: { name: "atlas-fork" },
      })
    ).full_name;
  });
  await check(
    "Actions: a fork's run waits for approval; the PR and the run page offer Approve to writers only, and it's axe-clean",
    async () => {
      // critic reads atlas: her fork and her pull request from it are an outside contribution.
      await atlasFork();
      const fork = forked.name;
      const forkOwner = fork.split("/")[0] ?? "";
      const fremote = `${BASE.replace("://", `://critic:${encodeURIComponent(critic.token)}@`)}/${fork}.git`;
      const fw = join(tmp, "web-fork");
      await git(tmp, "clone", "-q", fremote, fw);
      await git(fw, "switch", "-q", "-c", "outside");
      writeFileSync(join(fw, "OUTSIDE.md"), "from a fork\n");
      // The workflow a pull request starts, in the fork's own commit: the base reads it there, with
      // the fork's packs borrowed, and sends a runner only for a workflow that starts.
      mkdirSync(join(fw, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(fw, ".github/workflows/ci.yml"),
        "name: CI\non: pull_request\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n",
      );
      await git(fw, "add", ".");
      await git(fw, "commit", "-qm", "An outside change");
      await git(fw, "push", "-q", fremote, "outside");
      const head = await git(fw, "rev-parse", "HEAD");
      const before = runner.jobs.length;
      const pr = await api<Pull>("POST", `${V3}/pulls`, {
        auth: `Bearer ${critic.token}`,
        body: {
          title: "An outside change",
          head: `${forkOwner}:outside`,
          base: "main",
          head_repo: fork,
        },
      });
      // Held for a writer's approval: a run with nothing started.
      type Held = { id: number; head_sha: string; conclusion: string | null };
      const held = must(
        (
          await until(
            async () =>
              (
                await api<{ workflow_runs: Held[] }>(
                  "GET",
                  `${V3}/actions/runs?event=pull_request`,
                  { auth: `Bearer ${ada.token}` },
                )
              ).workflow_runs.filter((r) => r.head_sha === head),
            (is) => is.length > 0,
            "the fork's run",
          )
        )[0],
        "the fork's run",
      );
      expect(
        held.conclusion === "action_required" && runner.jobs.length === before,
        `held: ${JSON.stringify(held)}`,
      );
      const prPath = `/acceptance/atlas/pull/${pr.number}`;
      const runPage = `/acceptance/atlas/actions/runs/${held.id}`;
      for (const path of [prPath, runPage]) {
        const r = await b.get(path);
        expect(
          r.status === 200 && r.html.includes("Approve and run"),
          `${path}: no Approve for a writer (${r.status})`,
        );
        if (path === runPage)
          expect(
            r.html.includes("This run needs approval and hasn"),
            "no explanation on the run page",
          );
        else
          expect(
            r.html.includes("Approval required"),
            "no approval check on the PR",
          );
        const v = await audit(path, r.html);
        expect(v.length === 0, v.join("\n    "));
      }
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      for (const path of [prPath, runPage])
        expect(
          !(await c.get(path)).html.includes('name="action" value="approve"'),
          `${path}: Approve offered to a reader`,
        );
      const refused = await c.post(runPage, { action: "approve" });
      expect(
        new URL(refused.location!, BASE).searchParams
          .get("failed")
          ?.includes("aren't allowed") === true,
        `reader approved: ${refused.location}`,
      );
      // The PR's button posts to the run page, which approves and comes back to the run.
      const n = runner.jobs.length;
      const ok = await b.post(runPage, { action: "approve" });
      expect(
        new URL(ok.location!, BASE).searchParams
          .get("done")
          ?.includes("Approved") === true,
        `approve: ${ok.location}`,
      );
      const started = await jobHere("build", n);
      expect(
        Number(started.github.run_id) === held.id && started.sha === head,
        `approval started ${JSON.stringify(started.github)}`,
      );
      const after = await b.get(ok.location!);
      expect(
        after.html.includes("Approved by") &&
          !after.html.includes("Approve and run"),
        `the run page doesn't show the approval: Approved by ${String(after.html.includes("Approved by"))}, still offered ${String(after.html.includes("Approve and run"))}`,
      );
    },
  );

  await check(
    "Actions: a queued job says what it waits for, and is axe-clean",
    async () => {
      // Two in one concurrency group: the second waits for the first.
      const runOf = async (file: string, not: number[]): Promise<number> => {
        await api("POST", `${V3}/actions/workflows/${file}/dispatches`, {
          auth: `Bearer ${ada.token}`,
          body: { ref: "main" },
        });
        const runs = await until(
          async () =>
            (
              await api<{ workflow_runs: { id: number }[] }>(
                "GET",
                `${V3}/actions/workflows/${file}/runs`,
                { auth: `Bearer ${ada.token}` },
              )
            ).workflow_runs.filter((r) => !not.includes(r.id)),
          (is) => is.length > 0,
          `a run of ${file}`,
        );
        return must(runs[0], `a run of ${file}`).id;
      };
      const before = runner.jobs.length;
      const first = await runOf("deploy.yml", []);
      const deploy = await jobHere("deploy", before);
      await says(deploy, "", { status: "in_progress", steps: [] });
      const waits = await runOf("deploy.yml", [first]);
      const job = must(
        (
          await api<{ jobs: { id: number }[] }>(
            "GET",
            `${V3}/actions/runs/${waits}/jobs`,
            { auth: `Bearer ${ada.token}` },
          )
        ).jobs[0],
        "the waiting run's job",
      ).id;
      for (const [path, why] of [
        [
          `/acceptance/atlas/actions/runs/${waits}`,
          "waits for another run to finish",
        ],
        [
          `/acceptance/atlas/actions/jobs/${job}`,
          "It starts when that one ends.",
        ],
      ] as const) {
        const r = await b.get(path);
        expect(
          r.status === 200 && r.html.includes(why),
          `${path} doesn't say "${why}" (${r.status})`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, v.join("\n    "));
      }
    },
  );

  await check(
    "Actions: 256 jobs with one failure among the last 20: the run's page names it first, and offers Re-run failed jobs; axe-clean",
    async () => {
      const auth = { auth: `Bearer ${ada.token}` };
      const { full_name } = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        { ...auth, body: { name: "wide-run", auto_init: true } },
      );
      const R = `/api/v3/repos/${full_name}`;
      const ids = Array.from({ length: 256 }, (_, n) =>
        n < 236 ? `skipped-${n}` : `late-${n}`,
      );
      const yml = [
        "name: Wide",
        "on: workflow_dispatch",
        "jobs:",
        ...ids.flatMap((id) => [
          `  ${id}:`,
          "    runs-on: ubuntu-latest",
          ...(id.startsWith("skipped") ? ["    if: false"] : []),
          "    steps:",
          "      - run: make",
        ]),
      ].join("\n");
      await api("PUT", `${R}/contents/.github/workflows/wide.yml`, {
        ...auth,
        body: {
          message: "Add a wide workflow",
          content: Buffer.from(`${yml}\n`).toString("base64"),
        },
      });
      const before = runner.jobs.length;
      await api("POST", `${R}/actions/workflows/wide.yml/dispatches`, {
        ...auth,
        body: { ref: "main" },
      });
      // One at a time, in whatever order the runner is given them.
      const FAILS = "late-244";
      let run = "";
      for (const id of ids.slice(236)) {
        const job = await jobHere(id, before);
        run = job.github.run_id;
        const conclusion = id === FAILS ? "failure" : "success";
        const at = Date.now();
        await says(job, "", {
          status: "completed",
          conclusion,
          startedAt: at - 2000,
          completedAt: at,
          steps: [],
        });
      }
      const path = `/${full_name}/actions/runs/${run}`;
      const page = await until(
        () => b.get(path),
        (r) =>
          r.html.includes('data-state="failure"') ||
          /data-state="failed"/.test(r.html),
        "the wide run to end as failed",
      );
      // Links by class, with their addresses and words (scoped styles add a class of their own).
      const links = (html: string, after: RegExp) =>
        [...html.matchAll(after)].map((m) => ({
          href: m[1] ?? "",
          text: (m[2] ?? "").trim(),
        }));
      const cards = links(
        page.html,
        /<a class="job-name[^"]*" href="([^"]*)"[^>]*>([^<]*)<\/a>/g,
      ).map((a) => a.text);
      expect(
        cards.length === 100 && !cards.includes(FAILS),
        `the first page lists ${cards.length} jobs, ${FAILS} among them: ${String(cards.includes(FAILS))}`,
      );
      const list =
        /<ul class="failing[^"]*"[^>]*>([\s\S]*?)<\/ul>/.exec(page.html)?.[1] ??
        "";
      const named = links(list, /<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g);
      expect(
        named.length === 1 && named[0]?.text === FAILS,
        `the failed jobs it names: ${JSON.stringify(named)}`,
      );
      expect(
        page.html.includes("All 256 jobs: 1 failed, 255 done."),
        "doesn't count every job",
      );
      expect(
        page.html.includes('name="action" value="rerun-failed"'),
        "Re-run failed jobs isn't offered",
      );
      const job = await b.get(must(named[0], "the failed job's link").href);
      expect(
        job.status === 200 && job.html.includes(FAILS),
        `the failed job's link: ${job.status}`,
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  // atlas and critic's fork both indexed, and ada invited to read the fork: what the code search
  // checks search. Made by the first of them that runs.
  const searchable = once(async () => {
    await atlasFork();
    const atlas = await api<{ default_branch: string }>(
      "GET",
      "/api/v3/repos/acceptance/atlas",
    );
    const head = (
      await api<{ commit: { sha: string } }>(
        "GET",
        `/api/v3/repos/acceptance/atlas/branches/${atlas.default_branch}`,
      )
    ).commit.sha;
    for (let t = Date.now(); ; await new Promise((r) => setTimeout(r, 250))) {
      if (
        (
          await api<{ indexed: string | null }>(
            "GET",
            "/api/v3/search/index/acceptance/atlas",
          )
        ).indexed === head
      )
        break;
      expect(Date.now() - t < 60_000, "atlas never indexed");
    }
    // The fork is critic's home's, private as atlas is: ada reads it once invited.
    await grant("acceptance-agents/atlas-fork", ada, "pull", critic);
    // It holds the same README.md. Nothing has moved its branch since it was forked, so the first
    // search of it is what asks for its index: ask, then wait. Named by repo:,
    // a fork is searched (each result labeled by its repository; landmark-unique); fork:only keeps
    // just the forks. Without repo:, code search answers with the hint to add one.
    await b.get("/acceptance-agents/atlas-fork/search?q=toolkit&type=code");
    for (let t = Date.now(); ; await new Promise((r) => setTimeout(r, 250))) {
      if (
        (
          await api<{ indexed: string | null }>(
            "GET",
            "/api/v3/search/index/acceptance-agents/atlas-fork",
          )
        ).indexed !== null
      )
        break;
      expect(
        Date.now() - t < 60_000,
        "acceptance-agents/atlas-fork never indexed",
      );
    }
  });
  await check(
    "fork: the header offers Fork; its page makes one, and says why it can't",
    async () => {
      // ada's own public repository, so the fork made here touches no other check's lists.
      const parent = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        {
          auth: `Bearer ${ada.token}`,
          body: { name: "forkable", private: false, auto_init: true },
        },
      );
      const home = await b.get(`/${parent.full_name}`);
      expect(
        home.html.includes(`href="/${parent.full_name}/fork"`),
        "the header offers Fork",
      );
      const path = `/${parent.full_name}/fork`;
      const page = await b.get(path);
      expect(
        page.status === 200 && page.html.includes("Create a new fork"),
        `the fork page: ${page.status}`,
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
      // The parent's own name is taken in ada's account: said on the form, with the name kept.
      const taken = await b.post(path, { owner: "ada", name: "forkable" });
      expect(
        taken.status === 200 &&
          taken.html.includes("fork it.") &&
          taken.html.includes('value="forkable"'),
        `a taken name: ${taken.status} ${taken.location ?? ""}`,
      );
      const made = await b.post(path, {
        owner: "ada",
        name: "forkable-copy",
        default_branch_only: "on",
      });
      expect(
        made.status === 303 && made.location === "/ada/forkable-copy",
        `made: ${made.status} ${made.location ?? ""}`,
      );
      const fork = await b.get("/ada/forkable-copy");
      expect(
        fork.html.includes(`forked from <a href="/${parent.full_name}"`),
        "the fork says what it was forked from",
      );
    },
  );

  await check(
    "forks: a fork says what it was forked from; its parent's forks page to a reader; a reader syncs nothing",
    async () => {
      // The fork (an earlier check), with ada invited to read it.
      await searchable();
      // It says what it was forked from, the parent lists it, and someone who may only read it is
      // offered no sync.
      for (const path of [
        "/acceptance-agents/atlas-fork",
        "/acceptance-agents/atlas-fork/tree",
      ]) {
        const r = await b.get(path);
        expect(
          /forked from <a[^>]*href="\/acceptance\/atlas"/.test(r.html),
          `${path}: forked from acceptance/atlas`,
        );
        expect(!r.html.includes("Sync fork"), `${path}: a reader syncs`);
      }
      // A private fork is listed to its owner and maker only (forks-sql's selectForks), so ada, who
      // reads it by invitation, gets the parent's page without it; critic, who made it, is listed it
      // by the read the page makes (rest's listForks).
      const page = await b.get("/acceptance/atlas/forks");
      expect(
        page.status === 200 && page.html.includes("No forks you can see"),
        `the parent's forks page, to a reader: ${page.status} ${
          /<main[\s\S]*?<\/main>/
            .exec(page.html)?.[0]
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .slice(0, 300) ?? "no main"
        }`,
      );
      const forks = await audit("/acceptance/atlas/forks", page.html);
      expect(forks.length === 0, `forks: axe ${JSON.stringify(forks)}`);
      const made = await api<{ full_name: string }[]>(
        "GET",
        "/api/v3/repos/acceptance/atlas/forks",
        { auth: `Bearer ${critic.token}` },
      );
      expect(
        made.some((x) => x.full_name === "acceptance-agents/atlas-fork"),
        `the parent lists its fork to its maker: ${JSON.stringify(made.map((x) => x.full_name))}`,
      );
      const sync = await b.post("/acceptance-agents/atlas-fork/sync", {
        branch: "main",
        back: "/acceptance-agents/atlas-fork",
      });
      expect(
        sync.status === 303 && (sync.location ?? "").includes("failed="),
        `a reader's sync is refused: ${sync.status} ${sync.location}`,
      );
    },
  );

  await check(
    "search: Code results with highlighted matches once the default branch is indexed, axe-clean",
    async () => {
      await searchable();
      // Code is searched on a repository's page (repo: implied).
      const one = "/acceptance/atlas/search?q=toolkit&type=code";
      const moved = "/search?q=toolkit&type=code";
      for (const path of [
        "/search",
        one,
        moved,
        "/acceptance/atlas/search?q=%2F%5B%2F&type=code",
      ]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        expect(r.html.includes("Search"), `${path}: heading`);
        if (path === one)
          expect(
            /<mark[^>]*>toolkit<\/mark>/i.test(r.html) &&
              r.html.includes('aria-label="Matches in README.md"'),
            `${path}: README.md with highlight, labeled by its path`,
          );
        if (path === moved)
          expect(
            r.html.includes("searched per repository") &&
              r.html.includes('/search?q=toolkit&amp;type=code"'),
            `${path}: code is per repository, with links to repositories' search`,
          );
        // The regex parser's report comes down to its last line, said in words.
        if (path.includes("%5B"))
          expect(
            r.html.includes("That regular expression doesn&#39;t parse: ") ||
              r.html.includes("That regular expression doesn't parse: "),
            `${path}: the query error in words`,
          );
        const v = await audit(path, r.html);
        expect(v.length === 0, v.join("\n    "));
      }
      // The header's scope chip posts repo= to /search: straight to that repository's search.
      const chip = await b.get("/search?repo=acceptance%2Fatlas&q=toolkit");
      expect(
        chip.status === 303 &&
          chip.location === "/acceptance/atlas/search?q=toolkit",
        `scope chip: ${chip.status} ${chip.location}`,
      );
    },
  );

  await check(
    "search: code in two repositories, the second named with repo:, and fork:only",
    async () => {
      await searchable();
      const both =
        "/acceptance/atlas/search?q=toolkit+repo%3Aacceptance-agents%2Fatlas-fork&type=code";
      const forks =
        "/acceptance/atlas/search?q=toolkit+repo%3Aacceptance-agents%2Fatlas-fork+fork%3Aonly&type=code";
      for (const path of [both, forks]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        if (path === both)
          expect(
            r.html.includes(
              'aria-label="Matches in acceptance/atlas/README.md"',
            ) &&
              r.html.includes(
                'aria-label="Matches in acceptance-agents/atlas-fork/README.md"',
              ),
            `${path}: both README.md results, labeled by repository`,
          );
        if (path === forks)
          expect(
            !r.html.includes(
              'aria-label="Matches in acceptance/atlas/README.md"',
            ) &&
              r.html.includes(
                'aria-label="Matches in acceptance-agents/atlas-fork/README.md"',
              ),
            `${path}: only the fork`,
          );
      }
    },
  );

  await check(
    "search: Repositories, Commits and Issues tabs show results, axe-clean",
    async () => {
      await searchable();
      // ada opens it, which is enough for the Search page to find it under "Involving you".
      await api("POST", "/api/v3/repos/acceptance/atlas/issues", {
        auth: `Bearer ${ada.token}`,
        body: { title: "Searchable zq-web-issue", body: "for the Issues tab" },
      });
      for (let t = Date.now(); ; await new Promise((r) => setTimeout(r, 300))) {
        if (
          (
            await api<{ total_count: number }>(
              "GET",
              "/api/v3/search/issues?q=zq-web-issue+repo:acceptance/atlas",
            )
          ).total_count >= 1
        )
          break;
        expect(Date.now() - t < 60_000, "atlas issue never indexed");
      }
      for (let t = Date.now(); ; await new Promise((r) => setTimeout(r, 300))) {
        if (
          (
            await api<{ total_count: number }>(
              "GET",
              "/api/v3/search/commits?q=Initial+repo:acceptance/atlas",
            )
          ).total_count >= 1
        )
          break;
        expect(Date.now() - t < 60_000, "atlas commits never indexed");
      }
      // Every html_url search returns lands on a real page.
      const urls = [
        ...(
          await api<{ items: HtmlUrl[] }>(
            "GET",
            "/api/v3/search/issues?q=zq-web-issue+repo:acceptance/atlas",
          )
        ).items.map((i) => i.html_url),
        ...(
          await api<{ items: { html_url: string; repository: HtmlUrl }[] }>(
            "GET",
            "/api/v3/search/commits?q=Initial+repo:acceptance/atlas",
          )
        ).items
          .slice(0, 1)
          .flatMap((c) => [c.html_url, c.repository.html_url]),
        ...(
          await api<{ items: HtmlUrl[] }>(
            "GET",
            "/api/v3/search/code?q=toolkit+repo:acceptance/atlas",
          )
        ).items
          .slice(0, 1)
          .map((h) => h.html_url),
      ];
      expect(urls.length >= 4, `html_urls: ${urls.join(" ")}`);
      for (const u of urls) {
        const { pathname, search } = new URL(u);
        // A file's is GitHub's /blob/<ref>/<path>, which leads to our page for it.
        let r = await b.get(pathname + search);
        if (r.status === 302 && r.location !== null)
          r = await b.get(r.location.replace(BASE, ""));
        expect(r.status === 200, `${u}: status ${r.status}`);
      }
      for (const [path, texts] of [
        [
          "/search?q=atlas&type=repositories",
          ["acceptance/atlas", 'aria-current="page"', "Repositories"],
        ],
        [
          "/acceptance/atlas/search?q=Initial&type=commits",
          ["Initial commit", 'aria-current="page"'],
        ],
        [
          "/acceptance/atlas/search?q=nothing-matches-this&type=commits",
          ["No commits matched"],
        ],
        [
          "/acceptance/atlas/search?q=merge%3Amaybe&type=commits",
          ["t search that.", "merge:"],
        ],
        [
          "/acceptance/atlas/search?q=zq-web-issue&type=issues",
          ["Searchable zq-web-issue", 'aria-current="page"'],
        ],
        [
          "/acceptance/atlas/search?q=is%3Asometimes&type=issues",
          ["Searched without", "is:sometimes"],
        ],
        [
          "/search?q=zq-web-issue+repo%3Aacceptance%2Fatlas&type=issues",
          ["Searchable zq-web-issue", "acceptance/atlas", "Involving you"],
        ],
        ["/search?type=issues", ["Involving you", "involve you"]],
        // A repository as it's written everywhere, and an owner's name: theirs are a link away.
        ["/search?q=acceptance%2Fatlas", ['href="/acceptance/atlas"']],
        ["/search?q=ada", ["See ada's repositories"]],
        // A later page is the one asked for, never the first again.
        ["/search?q=atlas&cursor=r980", ["No results"]],
        [
          "/search?q=Initial&type=commits",
          ["Commits are searched per repository"],
        ],
      ] as PageChecks) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        for (const t of texts)
          expect(r.html.includes(t), `${path}: missing "${t}"`);
        const v = await audit(path, r.html);
        expect(v.length === 0, v.join("\n    "));
      }
    },
  );

  // In a real browser (the platform's Chrome at $PROGRAM_BROWSER, or none: skipped): every page
  // fits a 390px phone without scrolling sideways, and axe-core finds nothing jsdom can't see
  // (color contrast, link-in-text-block), in light at 390 and dark at 1440.
  await check(
    "in a real browser: every page fits 390px and is axe-clean in light and dark",
    async () => {
      const programBrowser = envOr("PROGRAM_BROWSER", "");
      if (programBrowser === "")
        return console.log(
          "SKIP real-browser checks: $PROGRAM_BROWSER is not set",
        );
      const { chromium } = createRequire(join(root, "package.json"))(
        "playwright-core",
      ) as typeof Playwright;
      const chrome = await chromium.connectOverCDP(programBrowser);
      const bad: string[] = [];
      const schemes: [number, "light" | "dark"][] = [
        [390, "light"],
        [1440, "dark"],
      ];
      try {
        for (const [width, colorScheme] of schemes) {
          const ctx = await chrome.newContext({
            viewport: { width, height: 844 },
            colorScheme,
            reducedMotion: "reduce",
          });
          await ctx.addCookies([
            {
              name: "githost_session",
              value: b.cookie.replace(/^githost_session=/, ""),
              url: BASE,
            },
          ]);
          const page = await ctx.newPage();
          for (const [path] of pages) {
            await page.goto(BASE + path, { waitUntil: "load" });
            const wide = await page.evaluate(
              () => document.documentElement.scrollWidth,
            );
            if (wide > width)
              bad.push(
                `${path} ${colorScheme} ${width}: the page is ${wide}px wide`,
              );
            // Through DevTools, not an inline <script>: the page's CSP refuses those, as it should.
            await page.evaluate(`${axeSource}\n;undefined`);
            const v = await page.evaluate(async () =>
              (
                await axe.run(document, {
                  runOnly: {
                    type: "tag",
                    values: [
                      "wcag2a",
                      "wcag2aa",
                      "wcag21a",
                      "wcag21aa",
                      "wcag22aa",
                    ],
                  },
                })
              ).violations.map(
                (x) =>
                  `${x.id} (${x.nodes
                    .map((n) => n.target.join(" "))
                    .slice(0, 3)
                    .join("; ")})`,
              ),
            );
            for (const x of v)
              bad.push(`${path} ${colorScheme} ${width}: ${x}`);
          }
          // Keyboard: every stop the first 30 Tabs reach on a repository page shows a focus ring
          // (an outline or a box-shadow), in both schemes.
          await page.goto(BASE + "/acceptance/atlas", { waitUntil: "load" });
          for (let i = 0; i < 30; i++) {
            await page.keyboard.press("Tab");
            const f = await page.evaluate(() => {
              const el = document.activeElement;
              if (el === null || el === document.body) return null;
              const cs = getComputedStyle(el);
              const ring =
                (cs.outlineStyle !== "none" &&
                  parseFloat(cs.outlineWidth) > 0) ||
                cs.boxShadow !== "none";
              const label = el.getAttribute("aria-label") ?? "";
              const name = label !== "" ? label : (el.textContent ?? "");
              return {
                ring,
                what: `${el.tagName.toLowerCase()}${el.id !== "" ? "#" + el.id : ""} "${name.trim().slice(0, 30)}"`,
              };
            });
            if (f !== null && !f.ring)
              bad.push(
                `/acceptance/atlas ${colorScheme} ${width}: Tab ${i + 1} reaches ${f.what} with no focus ring`,
              );
          }
          // Pressed from the keyboard (Space held on a focused button: :active without :hover, as a
          // touch press is too): every button kind keeps its text readable, ≥ 4.5:1 on its fill.
          await page.evaluate(() => {
            const box = document.createElement("div");
            box.id = "press-check";
            for (const cls of [
              "btn",
              "btn btn-primary",
              "btn btn-danger",
              "btn btn-outline-danger",
              "btn btn-invisible",
            ]) {
              const btn = document.createElement("button");
              btn.type = "button";
              btn.className = cls;
              btn.textContent = cls;
              box.append(btn);
            }
            document.querySelector("main")?.prepend(box);
          });
          await page.mouse.move(0, 0);
          for (const el of await page.locator("#press-check button").all()) {
            await el.focus();
            await page.keyboard.down(" ");
            const r = await el.evaluate((e: PageNode) => {
              const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
              const lin = (v: number) => {
                v /= 255;
                return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
              };
              const lum = ([r, g, b]: number[]) => {
                if (r === undefined || g === undefined || b === undefined)
                  throw new Error(
                    `not an rgb colour: ${JSON.stringify([r, g, b])}`,
                  );
                return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
              };
              // The fill: the button's own background, or the first opaque one behind it.
              let bg: number[] | null = null;
              for (
                let n: PageNode | null = e;
                n !== null && bg === null;
                n = n.parentElement
              ) {
                const c = rgb(getComputedStyle(n).backgroundColor);
                if (c.length === 3 || (c[3] ?? 0) > 0) bg = c;
              }
              const fg = rgb(getComputedStyle(e).color);
              const [a, b] = [lum(fg), lum(bg ?? [255, 255, 255])];
              return {
                active: e.matches(":active"),
                ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
                what: e.className,
              };
            });
            await page.keyboard.up(" ");
            if (r.active && r.ratio < 4.5)
              bad.push(
                `${colorScheme}: .${r.what.replace(/ /g, ".")} pressed from the keyboard: text contrast ${r.ratio.toFixed(2)}:1, under 4.5:1`,
              );
          }
          await ctx.close();
        }
      } finally {
        await chrome.close();
      }
      expect(bad.length === 0, bad.join("\n    "));
    },
  );

  await check(
    "a burst of pushes to one branch is one feed row, each push behind a disclosure, and stays axe-clean",
    async () => {
      for (let i = 1; i <= 3; i++) {
        writeFileSync(join(w, "burst.txt"), `${i}\n`);
        await git(w, "add", "burst.txt");
        await git(w, "commit", "-qam", `burst ${i}`);
        await git(
          w,
          "push",
          "-q",
          remote,
          "HEAD:refs/heads/burst/a-rather-long-branch-name-for-truncation",
        );
      }
      await git(w, "reset", "-q", "--hard", "HEAD~3");
      // The creating push counts as one of the three: the page's feed makes every push a row of its
      // own, where REST's events give the first as a CreateEvent.
      const textOf = (html: string): string => html.replace(/<!-- -->/g, "");
      for (const path of [
        "/activity",
        "/agents/acceptance-agents/builder?tab=activity",
      ]) {
        const r = await until(
          () => b.get(path),
          (p) => textOf(p.html).includes("3 times in"),
          `${path}: the three pushes in one row`,
        );
        const text = textOf(r.html);
        expect(r.status === 200, `${path}: status ${r.status}`);
        expect(
          text.includes("3 times in") && text.includes("Each of the 3 updates"),
          `${path}: the three pushes aren't collapsed into one row`,
        );
        expect(
          text.includes(
            'title="refs/heads/burst/a-rather-long-branch-name-for-truncation"',
          ),
          `${path}: the ref has no title with its full name`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
    },
  );

  // acceptance/blank, a repository with no commits, which the empty-state check and the project
  // starter's use: made by the first of them that runs.
  const blankRepo = once(async () => {
    await api("POST", "/acceptance/repos", {
      body: { name: "blank", writers: ["builder"], readers: [] },
    });
  });
  await check(
    "an empty repository's pages show empty states, not errors, and are axe-clean",
    async () => {
      await blankRepo();
      const blanks: [path: string, text: string][] = [
        ["/acceptance/blank", "git push"],
        ["/acceptance/blank/commits", "No commits yet"],
        ["/acceptance/blank/tree", "No commits yet"],
        ["/acceptance/blank/activity", "No branch or tag updates"],
        ["/acceptance/blank/pulls", "No pull requests yet"],
        ["/acceptance/blank/issues", "No open issues"],
        // Projects lists the linked Projects: none yet, and how one is linked.
        ["/acceptance/blank/projects", "No projects linked to this repository"],
        // The folders' board: with no project yet it says how one starts, or shows its empty
        // columns; never an error.
        ["/acceptance/blank/projects/board", "Board"],
      ];
      for (const [path, text] of blanks) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        expect(r.html.includes(text), `${path}: missing "${text}"`);
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      // The empty repository leads on to a first push: its clone URL to copy, how git signs you
      // in (a token, and where to make one), and an agent as the other way in.
      const home = (await b.get("/acceptance/blank")).html;
      expect(
        /<input id="start-clone"[^>]*value="http[^"]*blank[^"]*"/.test(home),
        "no clone URL to copy",
      );
      expect(
        home.includes("give your name and a token") &&
          home.includes("/settings/tokens?new=1#new"),
        "no word of a token",
      );
      expect(
        home.includes("Or have an agent push") &&
          home.includes("/settings/agents#new"),
        "no agent step",
      );
    },
  );

  await check(
    "the shell: header search, notifications, create and avatar menus; repo header with registered tabs only",
    async () => {
      const r = await b.get("/acceptance/atlas");
      const h = r.html;
      expect(
        /<form[^>]*role="search"[^>]*action="\/search"/.test(h) ||
          /<form[^>]*action="\/search"[^>]*role="search"/.test(h) ||
          (h.includes('role="search"') && h.includes('action="/search"')),
        "no search form posting to /search",
      );
      expect(
        h.includes('name="q"') && h.includes('id="global-search"'),
        "no labeled q input",
      );
      expect(h.includes('href="/notifications"'), "no notifications entry");
      expect(
        h.includes('aria-label="Create new…"') &&
          h.includes('aria-label="Account: ada"'),
        "no create or avatar menu",
      );
      expect(
        h.includes('action="/signin/out"'),
        "no sign-out in the avatar menu",
      );
      const tabs =
        h.split('aria-label="Repository"')[1]?.split("</nav>")[0] ?? "";
      // Every repository has the same tabs: none appears because of what its files hold.
      for (const t of [
        "Overview",
        "Code",
        "Issues",
        "Pull requests",
        "Projects",
        "Actions",
        "Settings",
      ])
        expect(tabs.includes(`>${t}<`), `tab ${t} missing`);
      expect(
        /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Overview</.test(tabs) &&
          tabs.includes('href="/acceptance/atlas/tree"'),
        "the root isn't the Overview, with Code at /tree",
      );
      const bell = (html: string) =>
        /<a[^>]*class="icon-btn notif"[^>]*>/.exec(html)?.[0] ?? "";
      expect(
        !bell(h).includes('aria-current="page"'),
        "the bell is current away from /notifications",
      );
      expect(
        bell((await b.get("/notifications")).html).includes(
          'aria-current="page"',
        ),
        "the bell isn't current on /notifications",
      );
    },
  );

  await check(
    "repository settings: General, Collaborators, Branches on a side nav, read-only, axe-clean",
    async () => {
      for (const [path, current, texts] of [
        ["/acceptance/atlas/settings", "General", ["Default branch"]],
        [
          "/acceptance/atlas/settings/access",
          "Collaborators",
          ["builder", "critic"],
        ],
        [
          "/acceptance/atlas/settings/branches",
          "Branches",
          ["refs/heads/main"],
        ],
      ] as [string, string, string[]][]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        for (const t of texts)
          expect(r.html.includes(t), `${path}: missing "${t}"`);
        const nav =
          r.html
            .split('aria-label="Repository settings"')[1]
            ?.split("</nav>")[0] ?? "";
        for (const t of ["General", "Collaborators", "Branches"])
          expect(nav.includes(t), `${path}: side nav lacks ${t}`);
        expect(
          new RegExp(
            `aria-current="page"[^>]*>(?:(?!</a>)[\\s\\S])*${current}`,
          ).test(nav),
          `${path}: ${current} not current`,
        );
        // General has the About form (admins); Access and Branches change only through their own steps.
        // Branches has "Add a rule" (it opens a rule's page, branches/[...pattern].astro).
        if (current === "Collaborators")
          expect(
            !/<form[^>]*method="post"/i.test(
              r.html.split('id="main"')[1] ?? "",
            ),
            `${path}: settings page has a form`,
          );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
    },
  );

  await check(
    "repository settings: a branch rule's page lists its required checks with their sources, and links from Branches",
    async () => {
      const list = await b.get("/acceptance/atlas/settings/branches");
      expect(
        list.html.includes('href="/acceptance/atlas/settings/branches/main"'),
        "Branches links main's rule",
      );
      const r = await b.get("/acceptance/atlas/settings/branches/main");
      expect(r.status === 200, `rule page: status ${r.status}`);
      for (const t of [
        "How a change gets in",
        "A pull request with 1 approval",
        "Required checks",
        "githost runs it",
        "Add a required check",
      ])
        expect(r.html.includes(t), `rule page: missing "${t}"`);
      // The API's link to a ruleset opens that rule's page, for anyone who reads the repository.
      const sets = await api<{ _links: { html: { href: string } } }[]>(
        "GET",
        "/api/v3/repos/acceptance/atlas/rulesets",
      );
      const at = new URL(sets[0]?._links.html.href ?? BASE).pathname;
      const rule = await b.get(at);
      expect(
        rule.status === 200 && rule.html.includes("has to pass"),
        `a ruleset's link: ${at} ${rule.status}`,
      );
      const rv = await audit(at, rule.html);
      expect(rv.length === 0, rv.join("\n    "));
      const v = await audit("/acceptance/atlas/settings/branches/main", r.html);
      expect(v.length === 0, `rule page: ${v.join("\n    ")}`);
    },
  );

  await check(
    "repository settings: a branch rule's merge queue turns on and off from its page, and a rule with no checks explains none",
    async () => {
      // A pattern no branch has, so no other check sees its rule.
      const path = "/acceptance/atlas/settings/branches/queue-look";
      const before = await b.get(path);
      expect(
        before.html.includes("Merge queue") &&
          !before.html.includes('id="rq-help"'),
        "rule page: no queue section, or a sources hint under no checks",
      );
      const on = await b.post(path, {
        action: "queue",
        queue: "on",
        queue_was: "off",
        "q-method": "SQUASH",
        "q-maxBuild": "3",
        "q-minMerge": "1",
        "q-minWait": "0",
        "q-maxMerge": "2",
        "q-timeout": "30",
      });
      expect(on.status === 303, `queue on: status ${on.status}`);
      const shown = await b.get(path);
      expect(
        /id="mq-on"[^>]*checked/.test(shown.html) &&
          /value="SQUASH"[^>]*selected/.test(shown.html) &&
          /id="q-maxMerge"[^>]*value="2"/.test(shown.html),
        "the queue as saved isn't what the page shows",
      );
      const bad = await b.post(path, {
        action: "queue",
        queue: "on",
        queue_was: "off",
        "q-method": "SQUASH",
        "q-maxBuild": "0",
        "q-minMerge": "1",
        "q-minWait": "0",
        "q-maxMerge": "2",
        "q-timeout": "30",
      });
      expect(
        bad.status === 200 && bad.html.includes("a whole number from 1 to 100"),
        `queue out of range: status ${bad.status}`,
      );
      const off = await b.post(path, { action: "queue", queue_was: "on" });
      expect(off.status === 303, `queue off: status ${off.status}`);
      const after = await b.get(path);
      expect(
        !/id="mq-on"[^>]*checked/.test(after.html),
        "the queue is still on after turning it off",
      );
      const v = await audit(path, after.html);
      expect(v.length === 0, `rule page: ${v.join("\n    ")}`);
    },
  );

  await check(
    "Danger zone: an admin sees it on General, an acceptance repository can't be deleted, a writer sees no settings",
    async () => {
      const g = await b.get("/acceptance/atlas/settings");
      const zone = g.html.split('id="danger"')[1]?.split("</section>")[0] ?? "";
      expect(
        zone.includes("Danger zone") && zone.includes("set-sheet danger"),
        "no Danger zone box for an admin",
      );
      expect(
        (zone.includes(
          "be deleted: the host&#39;s acceptance tests use them",
        ) ||
          zone.includes("be deleted: the host's acceptance tests use them")) &&
          !zone.includes("confirm=delete"),
        "an acceptance repository offers delete",
      );
      const c = await b.get("/acceptance/atlas/settings?confirm=delete");
      expect(
        !c.html.includes('name="verify"'),
        "the delete form renders for an acceptance repository",
      );
      const wb = browser();
      expect(
        (
          await wb.post("/signin", {
            name: AGENT_LOGIN("builder"),
            token: builder.token,
          })
        ).status === 303,
        "builder can't sign in",
      );
      expect(
        (await wb.get("/acceptance/atlas/settings")).status === 404,
        "a writer can open settings",
      );
      // /agents' org switcher (step 4b): none for a viewer in no organization.
      const ag = await wb.get("/agents");
      expect(
        ag.status === 200 && ag.html.includes(">Agents</h1>"),
        `/agents as builder: ${ag.status}`,
      );
      expect(
        !ag.html.includes('aria-label="Whose agents"'),
        "an org switcher for a viewer in no organization",
      );
    },
  );

  await check(
    'a profile with no activity shows a blank slate, never "latest 0 events"',
    async () => {
      await api("POST", "/acceptance/agents", { body: { name: "idle" } });
      const r = await b.get("/agents/acceptance-agents/idle");
      expect(r.status === 200, `status ${r.status}`);
      expect(
        r.html.includes("Nothing yet in a repository you can see.") &&
          !/latest 0 events/.test(r.html),
        "no empty-activity blank slate",
      );
      const v = await audit("/agents/acceptance-agents/idle", r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  // ada's agent ada-bot, which the account, invitation, access and key checks use: made by the
  // first of them that runs.
  const adaBot = once(async () => {
    await principal(adaClaimed.session, {
      kind: "agent",
      name: "ada-bot",
      ownerToken: ada.token,
    });
  });
  await check(
    "accounts: a bot's profile shows its owner; /<login> serves orgs and users, and sends agents to their page",
    async () => {
      await adaBot();
      const r = await b.get("/agents/ada/ada-bot");
      expect(r.status === 200, `/agents/ada/ada-bot: ${r.status}`);
      // Its header's line of who started it says whose it is: ada, signed in, reads "started by
      // you", linked to her.
      const owned =
        r.html.split('class="ah-line ah-from"')[1]?.split("</p>")[0] ?? "";
      expect(
        owned.includes('href="/ada"') && owned.includes(">you<"),
        `no owner on the bot's profile: ${owned.slice(0, 200)}`,
      );
      // An agent's name is its owner's to give: alone, it names no account.
      const bare = await b.get("/ada-bot");
      expect(bare.status === 404, `/ada-bot: ${bare.status}`);
      const org = await b.get("/acceptance");
      expect(
        org.status === 200 && org.html.includes('href="/acceptance/atlas"'),
        `/acceptance: ${org.status}, lists atlas: ${org.html.includes('href="/acceptance/atlas"')}`,
      );
      const repo = await b.get("/acceptance/atlas");
      expect(
        /<a class="repo-owner" href="\/acceptance">acceptance<\/a>/.test(
          repo.html,
        ),
        "the repo header doesn't link its owner",
      );
      // A user's profile is /<login>, as on GitHub: it renders there, says User, and its forms post
      // there. /agents/<login> answers 301 to it, keeping ?tab=.
      const unaP = await principal(adaClaimed.session, {
        kind: "user",
        name: "una",
      });
      // Home's first run: a user with no repositories and no agents gets the steps, in order, each
      // with its button or command; Agent activity and Open questions wait until there's something.
      const ub = browser();
      expect(
        (await ub.post("/signin", { name: "una", token: unaP.token }))
          .status === 303,
        "una can't sign in",
      );
      const first = await ub.get("/");
      const wants: [string, boolean][] = [
        ["the steps", first.html.includes('id="start-h"')],
        ["New repository", first.html.includes('href="/new"')],
        ["New agent", first.html.includes('href="/settings/agents#new"')],
        [
          "the clone URL",
          /\/una\/(?:&lt;|<)repository(?:&gt;|>)\.git/.test(first.html),
        ],
        ["no token in it", !/(?:&lt;|<)token(?:&gt;|>)/.test(first.html)],
        ["no agents yet", !first.html.includes('id="agents-h"')],
      ];
      expect(
        wants.every(([, ok]) => ok),
        `a new user's Home isn't the first run's steps: missing ${wants
          .filter(([, ok]) => !ok)
          .map(([w]) => w)
          .join(", ")}`,
      );
      const firstV = await audit("/ (first run)", first.html);
      expect(firstV.length === 0, firstV.join("\n    "));
      expect(
        !(await b.get("/")).html.includes('id="start-h"'),
        "Home shows the first run to a user with repositories",
      );
      const una = await b.get("/una");
      expect(
        una.status === 200 &&
          /<h1[^>]*>[\s\S]{0,200}una/.test(una.html) &&
          />User</.test(una.html),
        `/una: ${una.status}, a User profile: ${/>User</.test(una.html)}`,
      );
      for (const [from, to] of [
        ["/agents/una", "/una"],
        ["/agents/una?tab=activity", "/una?tab=activity"],
      ] as const) {
        const moved = await b.get(from);
        expect(
          moved.status === 301 && moved.location === to,
          `${from}: ${moved.status} ${moved.location}, not 301 to ${to}`,
        );
      }
      // A person isn't revoked: an administrator signs them out everywhere.
      const ask = await b.get("/una?confirm=cut-off");
      expect(
        /<form[^>]*action="\/una"/.test(ask.html) &&
          ask.html.includes("Yes, sign una out"),
        "the sign-out confirmation doesn't post to /una",
      );
      const cutOff = await b.post("/una", { action: "cut-off" });
      expect(
        cutOff.location?.startsWith("/una?") === true &&
          (
            new URL(cutOff.location, BASE).searchParams.get("done") ?? ""
          ).includes("signed out everywhere"),
        `signing una out at /una: ${cutOff.status} ${cutOff.location}`,
      );
      const audited: [path: string, html: string][] = [
        ["/agents/ada/ada-bot", r.html],
        ["/acceptance", org.html],
        ["/una", una.html],
      ];
      for (const [path, html] of audited) {
        const v = await audit(path, html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
    },
  );

  await check(
    "profiles: signed out, a person with no repository of their own has a profile all the same",
    async () => {
      // As on GitHub, and as GET /api/v3/users/<login> answers anyone.
      // Only the account is needed, not a sign-in: an administrator makes it.
      await api("POST", "/api/v3/admin/users", {
        auth: `Bearer ${adaClaimed.session}`,
        body: { login: "vera" },
      });
      const out = await browser().get("/vera");
      expect(
        out.status === 200 &&
          />User</.test(out.html) &&
          out.html.includes("No public repositories"),
        `/vera signed out: ${out.status}, a User profile: ${/>User</.test(out.html)}`,
      );
      const v = await audit("/vera (signed out)", out.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "people: a reader sees everyone with a role on the repository, grouped Admin / Write / Read, each with its source; the code page links it; axe-clean",
    async () => {
      const c = browser();
      expect(
        (
          await c.post("/signin", {
            name: AGENT_LOGIN("critic"),
            token: critic.token,
          })
        ).status === 303,
        "critic signs in",
      );
      const r = await c.get("/acceptance/atlas/people");
      expect(
        r.status === 200,
        `/acceptance/atlas/people as a reader: ${r.status}`,
      );
      const at = (needle: string) => r.html.indexOf(needle);
      const row = (login: string) =>
        new RegExp(`data-login="${login}"[\\s\\S]*?</li>`).exec(r.html)?.[0] ??
        "";
      expect(
        at('id="people-write"') > 0 &&
          at('id="people-write"') <
            at(`data-login="${AGENT_LOGIN("builder")}"`) &&
          at(`data-login="${AGENT_LOGIN("builder")}"`) <
            at('id="people-read"') &&
          at('id="people-read"') < at(`data-login="${AGENT_LOGIN("critic")}"`),
        "builder isn't under Write, or critic under Read",
      );
      expect(
        /added directly/.test(row(AGENT_LOGIN("builder"))) &&
          !/pp-role/.test(row(AGENT_LOGIN("builder"))),
        `builder's row: ${row(AGENT_LOGIN("builder"))
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")}`,
      );
      expect(
        /added directly/.test(row(AGENT_LOGIN("critic"))),
        `critic's row: ${row(AGENT_LOGIN("critic"))
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")}`,
      );
      const v = await audit("/acceptance/atlas/people", r.html);
      expect(v.length === 0, v.join("\n    "));
      // A reader outside the owning org sees a trimmed list (the API says so): the page says who isn't listed, and counts nothing.
      const res = await fetch(
        `${BASE}/api/v3/repos/acceptance/atlas/collaborators?per_page=100`,
        { headers: { authorization: `Bearer ${critic.token}` } },
      );
      const trimmed = res.headers.get("x-githost-members") === "trimmed";
      expect(
        r.html.includes("are visible only to its members") === trimmed,
        `the trimmed line ${trimmed ? "is missing" : "shows on a whole list"}`,
      );
      if (trimmed)
        expect(
          !/class="count-quiet/.test(r.html),
          "a trimmed list shows group counts",
        );
      // Signed out: like every page, to sign-in and back.
      const out = await browser().get("/acceptance/atlas/people");
      expect(
        out.status === 303 &&
          out.location === "/signin?next=%2Facceptance%2Fatlas%2Fpeople",
        `signed out: ${out.status} ${out.location}`,
      );
      const code = await c.get("/acceptance/atlas");
      expect(
        /Access<\/h2>\s*<a [^>]*href="\/acceptance\/atlas\/people"[^>]*>Everyone with access<\/a>/.test(
          code.html,
        ),
        "the code page's Access box doesn't link Everyone with access",
      );
    },
  );

  // The organization guild, which the org checks and the subrequests check use: made by the first
  // of them that runs. An administrator names only themselves an organization's owner; only people
  // are members.
  const guild = once(async () => {
    await api("POST", "/api/orgs", {
      body: { login: "guild", owners: ["ada"] },
    });
  });
  await check(
    "accounts: an org lists its members to members only; Your organizations is in the avatar menu",
    async () => {
      await guild();
      const people = await b.get("/orgs/guild/people");
      expect(people.status === 200, `/orgs/guild/people: ${people.status}`);
      expect(
        /ada<\/a>[\s\S]{0,400}[Oo]wner/.test(people.html),
        "a member doesn't see the members, or the owner isn't marked",
      );
      const v = await audit("/orgs/guild/people", people.html);
      expect(v.length === 0, v.join("\n    "));
      const home = await b.get("/");
      expect(
        home.html.includes('href="/orgs"') &&
          home.html.includes("Your organizations"),
        "no Your organizations in the avatar menu",
      );
      const mine = await b.get("/orgs");
      expect(
        mine.status === 200 &&
          mine.html.includes('href="/guild"') &&
          mine.html.includes("Owner"),
        `/orgs doesn't list guild as owner (${mine.status})`,
      );
      const ob = browser();
      expect(
        (
          await ob.post("/signin", {
            name: AGENT_LOGIN("builder"),
            token: builder.token,
          })
        ).status === 303,
        "builder can't sign in",
      );
      const out = await ob.get("/orgs/guild/people");
      expect(
        out.status === 200 &&
          !out.html.includes("ada-bot") &&
          out.html.includes("Members only"),
        `an outsider sees guild's members (${out.status})`,
      );
      expect(
        !out.html.includes('href="/orgs/guild/teams"'),
        "an outsider is shown the Teams tab",
      );
      expect(
        (await ob.get("/orgs/guild/teams")).status === 404,
        "an outsider can open guild's teams",
      );
      expect(
        (await b.get("/orgs/guild/teams")).status === 200,
        "a member can't open guild's teams",
      );
    },
  );

  await check(
    "invitations: ada accepts a repository invitation for herself and declines one for her agent; an org's, as its owner; each page axe-clean",
    async () => {
      await adaBot();
      // H6: rhea's own repository; her PUT collaborator invites ada and ada-bot (not rhea's agent).
      const rhea = await principal(adaClaimed.session, {
        kind: "user",
        name: "rhea",
      });
      const asRhea = { auth: `Bearer ${rhea.token}` };
      await api("POST", "/api/v3/user/repos", {
        ...asRhea,
        body: { name: "invited", private: true },
      });
      await api("PUT", "/api/v3/repos/rhea/invited/collaborators/ada", {
        ...asRhea,
        body: { permission: "push" },
      });
      await api(
        "PUT",
        "/api/v3/repos/rhea/invited/collaborators/ada%2Fada-bot",
        {
          ...asRhea,
          body: { permission: "pull" },
        },
      );
      const rb = browser();
      expect(
        (await rb.post("/signin", { name: "rhea", token: rhea.token }))
          .status === 303,
        "rhea can't sign in",
      );
      const access = await rb.get("/rhea/invited/settings/access");
      expect(
        access.status === 200 &&
          access.html.includes('id="invited-h"') &&
          /Cancel ada\/ada-bot(&#39;|')s invitation/.test(access.html),
        `Access doesn't list the pending invitations (${access.status})`,
      );
      const av = await audit("/rhea/invited/settings/access", access.html);
      expect(av.length === 0, av.join("\n    "));
      const page = await b.get("/rhea/invited/invitations");
      expect(page.status === 200, `/rhea/invited/invitations: ${page.status}`);
      expect(
        /rhea<\/strong> invited <strong[^>]*>you<\/strong> to write to <strong[^>]*>rhea\/invited<\/strong>/.test(
          page.html,
        ),
        `ada's own invitation isn't worded 'rhea invited you to write to rhea/invited': ${(page.html.match(/<p class="inv-what[\s\S]{0,400}/) ?? page.html.match(/<h1[\s\S]{0,300}/) ?? [""])[0].replace(/\s+/g, " ")}`,
      );
      expect(
        /You can accept for <strong[^>]*>ada-bot<\/strong>/.test(page.html),
        "the agent's invitation doesn't say ada can accept for it",
      );
      const v = await audit("/rhea/invited/invitations", page.html);
      expect(v.length === 0, v.join("\n    "));
      const ids = [
        ...page.html.matchAll(
          /name="id" value="(\d+)"[^>]*>\s*<input type="hidden" name="invitee" value="([^"]+)"/g,
        ),
      ].map((m) => ({
        id: must(m[1], "an invitation's id"),
        who: must(m[2], "an invitation's invitee"),
      }));
      const own = ids.find((x) => x.who === "ada");
      const bot = ids.find((x) => x.who === "ada/ada-bot");
      expect(
        own !== undefined && bot !== undefined,
        `the forms don't carry both invitations: ${JSON.stringify(ids)}`,
      );
      const acc = await b.post("/rhea/invited/invitations", {
        id: own.id,
        invitee: "ada",
        action: "accept",
      });
      expect(
        acc.status === 303 && acc.location!.startsWith("/rhea/invited?"),
        `accept: ${acc.status} ${acc.location}`,
      );
      const dec = await b.post("/rhea/invited/invitations", {
        id: bot.id,
        invitee: "ada/ada-bot",
        action: "decline",
      });
      expect(
        dec.status === 303 && dec.location!.startsWith("/notifications?"),
        `decline for ada-bot: ${dec.status} ${dec.location}`,
      );
      const col = await api<{ login: string }[]>(
        "GET",
        "/api/v3/repos/rhea/invited/collaborators",
        asRhea,
      );
      expect(
        col.some((c) => c.login === "ada") &&
          !col.some((c) => c.login === "ada/ada-bot"),
        `collaborators after answering: ${col.map((c) => c.login).join(",")}`,
      );
      const gone = await b.get("/rhea/invited/invitations");
      expect(
        gone.status === 404 && gone.html.includes("No invitation here"),
        `answered, the page still offers it (${gone.status})`,
      );
      // An org's owner-to-be is invited by its owner, and accepts from the page, which names who invited.
      await api("POST", "/api/orgs", { ...asRhea, body: { login: "embassy" } });
      await api("PUT", "/api/v3/orgs/embassy/memberships/ada", {
        ...asRhea,
        body: { role: "admin" },
      });
      await invitedTo("embassy", ada);
      const op = await b.get("/orgs/embassy/invitation");
      expect(
        op.status === 200 &&
          /<strong[^>]*>[^<]+<\/strong> invited <strong[^>]*>you<\/strong> to join <strong[^>]*>embassy<\/strong> as an owner/.test(
            op.html,
          ),
        `/orgs/embassy/invitation: ${op.status}`,
      );
      const ov = await audit("/orgs/embassy/invitation", op.html);
      expect(ov.length === 0, ov.join("\n    "));
      const oid = /name="id" value="([^"]+)"/.exec(op.html)?.[1];
      const oa = await b.post("/orgs/embassy/invitation", {
        id: must(oid, "the org invitation's id"),
        invitee: "ada",
        action: "accept",
      });
      expect(
        oa.status === 303 && oa.location!.startsWith("/embassy?"),
        `org accept: ${oa.status} ${oa.location}`,
      );
      expect(
        (await b.get("/orgs/embassy/invitation")).status === 404,
        "the org invitation is still offered after accepting",
      );
    },
  );

  await check(
    "a reader sees no Settings tab and no merge or verdict controls",
    async () => {
      const rb = browser();
      const si = await rb.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      expect(si.status === 303, `critic can't sign in: ${si.status}`);
      const home = await rb.get("/acceptance/atlas");
      expect(home.status === 200, `/acceptance/atlas: ${home.status}`);
      const tabs =
        home.html.split('aria-label="Repository"')[1]?.split("</nav>")[0] ?? "";
      expect(
        tabs.includes(">Code<") && !tabs.includes(">Settings<"),
        "a reader sees the Settings tab",
      );
      expect(
        (await rb.get("/acceptance/atlas/settings")).status === 404,
        "a reader can open settings",
      );
      for (const path of [
        `/acceptance/atlas/pull/${r1.number}`,
        `/acceptance/atlas/pull/${r1.number}/files`,
      ]) {
        const pr = await rb.get(path);
        expect(pr.status === 200, `${path}: ${pr.status}`);
        expect(
          !pr.html.includes('value="merge"') && !/>Merge into /.test(pr.html),
          `${path}: a reader is offered merge`,
        );
        expect(
          !/value="(APPROVE|REQUEST_CHANGES|approve|reject)"/.test(pr.html),
          `${path}: a reader is offered a verdict`,
        );
      }
    },
  );

  await check("a page not visible to you is 404", async () => {
    const r = await b.get("/acceptance/nope");
    expect(r.status === 404, `status ${r.status}`);
  });

  const page = `/acceptance/atlas/pull/${r1.number}`;
  const outcome = (r: Page) => new URL(r.location!, BASE).searchParams;
  /** The redirect's `done` or `failed` message, "" where there is none. */
  const said = (r: Page, key: "done" | "failed"): string =>
    outcome(r).get(key) ?? "";

  await check(
    "comment through the UI reaches the review and the author's feed",
    async () => {
      const r = await b.post(page, {
        action: "comment",
        body: "Mention RFC 4180 too.",
      });
      expect(said(r, "done") !== "", `no success: ${r.location}`);
      const cs = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/issues/${r1.number}/comments`,
      );
      expect(
        cs.some(
          (c) => c.user.login === "ada" && c.body === "Mention RFC 4180 too.",
        ),
        "comment missing",
      );
      // The repository's events, as its writer builder reads them (GitHub's IssueCommentEvent).
      const fromAda = (e: { type: string; actor: { login: string } }) =>
        e.type === "IssueCommentEvent" && e.actor.login === "ada";
      const ev = await until(
        () =>
          api<{ type: string; actor: { login: string } }[]>(
            "GET",
            "/api/v3/repos/acceptance/atlas/events?per_page=50",
            { auth: `Bearer ${builder.token}` },
          ),
        (ev) => ev.some(fromAda),
        "feed",
      );
      expect(ev.some(fromAda), "builder's feed lacks the comment");
    },
  );

  await check("reject, then approve, through the UI", async () => {
    let r = await b.post(page, { action: "reject" });
    expect(
      said(r, "failed").includes("Requesting changes takes a note"),
      `a reject without a reason was accepted: ${r.location}`,
    );
    r = await b.post(page, {
      action: "verdict",
      verdict: "reject",
      body: "Not yet.",
    });
    expect(said(r, "done") !== "", `reject failed: ${r.location}`);
    expect(
      (
        await api<Pull>(
          "GET",
          `/api/v3/repos/acceptance/atlas/pulls/${r1.number}`,
        )
      ).review_state === "rejected",
      "not rejected",
    );
    r = await b.post(page, { action: "approve" });
    expect(said(r, "done") !== "", `approve failed: ${r.location}`);
    expect(
      (
        await api<Pull>(
          "GET",
          `/api/v3/repos/acceptance/atlas/pulls/${r1.number}`,
        )
      ).review_state === "approved",
      "not approved",
    );
  });

  await check(
    "merge through the UI moves main, attributed to the approver",
    async () => {
      const r = await b.post(page, { action: "merge" });
      const done = outcome(r).get("done") ?? "";
      const d = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r1.number}`,
      );
      // Reads as a sentence: "Merged into main as 1a2b3c4d." (the method only when it's a fast-forward).
      const as = `Merged into main as ${String(d.merge_commit_sha).slice(0, 8)}`;
      expect(
        done === `${as}.` || done === `${as}, a fast-forward.`,
        `merge outcome reads "${done}" (${r.location})`,
      );
      expect(
        d.merged && d.review_state === "merged" && d.merged_by?.login === "ada",
        `state ${d.review_state} by ${d.merged_by?.login}`,
      );
      const log = await api<{ agent: string; ref: string; new: string }[]>(
        "GET",
        "/acceptance/repos/atlas/log",
      );
      const last = log.at(-1)!;
      expect(
        last.agent === "ada" &&
          last.ref === "refs/heads/main" &&
          last.new === d.merge_commit_sha,
        `log ${JSON.stringify(last)}`,
      );
      const shown = await b.get(r.location!);
      expect(
        shown.html.includes("Merged") &&
          shown.html.includes("data-focus-on-load"),
        "outcome not shown",
      );
    },
  );

  await check(
    "kept tips: a branch's history offers Restore…, a taken new-branch name is refused beside its field, a deleted branch comes back from Branches; axe-clean",
    async () => {
      // keep: builder force-pushes tips and deletes gone (docs/api/archived-refs.md).
      const { url: keepUrl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        {
          body: { name: "keep", writers: ["builder"], readers: [] },
        },
      );
      const kr = keepUrl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const kw = join(tmp, "keep");
      await git(tmp, "init", "-q", "-b", "main", kw);
      writeFileSync(join(kw, "a.txt"), "one\n");
      await git(kw, "add", ".");
      await git(kw, "commit", "-qm", "One");
      await git(kw, "push", "-q", kr, "main", "main:tips", "main:gone");
      writeFileSync(join(kw, "a.txt"), "two\n");
      await git(kw, "commit", "-qam", "Two");
      await git(kw, "push", "-q", kr, "main:tips");
      await git(kw, "reset", "-q", "--hard", "HEAD~1");
      writeFileSync(join(kw, "a.txt"), "three\n");
      await git(kw, "commit", "-qam", "Three");
      await git(kw, "push", "-q", "-f", kr, "HEAD:tips");
      await git(kw, "push", "-q", kr, ":gone");
      const kept = await api<{ name: string; ref: string; sha: string }[]>(
        "GET",
        "/api/v3/repos/acceptance/keep/archived-refs",
      );
      const tip = must(
        kept.find((k) => k.ref === "refs/heads/tips"),
        "tips's kept tip",
      );
      const gone = must(
        kept.find((k) => k.ref === "refs/heads/gone"),
        "gone's kept tip",
      );

      const history = "/acceptance/keep/activity?ref=refs%2Fheads%2Ftips";
      const h = await b.get(history);
      expect(
        h.status === 200 &&
          h.html.includes("Restore…") &&
          h.html.includes("force push") &&
          h.html.includes("Kept until"),
        "the history offers Restore…",
      );
      await audit(history, h.html);
      const ask = `${history}&confirm=restore&archive=${encodeURIComponent(tip.name)}`;
      const c = await b.get(ask);
      expect(
        c.html.includes(`Restore tips to ${tip.sha.slice(0, 8)}?`),
        "the confirmation names the tip",
      );
      await audit(ask, c.html);

      const taken = await b.post(history, {
        action: "restore",
        archive: tip.name,
        sha: tip.sha,
        to: "new",
        branch: "main",
      });
      expect(
        taken.status === 200 &&
          taken.html.includes("main already exists") &&
          taken.html.includes('id="restore-name-error"') &&
          taken.html.includes(`tips-restored-${tip.sha.slice(0, 7)}`),
        `a taken name: ${taken.status}`,
      );

      const back = await b.post(history, {
        action: "restore",
        archive: tip.name,
        sha: tip.sha,
        to: "here",
      });
      expect(
        said(back, "done").startsWith(
          `Restored. tips points at ${tip.sha.slice(0, 8)} again.`,
        ),
        `restore reads "${said(back, "done")}"`,
      );

      const branches = "/acceptance/keep/branches";
      const listed = await b.get(branches);
      expect(
        listed.html.includes("Deleted branches") &&
          listed.html.includes(">gone<"),
        "Branches lists the deleted branch",
      );
      await audit(branches, listed.html);
      const revived = await b.post(branches, {
        action: "restore",
        archive: gone.name,
        sha: gone.sha,
        to: "here",
        deleted: "1",
      });
      expect(
        said(revived, "done") ===
          `Restored. gone is back, at ${gone.sha.slice(0, 8)}.`,
        `deleted restore reads "${said(revived, "done")}"`,
      );
      const after = await b.get(branches);
      expect(
        after.html.includes("No branches deleted in the last 90 days"),
        "nothing left deleted",
      );

      // Remove a commit: asking only starts a look, so the repository is left as it was.
      const removals = "/acceptance/keep/activity/removals";
      // Where it used to be, which pushes' messages and comments link to: sent on.
      const was = await b.get("/acceptance/keep/log/removals");
      expect(was.status === 301, `the old address: ${was.status}`);
      const form = await b.get(removals);
      expect(
        form.status === 200 && form.html.includes("First, change the secret"),
        `the removal form: ${form.status}`,
      );
      await audit(removals, form.html);
      const asked = await b.post(removals, { commit: tip.sha });
      expect(
        asked.status === 303 &&
          (asked.location ?? "").startsWith(`${removals}/`),
        `asking a removal: ${asked.status} ${asked.location}`,
      );
      const removal = await b.get(asked.location!);
      expect(removal.status === 200, `the removal: ${removal.status}`);
      await audit(asked.location!, removal.html);
    },
  );

  await check(
    "pushes in a row to a pull request's head are one line in its conversation, with Compare; a force push is its own; axe-clean",
    async () => {
      const { url } = await api<{ url: string }>("POST", "/acceptance/repos", {
        body: { name: "pushes", writers: ["builder"], readers: [] },
      });
      const r = url.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const w = join(tmp, "pushes");
      await git(tmp, "init", "-q", "-b", "main", w);
      writeFileSync(join(w, "a.txt"), "zero\n");
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "Zero");
      await git(w, "push", "-q", r, "main", "main:work");
      await git(w, "switch", "-q", "-c", "work");
      writeFileSync(join(w, "a.txt"), "one\n");
      await git(w, "commit", "-qam", "One");
      await git(w, "push", "-q", r, "work");
      const pr = await api<Pull>(
        "POST",
        "/api/v3/repos/acceptance/pushes/pulls",
        {
          auth: `Bearer ${builder.token}`,
          body: { title: "Count to three", head: "work", base: "main" },
        },
      );
      const tips: string[] = [];
      for (const n of ["two", "three", "four"]) {
        writeFileSync(join(w, "a.txt"), `${n}\n`);
        await git(w, "commit", "-qam", n);
        await git(w, "push", "-q", r, "work");
        tips.push((await git(w, "rev-parse", "HEAD")).trim());
      }
      await git(w, "reset", "-q", "--hard", "HEAD~1");
      writeFileSync(join(w, "a.txt"), "three, again\n");
      await git(w, "commit", "-qam", "Three again");
      await git(w, "push", "-q", "-f", r, "work");
      const at = `/acceptance/pushes/pull/${String(pr.number)}`;
      const page = await until(
        () => b.get(at),
        (x) => x.html.includes("force-pushed"),
        "the pushes in its conversation",
      );
      const first = tips[0]!;
      const last = tips[2]!;
      expect(
        page.html.includes("pushed 3 times") &&
          page.html.includes(last.slice(0, 7)) &&
          !page.html.includes(`commit/${first}`),
        "three pushes in a row are one line, up to the last",
      );
      expect(
        /href="[^"]*\/compare\?base=[0-9a-f]{40}&amp;head=[0-9a-f]{40}"[^>]*>Compare</.test(
          page.html,
        ),
        "the line compares the head before the first push with the last",
      );
      await audit(at, page.html);
    },
  );

  await check(
    "merge queue: Add to merge queue and Remove from queue through the PR page's forms; a reader is told why; the queue page empties as it lands; axe-clean",
    async () => {
      await seedMq();
      const [q1, q2] = mqPulls.map((p) => `/acceptance/mq/pull/${p.number}`);
      if (q1 === undefined || q2 === undefined)
        throw new Error(`two mq pulls wanted, ${mqPulls.length} made`);
      let r = await b.post(q2, { action: "enqueue" });
      expect(
        outcome(r).get("done") ===
          "Added to the main merge queue, 2nd in line.",
        `enqueue reads "${outcome(r).get("done")}" (${r.location})`,
      );
      let page = await b.get(r.location!);
      expect(
        shows(page.html, "in line for main") &&
          page.html.includes("Remove from queue"),
        "queued state not shown",
      );
      let list = await b.get("/acceptance/mq/queue/main");
      expect(
        list.html.includes("2 in line") &&
          list.html.indexOf("Queue: add a.txt") <
            list.html.indexOf("Queue: add b.txt"),
        "queue page order",
      );
      const queued: [path: string, html: string][] = [
        [q2, page.html],
        ["/acceptance/mq/queue/main", list.html],
      ];
      for (const [path, html] of queued) {
        const v = await audit(path, html);
        expect(v.length === 0, v.join("\n    "));
      }
      // A reader: no controls, the reason instead.
      const rb = browser();
      expect(
        (
          await rb.post("/signin", {
            name: AGENT_LOGIN("critic"),
            token: critic.token,
          })
        ).status === 303,
        "critic signs in",
      );
      const seen = await rb.get(q1);
      expect(
        !seen.html.includes('value="dequeue"') &&
          /only who queued it/i.test(seen.html),
        "a reader is offered Remove from queue, or not told why",
      );
      // Out again, by hand: the timeline says so.
      r = await b.post(q2, { action: "dequeue", queued: "1" });
      expect(
        outcome(r).get("done") === "Removed from the merge queue.",
        `dequeue reads "${outcome(r).get("done")}"`,
      );
      page = await b.get(q2);
      expect(
        page.html.includes("removed this from the merge queue") &&
          page.html.includes("Add to merge queue"),
        "the removal isn't in the timeline, or Add to merge queue isn't offered again",
      );
      const v2 = await audit(q2, page.html);
      expect(v2.length === 0, v2.join("\n    "));
      // #1's merge group passes: it lands, and the queue page is empty.
      const g = await until(
        () =>
          api<{ entries: { merge_group: { head_sha: string } | null }[] }>(
            "GET",
            `${MQV}/merge-queue?branch=main`,
          ),
        (q) => (q.entries[0]?.merge_group ?? null) !== null,
        "merge group built",
      );
      await api(
        "POST",
        `${MQV}/statuses/${must(g.entries[0], "the queue's first entry").merge_group!.head_sha}`,
        { auth: asBuilder, body: { state: "success", context: "ci" } },
      );
      await until(
        () =>
          api<Pull>(
            "GET",
            `${MQV}/pulls/${must(mqPulls[0], "the first mq pull").number}`,
          ),
        (p) => p.merged,
        "#1 lands",
      );
      list = await b.get("/acceptance/mq/queue/main");
      expect(
        list.html.includes("Nothing is queued for main") &&
          list.html.includes("gh pr merge --auto"),
        "empty queue page",
      );
      const v3 = await audit("/acceptance/mq/queue/main", list.html);
      expect(v3.length === 0, v3.join("\n    "));
    },
  );

  await check(
    "Convert to draft and Ready for review, for whoever may edit it; a reader sees neither",
    async () => {
      const p2 = `/acceptance/atlas/pull/${r2.number}`;
      const draftOf = async () =>
        (
          await api<Pull>(
            "GET",
            `/api/v3/repos/acceptance/atlas/pulls/${r2.number}`,
          )
        ).draft;
      const open = await b.get(p2);
      expect(
        open.html.includes('value="draft"') &&
          !open.html.includes('value="ready"'),
        "an open pull request offers Convert to draft",
      );
      let r = await b.post(p2, { action: "draft" });
      expect(said(r, "done") === "Converted to draft.", `draft: ${r.location}`);
      expect((await draftOf()) === true, "not a draft");
      const shown = await b.get(r.location ?? p2);
      expect(
        shown.html.includes('value="ready"') &&
          !shown.html.includes('value="draft"'),
        "a draft offers Ready for review",
      );
      // Its author's move, as the API says (waiting_on: author), on the page, /pulls and the
      // Overview (the review index's rows carry draft). Escaped: the page's own text.
      const working = (h: string) =>
        h.includes("is still working on it") ||
        h.includes("Your draft: mark it ready for review");
      expect(
        working(shown.html),
        "the page says it's a draft, the author's move",
      );
      const esc = r2.title.replace(/&/g, "&amp;");
      const listed = await until(
        () => b.get("/pulls"),
        (x) => {
          const at = x.html.indexOf(esc);
          return at >= 0 && working(x.html.slice(at, at + 12000));
        },
        "/pulls lists the draft as its author's",
      );
      expect(listed.status === 200, "/pulls");
      // Home offers only what's ready for its reader: a draft is its author's still.
      const drafted = await b.get("/");
      expect(
        !(
          drafted.html.split('id="ready-h"')[1]?.split("</section>")[0] ?? ""
        ).includes(esc),
        "Home offers a draft as ready",
      );
      const v = await audit(p2, shown.html);
      expect(v.length === 0, v.join("\n    "));
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const read = await c.get(p2);
      expect(
        read.status === 200 && !read.html.includes('value="ready"'),
        "a reader is offered Ready for review",
      );
      const refused = await c.post(p2, { action: "ready" });
      expect(
        said(refused, "failed") !== "",
        `a reader marked it ready: ${refused.location}`,
      );
      expect((await draftOf()) === true, "a reader's post changed it");
      r = await b.post(p2, { action: "ready" });
      expect(
        said(r, "done") === "Marked ready for review.",
        `ready: ${r.location}`,
      );
      expect((await draftOf()) === false, "still a draft");
    },
  );

  await check(
    "a conflicting review shows its conflicts and refuses to merge",
    async () => {
      const p2 = `/acceptance/atlas/pull/${r2.number}`;
      const a = await b.post(p2, { action: "verdict", verdict: "approve" });
      expect(said(a, "done") !== "", `approve failed: ${a.location}`);
      const m = await b.post(p2, { action: "merge" });
      const d = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}`,
      );
      expect(!d.merged, "conflicting review merged");
      const shown = await b.get(m.location ?? p2);
      expect(
        /conflict/i.test(shown.html) && shown.html.includes("README.md"),
        `conflict not shown (${m.location})`,
      );
      const v = await audit(p2, shown.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "Home leaves a conflicting review to its author: it isn't offered to merge or review",
    async () => {
      const home = await until(
        () => b.get("/"),
        (h) =>
          !(
            h.html.split('id="ready-h"')[1]?.split("</section>")[0] ?? ""
          ).includes(r2.title),
        "the conflicting review off Ready for you",
      );
      const v = await audit("/", home.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "mark as seen empties 'since you last looked', on every device: the marker is the person's, not a cookie",
    async () => {
      // Home offers "I'm caught up" once an agent ada answers for has said something: one of her own
      // says so here, so this doesn't rest on an earlier check having got that far.
      const ada$ = { auth: `Bearer ${ada.token}` };
      const noter = await api<{ token: string }>(
        "POST",
        "/api/v3/user/agents",
        {
          ...ada$,
          body: { name: "noter" },
        },
      );
      await api("POST", "/api/v3/user/statuses", {
        auth: `Bearer ${noter.token}`,
        body: { text: "Reading the notes." },
      });
      const home = await b.get("/");
      const at = /name="at" value="(\d+)"/.exec(home.html)?.[1];
      expect(at !== undefined, "no mark-as-seen form");
      const r = await b.post("/seen", { at });
      expect(r.status === 303, `mark as seen: ${r.status}`);
      expect(
        (await b.get("/")).html.includes("nothing is new."),
        "still shows old activity",
      );
      // A second session for the same person (another device) has caught up too.
      const other = browser();
      await other.post("/signin", { name: "ada", token: ada.token });
      expect(
        (await other.get("/")).html.includes("nothing is new."),
        "another session still shows old activity",
      );
    },
  );

  await check(
    "a review whose author owes an answer is 'waiting on the author', not 'awaiting a verdict', until the author pushes again",
    async () => {
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "notes", "FETCH_HEAD");
      writeFileSync(join(w, "NOTES.md"), "Dialects: RFC 4180.\n");
      await git(w, "add", "NOTES.md");
      await git(w, "commit", "-qm", "Add notes");
      await git(
        w,
        "push",
        "-q",
        remote,
        "HEAD:refs/for/main%topic=notes",
        "-o",
        "title=Add dialect notes",
      );
      const r3 = (
        await api<Pull[]>(
          "GET",
          "/api/v3/repos/acceptance/atlas/pulls?state=all",
        )
      ).find((r) => r.title === "Add dialect notes");
      expect(r3 !== undefined, "third review not opened");
      // Home offers what someone meant for its reader (lib/ready-list.ts): builder asks for ada's review.
      await api(
        "POST",
        `/api/v3/repos/acceptance/atlas/pulls/${r3.number}/requested_reviewers`,
        {
          auth: `Bearer ${builder.token}`,
          body: { reviewers: ["ada"] },
        },
      );
      const section = (html: string, id: string) =>
        html.split(`id="${id}"`)[1]?.split("</section>")[0] ?? "";
      // The Overview reads the review index, which events reach through a queue: poll until it shows
      // the expected state (or 15 s), then assert on the last page read.
      const homeWhen = async (ok: (h: Page) => boolean) => {
        let last: Page | undefined;
        await until(
          async () => (last = await b.get("/")),
          ok,
          "Overview",
        ).catch(() => {});
        return last!;
      };
      const awaiting = (h: Page) =>
        section(h.html, "ready-h").includes("Add dialect notes");
      let home = await homeWhen(awaiting);
      expect(awaiting(home), "a fresh review isn't awaiting a verdict");
      const asked = await b.post(`/acceptance/atlas/pull/${r3.number}`, {
        action: "comment",
        body: "Which other dialects?",
      });
      expect(said(asked, "done") !== "", `comment failed: ${asked.location}`);
      // Waiting on its author, it's off Home: nothing there is for ada to do.
      home = await homeWhen((h: Page) => !awaiting(h));
      expect(!awaiting(home), "still ready for ada after she asked a question");
      const v = await audit("/", home.html);
      expect(v.length === 0, v.join("\n    "));
      // The author answers with a new revision: the review is the reviewers' move again.
      writeFileSync(join(w, "NOTES.md"), "Dialects: RFC 4180 and TSV.\n");
      await git(w, "commit", "-qam", "Notes: TSV too");
      await git(w, "push", "-q", remote, "HEAD:refs/for/main%topic=notes");
      home = await homeWhen(awaiting);
      expect(
        awaiting(home),
        "the author's new revision didn't hand it back to the reviewer",
      );
    },
  );

  await check(
    "a review whose required check fails waits on its author, with the check named, and isn't offered for approval",
    async () => {
      const A = "/api/v3/repos/acceptance/atlas";
      await api("PUT", `${A}/branches/main/protection`, {
        body: {
          required_status_checks: { strict: false, contexts: ["lint"] },
          required_pull_request_reviews: null,
          enforce_admins: false,
          restrictions: null,
        },
      });
      try {
        await git(w, "fetch", "-q", remote, "main");
        await git(w, "checkout", "-q", "-B", "lint", "FETCH_HEAD");
        writeFileSync(join(w, "LINT.md"), "Lint: on.\n");
        await git(w, "add", "LINT.md");
        await git(w, "commit", "-qm", "Turn lint on");
        await git(
          w,
          "push",
          "-q",
          remote,
          "HEAD:refs/for/main%topic=lint",
          "-o",
          "title=Turn lint on",
        );
        const sha = (await git(w, "rev-parse", "HEAD")).trim();
        const lintPull = (
          await api<Pull[]>("GET", `${A}/pulls?state=open&per_page=100`)
        ).find((p) => p.title === "Turn lint on");
        expect(lintPull !== undefined, "the lint pull request not opened");
        // Home offers what someone meant for its reader (lib/ready-list.ts): builder asks for ada's review.
        await api(
          "POST",
          `/api/v3/repos/acceptance/atlas/pulls/${lintPull.number}/requested_reviewers`,
          {
            auth: `Bearer ${builder.token}`,
            body: { reviewers: ["ada"] },
          },
        );
        const status = (state: string) =>
          api("POST", `${A}/statuses/${sha}`, {
            auth: `Bearer ${builder.token}`,
            body: {
              state,
              context: "lint",
              target_url: "https://ci.example/lint/1",
            },
          });
        const section = (html: string, id: string) =>
          html.split(`id="${id}"`)[1]?.split("</section>")[0] ?? "";
        const homeWhen = async (ok: (h: Page) => boolean) => {
          let last: Page | undefined;
          await until(
            async () => (last = await b.get("/")),
            ok,
            "Overview",
          ).catch(() => {});
          return last!;
        };
        await status("failure");
        const blocked = (h: Page) =>
          !section(h.html, "ready-h").includes("Turn lint on");
        let home = await homeWhen(blocked);
        // The merge box, for a reviewer the rule binds (admins enforced): failing checks lead it, and
        // it never asks for an approval under them, with a review rule or without one (the approval
        // isn't what's blocking; design's review of 0cdb74f).
        const nLint = (
          await api<Pull[]>("GET", `${A}/pulls?state=open&per_page=100`)
        ).find((p) => p.title === "Turn lint on")?.number;
        const box = async (reviews: boolean) => {
          await api("PUT", `${A}/branches/main/protection`, {
            body: {
              required_status_checks: { strict: false, contexts: ["lint"] },
              required_pull_request_reviews: reviews
                ? { required_approving_review_count: 1 }
                : null,
              enforce_admins: true,
              restrictions: null,
            },
          });
          const html = (await b.get(`/acceptance/atlas/pull/${nLint}`)).html;
          return (/<section[^>]*id="merge"[\s\S]*?<\/p>/.exec(html)?.[0] ?? "")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ");
        };
        const bare = await box(false);
        const reviewed = await box(true);
        await api("PUT", `${A}/branches/main/protection`, {
          body: {
            required_status_checks: { strict: false, contexts: ["lint"] },
            required_pull_request_reviews: null,
            enforce_admins: false,
            restrictions: null,
          },
        });
        expect(
          bare.includes("Required checks are failing") &&
            !bare.includes("Your approval would count") &&
            reviewed.includes("Required checks are failing") &&
            !reviewed.includes("Your approval would count"),
          `"Your approval would count" never under failing checks: without a review rule "${bare}", with one "${reviewed}"`,
        );
        expect(
          blocked(home),
          "a review whose required check fails is offered for a verdict",
        );
        const v = await audit("/", home.html);
        expect(v.length === 0, v.join("\n    "));
        // The check passes: the review is the reviewers' move again, and Signals says so.
        await status("success");
        const back = (h: Page) =>
          section(h.html, "ready-h").includes("Turn lint on") &&
          section(h.html, "ready-h").includes("checks pass");
        home = await homeWhen(back);
        expect(
          back(home),
          'after the check passed, the review isn\'t awaiting a verdict with "checks pass" in Signals',
        );
        // The rule asks for a check and no reviews: with the check green, the merge box says it's ready,
        // and never that main needs an approval (githost-product's hand pass on 46b4330c).
        const n = (
          await api<Pull[]>("GET", `${A}/pulls?state=open&per_page=100`)
        ).find((p) => p.title === "Turn lint on")?.number;
        expect(n !== undefined, "the lint pull request");
        const pr = await b.get(`/acceptance/atlas/pull/${n}`);
        expect(
          pr.html.includes("Ready to merge") &&
            !/needs one|approving review of this head is required|Review required/.test(
              pr.html,
            ),
          `a rule without reviews: merge box ${pr.html.includes("Ready to merge") ? "ready" : "not ready"}, and no approval asked for (${/needs one|needs an approving review|Review required/.exec(pr.html)?.[0] ?? "none"})`,
        );
      } finally {
        await api("DELETE", `${A}/branches/main/protection`).catch(() => {});
      }
    },
  );

  await check(
    "a reader agent can sign in, read and comment, but isn't offered a verdict",
    async () => {
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const r = await c.get(`/acceptance/atlas/pull/${r2.number}`);
      expect(r.status === 200, `status ${r.status}`);
      expect(
        !r.html.includes('value="APPROVE"') &&
          !r.html.includes('value="REQUEST_CHANGES"'),
        "verdict offered to a reader",
      );
      expect(
        r.html.includes("Only people with write access"),
        "no reason shown for the withheld verdict",
      );
      const p = await c.post(`/acceptance/atlas/pull/${r2.number}`, {
        action: "comment",
        body: "Rebase onto main, please.",
      });
      expect(said(p, "done") !== "", `comment failed: ${p.location}`);
    },
  );

  // The next two checks act as hale, a second administrator with a session of its own: the person
  // a retired agent's work is handed back to, and one whose approval no earlier check has touched.
  const hale = await principal(adaClaimed.session, {
    kind: "user",
    name: "hale",
    admin: true,
  });
  // A site administrator reads only what she's granted: hale administers atlas, as ada does.
  await grant("atlas", hale, "admin");
  const hb = browser();
  await hb.post("/signin", { name: "hale", token: hale.token });

  await check(
    "once you've approved its head, the Review sheet folds to one row with Review again; a push brings the sheet back; axe-clean",
    async () => {
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "fold", "FETCH_HEAD");
      writeFileSync(join(w, "FOLD.md"), "One.\n");
      await git(w, "add", "FOLD.md");
      await git(w, "commit", "-qm", "Add fold notes");
      await git(
        w,
        "push",
        "-q",
        remote,
        "HEAD:refs/for/main%topic=fold",
        "-o",
        "title=Fold the review sheet",
      );
      const n = (
        await api<Pull[]>(
          "GET",
          "/api/v3/repos/acceptance/atlas/pulls?state=open",
        )
      ).find((p) => p.title === "Fold the review sheet")?.number;
      expect(n !== undefined, "the fold pull request");
      const path = `/acceptance/atlas/pull/${n}`;
      const sheet = (html: string) =>
        html.split('id="review"')[1]?.split("</section>")[0] ?? "";
      let page = await hb.get(path);
      expect(
        !sheet(page.html).includes("You approved") &&
          sheet(page.html).includes('value="APPROVE"') &&
          !sheet(page.html).includes("<details"),
        "before approving, the full sheet with Approve",
      );
      const r = await hb.post(path, { action: "approve" });
      expect(outcome(r).has("done"), `approve failed: ${r.location}`);
      const head = (await git(w, "rev-parse", "HEAD")).trim();
      page = await hb.get(path);
      const folded = sheet(page.html);
      expect(
        new RegExp(
          `You approved <a [^>]*href="/acceptance/atlas/commit/${head}"[^>]*>${head.slice(0, 7)}`,
        ).test(folded) &&
          /<time [^>]*>[^<]+<\/time>/.test(folded) &&
          /<details class="rf-again[^"]*"[^>]*>\s*<summary[^>]*>Review again<\/summary>/.test(
            folded,
          ),
        `folded: "You approved <sha> · <time>" and a closed Review again (${folded.slice(0, 600)})`,
      );
      expect(
        !folded.includes('value="APPROVE"') &&
          folded.includes('value="REQUEST_CHANGES"') &&
          folded.includes('value="ASK"'),
        "under Review again: the rest of the sheet, without Approve",
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
      // A push moves the head: the full sheet is back, Approve offered again.
      writeFileSync(join(w, "FOLD.md"), "Two.\n");
      await git(w, "commit", "-qam", "Fold notes: two");
      await git(w, "push", "-q", remote, "HEAD:refs/for/main%topic=fold");
      const next = (await git(w, "rev-parse", "HEAD")).trim();
      await until(
        () => api<Pull>("GET", `/api/v3/repos/acceptance/atlas/pulls/${n}`),
        (p) => p.head.sha === next,
        "the new head",
      );
      page = await hb.get(path);
      expect(
        !sheet(page.html).includes("You approved") &&
          sheet(page.html).includes('value="APPROVE"'),
        "after a push, the full sheet with Approve",
      );
      await hb.post(path, { action: "close" });
    },
  );

  await check(
    "Reviewers: the sidebar requests and withdraws review requests (requested_reviewers), axe-clean",
    async () => {
      // rex reads atlas, so may be asked for a review; hale (an admin) does the asking.
      const rex = await principal(adaClaimed.session, {
        kind: "user",
        name: "rex",
      });
      await grant("atlas", rex, "pull");
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "handon", "FETCH_HEAD");
      writeFileSync(join(w, "HANDON.md"), "One.\n");
      await git(w, "add", "HANDON.md");
      await git(w, "commit", "-qm", "Add hand-on notes");
      await git(
        w,
        "push",
        "-q",
        remote,
        "HEAD:refs/for/main%topic=handon",
        "-o",
        "title=Hand a review on",
      );
      const n = (
        await api<Pull[]>(
          "GET",
          "/api/v3/repos/acceptance/atlas/pulls?state=open",
        )
      ).find((p) => p.title === "Hand a review on")?.number;
      expect(n !== undefined, "the hand-on pull request");
      const path = `/acceptance/atlas/pull/${n}`;
      const asked = async () =>
        (
          await api<{ requested_reviewers: { login: string }[] }>(
            "GET",
            `/api/v3/repos/acceptance/atlas/pulls/${n}`,
          )
        ).requested_reviewers
          .map((u) => u.login)
          .sort();
      const side = (html: string) =>
        html.split('id="side-reviewers"')[1]?.split("</section>")[0] ?? "";
      // The sidebar's Request: hale ticks herself, then Apply.
      let r = await hb.post(path, { action: "reviewers", reviewer: "hale" });
      expect(
        said(r, "done").includes("Requested a review from hale"),
        `request: ${r.location}`,
      );
      expect(
        JSON.stringify(await asked()) === '["hale"]',
        `asked: ${JSON.stringify(await asked())}`,
      );
      let page = await hb.get(path);
      expect(
        side(page.html).includes("review requested") &&
          side(page.html).includes(
            'aria-label="Withdraw the request from hale"',
          ) &&
          side(page.html).includes('value="reviewers"'),
        `the sidebar shows hale asked, with Withdraw and Request (${side(page.html).slice(0, 400)})`,
      );
      // Request again from the sidebar (rex too), then withdraw hale's.
      r = await hb.post(path, { action: "request_review", reviewer: "rex" });
      expect(
        said(r, "done").includes("Requested a review from rex"),
        `add rex: ${r.location}`,
      );
      r = await hb.post(path, {
        action: "request_review",
        reviewer: "hale",
        mode: "withdraw",
      });
      expect(
        JSON.stringify(await asked()) === '["rex"]',
        `asked after withdrawing hale: ${JSON.stringify(await asked())}`,
      );
      // A swap that's refused (its author can't review it) leaves rex asked.
      const { user } = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${n}`,
      );
      r = await hb.post(path, {
        action: "reviewers",
        reviewer: user.login,
        requested: "rex",
      });
      expect(said(r, "failed") !== "", `asking the author: ${r.location}`);
      expect(
        JSON.stringify(await asked()) === '["rex"]',
        `asked after a refused swap: ${JSON.stringify(await asked())}`,
      );
      // The review form's Ask: hale, asked, hands her review on to rex, and what she typed is her
      // comment. Refused (the author), she stays asked and nothing is posted.
      await hb.post(path, {
        action: "request_review",
        reviewer: "rex",
        mode: "withdraw",
      });
      await hb.post(path, { action: "request_review", reviewer: "hale" });
      page = await hb.get(path);
      expect(
        page.html.includes('name="handing_on" value="hale"') &&
          page.html.includes("A review request, in your place"),
        "the form says the review asked for goes in place of hale's",
      );
      const comments = async () =>
        (
          await api<{ body: string }[]>(
            "GET",
            `/api/v3/repos/acceptance/atlas/issues/${n}/comments`,
          )
        ).map((c) => c.body);
      const handOn = (to: string) =>
        hb.post(path, {
          action: "review",
          event: "ASK",
          handing_on: "hale",
          reviewer: to,
          body: "Rex knows these notes.",
        });
      r = await handOn(user.login);
      expect(said(r, "failed") !== "", `handing to the author: ${r.location}`);
      expect(
        JSON.stringify(await asked()) === '["hale"]' &&
          (await comments()).length === 0,
        `after a refused hand-on: ${JSON.stringify([await asked(), await comments()])}`,
      );
      r = await handOn("rex");
      expect(
        said(r, "done").includes("from rex. Your own request is withdrawn."),
        `hand on: ${r.location}`,
      );
      expect(
        JSON.stringify(await asked()) === '["rex"]' &&
          JSON.stringify(await comments()) === '["Rex knows these notes."]',
        `after handing on: ${JSON.stringify([await asked(), await comments()])}`,
      );
      // Withdraw from the sidebar: nobody's asked.
      r = await hb.post(path, {
        action: "request_review",
        reviewer: "rex",
        mode: "withdraw",
      });
      expect(
        said(r, "done").includes("Withdrew the request from rex"),
        `withdraw: ${r.location}`,
      );
      expect(
        (await asked()).length === 0,
        `asked after withdraw: ${JSON.stringify(await asked())}`,
      );
      page = await hb.get(path);
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
      await hb.post(path, { action: "close" });
    },
  );

  await check(
    "a review that was asked for says it was sent: approve and request changes, each sent directly and by finishing a pending review",
    async () => {
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "asked", "FETCH_HEAD");
      writeFileSync(join(w, "ASKED.md"), "One.\n");
      await git(w, "add", "ASKED.md");
      await git(w, "commit", "-qm", "Add notes to review");
      await git(
        w,
        "push",
        "-q",
        remote,
        "HEAD:refs/for/main%topic=asked",
        "-o",
        "title=Notes someone is asked to review",
      );
      const n = (
        await api<Pull[]>(
          "GET",
          "/api/v3/repos/acceptance/atlas/pulls?state=open",
        )
      ).find((p) => p.title === "Notes someone is asked to review")?.number;
      expect(n !== undefined, "the pull request to review");
      const path = `/acceptance/atlas/pull/${n}`;
      for (const pending of [false, true])
        for (const [event, done] of [
          ["REQUEST_CHANGES", pending ? "Review sent" : "Feedback sent."],
          ["APPROVE", "Approved"],
        ] as const) {
          const what = `${event}${pending ? ", pending" : ""}`;
          await hb.post(path, { action: "request_review", reviewer: "hale" });
          if (pending)
            await hb.post(`${path}/files`, {
              action: "line-comment",
              mode: "review",
              path: "ASKED.md",
              line: "1",
              side: "RIGHT",
              body: "One what?",
            });
          // Everything the page's own form sends, as a browser would.
          const form =
            (await hb.get(path)).html
              .split('class="rf-form"')[1]
              ?.split("</form>")[0] ?? "";
          const hidden = Object.fromEntries(
            [
              ...form.matchAll(
                /<input type="hidden" name="([^"]+)" value="([^"]*)"/g,
              ),
            ].map((m) => [m[1] ?? "", m[2] ?? ""]),
          );
          expect(
            hidden["action"] === "review" && "pending" in hidden === pending,
            `${what}: the form sends ${JSON.stringify(hidden)}`,
          );
          const r = await hb.post(path, {
            ...hidden,
            event,
            body: "Say one what.",
          });
          expect(
            said(r, "failed") === "" && said(r, "done").startsWith(done),
            `${what}: ${r.location}`,
          );
          const { requested_reviewers: left } = await api<{
            requested_reviewers: unknown[];
          }>("GET", `/api/v3/repos/acceptance/atlas/pulls/${n}`);
          expect(left.length === 0, `${what}: hale is still asked`);
        }
      await hb.post(path, { action: "close" });
    },
  );

  await check(
    "Edit a file: two people with it open both keep their text; the same lines reopen the editor on both edits",
    async () => {
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "editing", "FETCH_HEAD");
      writeFileSync(join(w, "PAIR.md"), "one\ntwo\nthree\nfour\nfive\n");
      writeFileSync(join(w, "WINDOWS.txt"), "a\r\nb\r\nc\r\nd\r\n");
      writeFileSync(join(w, "go.sh"), "echo go\n", { mode: 0o755 });
      await git(w, "add", "PAIR.md", "WINDOWS.txt", "go.sh");
      await git(w, "commit", "-qm", "Files to edit");
      await git(w, "push", "-q", remote, "HEAD:refs/heads/editing");
      const R = "/acceptance/atlas";
      const at = (path: string) => `${R}/edit?ref=editing&path=${path}`;
      const held = (html: string, k: string) =>
        new RegExp(`name="${k}" value="([^"]*)"`).exec(html)?.[1] ?? "";
      // git() trims what it answers: the last newline isn't compared here.
      const now = async (path: string) => {
        await git(w, "fetch", "-q", remote, "editing");
        return git(w, "show", `FETCH_HEAD:${path}`);
      };
      const commit = (html: string, path: string, content: string) => ({
        base: held(html, "base"),
        eol: held(html, "eol"),
        name: path,
        // As a browser posts a textarea.
        content: content.replace(/\n/g, "\r\n"),
        summary: "",
        description: "",
        target: "direct",
      });
      const page = await b.get(`${R}/blob?ref=editing&path=PAIR.md`);
      expect(page.html.includes('aria-label="Edit this file"'), "no pencil");

      // Both open it. hale commits its last line, then ada its first: both are kept.
      const ada = await b.get(at("PAIR.md"));
      const hale = await hb.get(at("PAIR.md"));
      expect(
        ada.status === 200 && hale.status === 200,
        `opens: ${ada.status}, ${hale.status}`,
      );
      const v = await audit(at("PAIR.md"), ada.html);
      expect(v.length === 0, v.join("\n    "));
      let r = await hb.post(
        at("PAIR.md"),
        commit(hale.html, "PAIR.md", "one\ntwo\nthree\nfour\nFIVE\n"),
      );
      expect(
        said(r, "done").startsWith("Committed "),
        `hale's commit: ${r.status} ${r.location}`,
      );
      r = await b.post(
        at("PAIR.md"),
        commit(ada.html, "PAIR.md", "ONE\ntwo\nthree\nfour\nfive\n"),
      );
      expect(
        said(r, "done").includes("it has both edits"),
        `ada's commit: ${r.status} ${r.location}`,
      );
      expect(
        (await now("PAIR.md")) === "ONE\ntwo\nthree\nfour\nFIVE",
        `merged: ${JSON.stringify(await now("PAIR.md"))}`,
      );

      // The same line: nothing is written, and the editor has both.
      const a2 = await b.get(at("PAIR.md"));
      const h2 = await hb.get(at("PAIR.md"));
      await hb.post(
        at("PAIR.md"),
        commit(h2.html, "PAIR.md", "ONE\ntwo\nHALE\nfour\nFIVE\n"),
      );
      r = await b.post(
        at("PAIR.md"),
        commit(a2.html, "PAIR.md", "ONE\ntwo\nADA\nfour\nFIVE\n"),
      );
      expect(
        r.status === 200 && r.html.includes("Not committed yet."),
        `overlap: ${r.status} ${r.location}`,
      );
      expect(
        /hale changed this file/.test(r.html),
        "doesn't say whose the other commit is",
      );
      expect(
        r.html.includes('<pre tabindex="0"') &&
          r.html.includes("HALE") &&
          r.html.includes("ADA"),
        "doesn't show both edits",
      );
      expect(
        (await now("PAIR.md")).includes("HALE"),
        "hale's commit was overwritten",
      );
      const ov = await audit(at("PAIR.md"), r.html);
      expect(ov.length === 0, ov.join("\n    "));
      // Reviewed and committed from there, it lands over hale's.
      r = await b.post(
        at("PAIR.md"),
        commit(r.html, "PAIR.md", "ONE\ntwo\nHALE and ADA\nfour\nFIVE\n"),
      );
      expect(
        said(r, "done").startsWith("Committed "),
        `after review: ${r.status} ${r.location}`,
      );
      expect(
        (await now("PAIR.md")).includes("HALE and ADA"),
        "the reviewed text isn't there",
      );

      // A file kept in CRLF stays in it, and an edit by each still merges.
      const a3 = await b.get(at("WINDOWS.txt"));
      const h3 = await hb.get(at("WINDOWS.txt"));
      await hb.post(
        at("WINDOWS.txt"),
        commit(h3.html, "WINDOWS.txt", "a\nb\nc\nD\n"),
      );
      await b.post(
        at("WINDOWS.txt"),
        commit(a3.html, "WINDOWS.txt", "A\nb\nc\nd\n"),
      );
      expect(
        (await now("WINDOWS.txt")) === "A\r\nb\r\nc\r\nD",
        `CRLF: ${JSON.stringify(await now("WINDOWS.txt"))}`,
      );

      // A rename keeps the file executable.
      const a4 = await b.get(at("go.sh"));
      await b.post(at("go.sh"), commit(a4.html, "bin/run.sh", "echo go\n"));
      await git(w, "fetch", "-q", remote, "editing");
      const moved = await git(
        w,
        "ls-tree",
        "-r",
        "FETCH_HEAD",
        "--",
        "go.sh",
        "bin/run.sh",
      );
      expect(
        moved.startsWith("100755 ") &&
          moved.includes("bin/run.sh") &&
          !moved.includes("\tgo.sh"),
        `renamed: ${moved}`,
      );

      // Deleted while it was open: the text comes back, and commits as a new file.
      const a5 = await b.get(at("PAIR.md"));
      await git(w, "checkout", "-q", "-B", "editing", "FETCH_HEAD");
      await git(w, "rm", "-q", "PAIR.md");
      await git(w, "commit", "-qm", "Delete it");
      await git(w, "push", "-q", remote, "HEAD:refs/heads/editing");
      r = await b.post(
        at("PAIR.md"),
        commit(a5.html, "PAIR.md", "still mine\n"),
      );
      expect(
        r.status === 200 &&
          r.html.includes("was deleted or moved while you were editing it") &&
          r.html.includes("still mine"),
        `deleted: ${r.status} ${r.location}`,
      );
      r = await b.post(
        at("PAIR.md"),
        commit(r.html, "PAIR.md", "still mine\n"),
      );
      expect(
        (await now("PAIR.md")) === "still mine",
        `made again: ${r.status} ${r.location}`,
      );
    },
  );

  await check(
    "Create a file: from Add file, in a folder typed into its name; a name that's taken keeps the text",
    async () => {
      const R = "/acceptance/atlas";
      // Run alone (WEB_FOR, WEB_ONLY), the edit check before may not have made `editing` with PAIR.md. If it
      // has, this push isn't a fast-forward and is refused, and its branch stands.
      if (filtered) {
        await git(w, "fetch", "-q", remote, "main");
        await git(w, "checkout", "-q", "-B", "editing", "FETCH_HEAD");
        writeFileSync(join(w, "PAIR.md"), "one\ntwo\n");
        await git(w, "add", "PAIR.md");
        await git(w, "commit", "-qm", "A file whose name is taken");
        await git(w, "push", "-q", remote, "HEAD:refs/heads/editing").catch(
          () => undefined,
        );
      }
      const here = `${R}/edit?ref=editing&new=1`;
      const tree = await b.get(`${R}/tree?ref=editing`);
      expect(
        tree.html.includes("Create new file"),
        "the files don't offer Add file",
      );
      const fields = {
        base: "",
        eol: "lf",
        content: "Hello.\r\n",
        summary: "Say hello",
        description: "",
        target: "direct",
      };
      let r = await b.post(here, { ...fields, name: "PAIR.md" });
      expect(
        r.status === 200 &&
          r.html.includes("already a file at PAIR.md") &&
          r.html.includes("Hello."),
        `taken: ${r.status} ${r.location}`,
      );
      r = await b.post(here, { ...fields, name: "notes/hello.md" });
      expect(
        said(r, "done").startsWith("Committed "),
        `create: ${r.status} ${r.location}`,
      );
      // Not a writer's: an outsider is offered nothing, and a tag has no branch to commit to.
      const out = await browser().get(here);
      expect(
        out.status === 303 || out.status === 404,
        `signed out: ${out.status}`,
      );
    },
  );

  await check(
    "Upload files: one commit into the folder shown; a file someone changed since the page opened isn't replaced unseen",
    async () => {
      const R = "/acceptance/atlas";
      // Run alone (WEB_FOR, WEB_ONLY), the checks before haven't made `editing` with notes/hello.md.
      if (filtered) {
        await git(w, "fetch", "-q", remote, "main");
        await git(w, "checkout", "-q", "-B", "editing", "FETCH_HEAD");
        mkdirSync(join(w, "notes"), { recursive: true });
        writeFileSync(join(w, "notes", "hello.md"), "Hello.\n");
        await git(w, "add", "notes/hello.md");
        await git(w, "commit", "-qm", "A note to upload beside");
        await git(w, "push", "-q", "-f", remote, "HEAD:refs/heads/editing");
      }
      const tree = await b.get(`${R}/tree?ref=editing`);
      expect(tree.html.includes("Upload files"), "the files don't offer it");
      const here = `${R}/upload?ref=editing&path=${encodeURIComponent("notes")}`;
      const opened = (html: string) =>
        /name="opened" value="([^"]*)"/.exec(html)?.[1] ?? "";
      const form = (at: string, files: Record<string, string | Uint8Array>) => {
        const f = new FormData();
        f.set("opened", at);
        f.set("summary", "");
        f.set("description", "");
        f.set("target", "direct");
        for (const [name, content] of Object.entries(files))
          f.append(
            "files",
            new Blob([
              typeof content === "string"
                ? content
                : new Uint8Array(content).buffer,
            ]),
            name,
          );
        return f;
      };
      const now = async (path: string) => {
        await git(w, "fetch", "-q", remote, "editing");
        return git(w, "show", `FETCH_HEAD:${path}`);
      };
      const page = await b.get(here);
      expect(
        page.html.includes("hello.md"),
        "it doesn't know which names are taken",
      );
      let r = await b.post(
        here,
        form(opened(page.html), {
          "hello.md": "Hello again.\n",
          "dot.bin": new Uint8Array([0, 255, 1]),
        }),
      );
      expect(
        said(r, "done").endsWith("to editing: 2 files."),
        `upload: ${r.status} ${r.location}`,
      );
      expect((await now("notes/hello.md")) === "Hello again.", "not replaced");
      expect(
        (await git(w, "ls-tree", "-l", "FETCH_HEAD", "notes/dot.bin")).includes(
          " 3\t",
        ),
        "the binary file isn't the bytes sent",
      );
      // The page is still open from before that commit: hello.md isn't what it showed.
      r = await b.post(here, form(opened(page.html), { "hello.md": "Old.\n" }));
      expect(
        // Who changed it, linked to the file as it is now (ada's own commit, just before).
        r.status === 200 &&
          /> changed <a href="[^"]*notes%2Fhello\.md"[^>]*>notes\/hello\.md<\/a>\s*<time/.test(
            r.html,
          ),
        `stale: ${r.status} ${r.location}`,
      );
      expect((await now("notes/hello.md")) === "Hello again.", "written over");
      r = await b.post(here, form(opened(r.html), { "hello.md": "Mine.\n" }));
      expect(
        said(r, "done").startsWith("Committed "),
        `again: ${r.status} ${r.location}`,
      );
      r = await b.post(
        here,
        form(opened(page.html), { "big.bin": new Uint8Array(1 << 21) }),
      );
      expect(
        r.status === 200 && r.html.includes("more than 1 MiB"),
        `too large: ${r.status} ${r.location}`,
      );
      // Larger than that, as the page's script sends it (#286): the file streamed on its own first,
      // its worst case, then the commit naming it.
      const large = new Uint8Array(2 << 20).map((_, i) => i % 251);
      const sent = await b.send(`${R}/upload/file?ref=editing`, large);
      const up = (sent.status === 201 ? JSON.parse(sent.html) : {}) as {
        id?: string;
        size?: number;
      };
      expect(
        typeof up.id === "string" && up.size === large.length,
        `sent ahead: ${sent.status} ${sent.html.slice(0, 200)}`,
      );
      const staged = new FormData();
      staged.set("opened", opened(r.html));
      staged.set("summary", "");
      staged.set("description", "");
      staged.set("target", "direct");
      staged.set(
        "staged",
        JSON.stringify([{ name: "large.bin", id: up.id, size: large.length }]),
      );
      r = await b.post(here, staged);
      expect(
        said(r, "done").startsWith("Committed "),
        `staged: ${r.status} ${r.location}`,
      );
      await git(w, "fetch", "-q", remote, "editing");
      expect(
        (
          await git(w, "ls-tree", "-l", "FETCH_HEAD", "notes/large.bin")
        ).includes(` ${String(large.length)}\t`),
        "the staged file isn't the bytes sent",
      );
    },
  );

  await check(
    "Releases: drafted, edited, published and deleted from the pages; two people editing one lose neither's notes",
    async () => {
      const R = "/acceptance/atlas/releases";
      const list = await b.get(R);
      expect(
        list.html.includes(`${R}/new`),
        "the list doesn't offer a new release",
      );
      const fresh = await b.get(`${R}/new?tag=v9.0.0`);
      expect(
        fresh.status === 200 && fresh.html.includes('value="v9.0.0"'),
        `new: ${fresh.status}`,
      );
      const unescaped = (v: string) =>
        v.replace(
          /&(?:#39|#x27|quot|#34|amp);/g,
          (e) => ({ "&quot;": '"', "&#34;": '"', "&amp;": "&" })[e] ?? "'",
        );
      // What the form carries of the release it opened: hidden inputs, the body's included.
      const held = (html: string) =>
        Object.fromEntries(
          [...html.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)]
            .filter(([, k]) => /_was$|^id$|^draft$/.test(k ?? ""))
            .map(([, k, v]) => [k ?? "", unescaped(v ?? "")]),
        ) as Record<string, string>;
      const typed = {
        tag: "v9.0.0",
        target: "main",
        name: "Nine",
        body: "First notes.",
        latest: "on",
      };
      // Refused, the form comes back with what was typed.
      let r = await b.post(`${R}/new`, { ...typed, tag: "v 9", do: "draft" });
      expect(
        r.status === 200 &&
          unescaped(r.html).includes("can't be a tag") &&
          r.html.includes("First notes."),
        `a bad tag: ${r.status} ${r.location}`,
      );
      r = await b.post(`${R}/new`, { ...typed, do: "draft" });
      expect(
        said(r, "done").startsWith("Draft saved."),
        `draft: ${r.status} ${r.location}`,
      );
      const at = `${R}/tag/v9.0.0`;
      const anyone = await browser().get(at);
      expect(anyone.status !== 200, "a draft is shown signed out");

      const edit = `${R}/edit/v9.0.0`;
      const ada = await b.get(edit);
      const hale = await hb.get(edit);
      expect(
        ada.status === 200 && ada.html.includes("First notes."),
        `edit: ${ada.status}`,
      );
      r = await hb.post(edit, {
        ...typed,
        ...held(hale.html),
        body: "Hale's notes.",
        do: "draft",
      });
      expect(r.status === 303, `hale's save: ${r.status}`);
      r = await b.post(edit, {
        ...typed,
        ...held(ada.html),
        body: "Ada's notes.",
        do: "draft",
      });
      expect(
        r.status === 409 &&
          unescaped(r.html).includes("Someone changed this release") &&
          unescaped(r.html).split("Hale's notes.").length === 3 &&
          unescaped(r.html).includes("Ada's notes."),
        `both edits: ${r.status} ${r.location}`,
      );
      r = await b.post(edit, {
        ...typed,
        ...held(r.html),
        body: "Both notes.",
        do: "publish",
      });
      expect(
        said(r, "done") === "v9.0.0 is published.",
        `publish: ${r.status} ${r.location}`,
      );
      const shown = await b.get(at);
      expect(shown.html.includes("Both notes."), "the notes aren't shown");
      await git(w, "fetch", "-q", remote, "refs/tags/v9.0.0");

      const ask = await b.get(`${at}?confirm=delete`);
      const { id = "" } = held(ask.html);
      expect(
        id !== "" && ask.html.includes("and its commit stay"),
        "no confirmation",
      );
      r = await b.post(at, { action: "delete", id });
      expect(
        said(r, "done") === "Deleted the release v9.0.0.",
        `delete: ${r.status} ${r.location}`,
      );
      expect((await b.get(at)).status === 404, "it's still there");
      // Its tag stays.
      await git(w, "fetch", "-q", remote, "refs/tags/v9.0.0");
      // Deleted under an open editor, the text comes back, and saving makes the release again.
      r = await b.post(edit, {
        ...typed,
        ...held(hale.html),
        body: "Late notes.",
        do: "draft",
      });
      expect(
        r.status === 409 &&
          r.html.includes("deleted this release") &&
          r.html.includes("Late notes."),
        `gone: ${r.status} ${r.location}`,
      );
    },
  );

  await check(
    "retiring an agent: the issue's timeline reads its work as handed back from it, not as the retirer assigning themselves",
    async () => {
      const A = "/api/v3/repos/acceptance/handback";
      const asHale = { auth: `Bearer ${hale.token}` };
      // hale's agent: hale/porter.
      const porter = await principal(hale.token, {
        kind: "agent",
        name: "porter",
        ownerToken: hale.token,
      });
      // A repository porter reads, so it can hold an assignment there.
      await api("POST", "/acceptance/repos", {
        body: { name: "handback", writers: [], readers: [] },
      });
      // Another owner's agent is invited and its owner answers: hale administers handback, and
      // grants porter himself.
      await grant("handback", hale, "admin");
      await grant("handback", porter, "push", hale);
      const issue = await api<{ number: number }>("POST", `${A}/issues`, {
        body: { title: "Port the docs" },
      });
      await api("POST", `${A}/issues/${issue.number}/assignees`, {
        body: { assignees: ["hale/porter"] },
      });
      await api("POST", "/api/v3/users/hale%2Fporter/retire", asHale);
      await until(
        () =>
          api<{ assignees: { login: string }[] }>(
            "GET",
            `${A}/issues/${issue.number}`,
          ),
        (i) => i.assignees.map((a) => a.login).join() === "hale",
        "the assignment handed back to hale",
      );
      const path = `/acceptance/handback/issues/${issue.number}`;
      const page = await hb.get(path);
      const text = page.html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
      expect(
        /hale took this on, handed back from [\w/]*porter/.test(text) &&
          /hale unassigned [\w/]*porter( \(agent\))?, who was retired/.test(
            text,
          ) &&
          !/self-assigned this/.test(text),
        `the hand-back reads as one (${/[^.]{0,80}(handed back|self-assigned)[^.]{0,80}/.exec(text)?.[0] ?? "neither"})`,
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "old review URLs redirect to the pull request pages; old form posts still land",
    async () => {
      let r = await b.get(`/acceptance/atlas/reviews/${r2.number}`);
      expect(
        r.status === 301 &&
          r.location?.endsWith(`/acceptance/atlas/pull/${r2.number}`) === true,
        `got ${r.status} ${r.location}`,
      );
      r = await b.get("/reviews?state=all");
      expect(
        r.status === 301 && r.location?.endsWith("/pulls?state=all") === true,
        `got ${r.status} ${r.location}`,
      );
      r = await b.get("/acceptance/atlas/reviews?state=merged");
      expect(
        r.status === 301 &&
          r.location?.endsWith("/acceptance/atlas/pulls?state=closed") === true,
        `got ${r.status} ${r.location}`,
      );
      const res = await fetch(`${BASE}/acceptance/atlas/reviews/${r2.number}`, {
        method: "POST",
        body: new URLSearchParams({ action: "comment", body: "x" }),
        headers: {
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
          cookie: b.cookie,
        },
        redirect: "manual",
      });
      expect(
        res.status === 308 &&
          res.headers
            .get("location")
            ?.endsWith(`/acceptance/atlas/pull/${r2.number}`) === true,
        `POST got ${res.status}`,
      );
    },
  );

  await check(
    "a person goes from a branch their agent pushed to an open pull request: the prompt, compare's form, the new PR; readers get no form",
    async () => {
      // ada's own agent pushes a branch for her; the prompt offers it to ada (on_behalf_of), never to the reader.
      const scout = await principal(adaClaimed.session, {
        kind: "agent",
        name: "ada-scout",
        ownerToken: ada.token,
      });
      const { url: purl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        {
          body: { name: "propose", writers: [], readers: ["critic"] },
        },
      );
      // ada administers it (api()'s hook) and grants her agent.
      await grant("propose", scout, "push", ada);
      const premote = purl.replace(
        "://",
        `://ada-scout:${encodeURIComponent(scout.token)}@`,
      );
      const pw = join(tmp, "propose");
      await git(tmp, "init", "-q", "-b", "main", pw);
      writeFileSync(join(pw, "README.md"), "# propose\n");
      await git(pw, "add", ".");
      await git(pw, "commit", "-qm", "Initial commit");
      await git(pw, "push", "-q", premote, "main");
      await git(pw, "checkout", "-qb", "ada-scout/quoted-newlines");
      writeFileSync(
        join(pw, "README.md"),
        "# propose\n\nQuoted fields may hold newlines.\n",
      );
      await git(
        pw,
        "commit",
        "-qam",
        "Parse quoted fields with newlines\n\nRFC 4180 allows them; we split on every newline.",
      );
      await git(pw, "push", "-q", premote, "HEAD");
      await git(pw, "push", "-q", premote, "HEAD:refs/tags/v0.1");
      const head = "ada-scout/quoted-newlines";
      const cmpPath = `/acceptance/propose/compare?base=main&head=${encodeURIComponent(head)}`;
      for (const path of ["/acceptance/propose", "/acceptance/propose/pulls"]) {
        const r = await b.get(path);
        const prompt =
          r.html.split('id="recent-pushes-h"')[1]?.split("</section>")[0] ?? "";
        expect(
          prompt.includes(head) &&
            prompt.includes("Compare &amp; pull request") &&
            prompt.includes(`href="${cmpPath.replaceAll("&", "&amp;")}"`) &&
            prompt.includes("for you"),
          `${path}: no prompt for ${head}`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      const list = await b.get("/acceptance/propose/pulls");
      expect(
        list.html.includes(">New pull request<") ||
          /New pull request\s*</.test(list.html),
        "the pulls list has no New pull request",
      );
      // Compare: the form, its title and description from the one commit, and what it proposes.
      let c = await b.get(cmpPath);
      const form =
        c.html.split('id="propose-h"')[1]?.split("</section>")[0] ?? "";
      expect(
        form.includes('value="Parse quoted fields with newlines"') &&
          form.includes("RFC 4180 allows them") &&
          form.includes("Create pull request") &&
          form.includes("Create draft") &&
          form.includes("1 commit · 1 file"),
        `compare's form: ${form.slice(0, 400)}`,
      );
      let v = await audit(cmpPath, c.html);
      expect(v.length === 0, v.join("\n    "));
      // Empty title: refused in words, the description kept.
      let r = await b.post(cmpPath, {
        base: "main",
        head,
        title: " ",
        body: "kept text",
      });
      expect(
        r.status === 200 &&
          r.html.includes("Give the pull request a title.") &&
          r.html.includes("kept text"),
        `blank title: ${r.status}`,
      );
      // Opened as a draft through POST /pulls; the redirect lands on it.
      r = await b.post(cmpPath, {
        base: "main",
        head,
        title: "Parse quoted fields with newlines",
        body: "Fixes quoted newlines.",
        draft: "1",
      });
      expect(
        r.status === 303 &&
          /\/acceptance\/propose\/pull\/\d+\?done=/.test(r.location ?? ""),
        `create: ${r.status} ${r.location}`,
      );
      const n = Number(/pull\/(\d+)/.exec(r.location!)![1]);
      const pr = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/propose/pulls/${n}`,
      );
      expect(
        pr.draft === true &&
          pr.head.ref === head &&
          pr.base.ref === "main" &&
          pr.user.login === "ada" &&
          pr.body === "Fixes quoted newlines.",
        `the pull: ${JSON.stringify({ d: pr.draft, h: pr.head.ref, u: pr.user.login })}`,
      );
      const shown = await b.get(r.location!);
      expect(
        shown.status === 200 &&
          shown.html.includes(`Opened draft pull request #${n}.`) &&
          shown.html.includes("Parse quoted fields with newlines"),
        "the new pull request's page",
      );
      // Now proposed: no prompt, compare points to it, and a second post shows the API's reason.
      expect(
        !(await b.get("/acceptance/propose")).html.includes(
          'id="recent-pushes-h"',
        ),
        "the prompt still offers a proposed branch",
      );
      c = await b.get(cmpPath);
      expect(
        c.html.includes("Already open for this branch") &&
          c.html.includes(`href="/acceptance/propose/pull/${n}"`) &&
          !c.html.includes('id="propose-h"'),
        "compare doesn't point to the open pull request",
      );
      r = await b.post(cmpPath, { base: "main", head, title: "Again" });
      expect(
        r.status === 200 &&
          r.html.includes("Not opened.") &&
          /already|exists|open/i.test(
            r.html.split("Not opened.")[1]?.slice(0, 400) ?? "",
          ),
        `a second pull for the head: ${r.status} ${r.html.split("Not opened.")[1]?.slice(0, 200)}`,
      );
      // Nothing to propose, and not between branches: one line, no form.
      c = await b.get("/acceptance/propose/compare?base=main&head=main");
      expect(
        c.html.includes("choose another branch to compare with main.") &&
          !c.html.includes('id="propose-h"'),
        "identical branches offer a form",
      );
      c = await b.get(
        `/acceptance/propose/compare?base=main&head=${encodeURIComponent("refs/tags/v0.1")}`,
      );
      expect(
        c.html.includes("Pull requests are between branches") &&
          !c.html.includes('id="propose-h"'),
        "a tag offers a form",
      );
      // A reader: no prompt, no New pull request, and compare says why.
      const rb = browser();
      expect(
        (
          await rb.post("/signin", {
            name: AGENT_LOGIN("critic"),
            token: critic.token,
          })
        ).status === 303,
        "critic can't sign in",
      );
      await git(pw, "checkout", "-qb", "ada-scout/second", "main");
      writeFileSync(join(pw, "NOTES.md"), "notes\n");
      await git(pw, "add", ".");
      await git(pw, "commit", "-qm", "Add notes");
      await git(pw, "push", "-q", premote, "HEAD");
      const rp = await rb.get("/acceptance/propose/pulls");
      expect(
        !rp.html.includes('id="recent-pushes-h"') &&
          !rp.html.includes("New pull request<"),
        "a reader is offered a pull request",
      );
      const rc = await rb.get(
        `/acceptance/propose/compare?base=main&head=${encodeURIComponent("ada-scout/second")}`,
      );
      // The same URL as a writer (one more call: the open pull request): the budget's "grows with data" pass re-requests it as ada.
      expect(
        (
          await b.get(
            `/acceptance/propose/compare?base=main&head=${encodeURIComponent("ada-scout/second")}`,
          )
        ).html.includes('id="propose-h"'),
        "a writer gets no form for ada-scout/second",
      );
      expect(
        rc.html.includes("Opening a pull request takes write access") &&
          !rc.html.includes('id="propose-h"'),
        "a reader gets the form",
      );
      v = await audit("/acceptance/propose/compare", rc.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  let issueN!: number;
  await check(
    "open an issue through the UI, then comment, label, assign, react, close as not planned and reopen",
    async () => {
      let r = await b.post("/acceptance/atlas/issues/new", {
        title: "Quoted fields with newlines break the parser",
        body: "See #1 and ask @acceptance-agents/builder.",
      });
      expect(
        r.status === 303 &&
          /\/acceptance\/atlas\/issues\/\d+\?done=/.test(r.location ?? ""),
        `create: ${r.status} ${r.location}`,
      );
      issueN = Number(/issues\/(\d+)/.exec(r.location!)![1]);
      const page = `/acceptance/atlas/issues/${issueN}`;
      r = await b.post(page, {
        action: "comment",
        body: "Reproduced with RFC 4180 sample 6.",
      });
      expect(said(r, "done") !== "", `comment: ${r.location}`);
      r = await b.post(page, { action: "labels", label: "", new_label: "bug" });
      expect(said(r, "done") !== "", `labels: ${r.location}`);
      r = await b.post(page, {
        action: "assignees",
        assignee: AGENT_LOGIN("builder"),
      });
      expect(said(r, "done") !== "", `assign: ${r.location}`);
      r = await b.post(page, {
        action: "react",
        target: `issue:${issueN}`,
        content: "eyes",
      });
      expect(said(r, "done") !== "", `react: ${r.location}`);
      let i = await api<Issue>(
        "GET",
        `/api/v3/repos/acceptance/atlas/issues/${issueN}`,
      );
      expect(
        i.comments === 1 &&
          i.labels.some((l) => l.name === "bug") &&
          i.assignees.some((a) => a.login === AGENT_LOGIN("builder")) &&
          i.reactions.eyes === 1,
        `issue ${JSON.stringify({ c: i.comments, l: i.labels, a: i.assignees, r: i.reactions })}`,
      );
      // Pressed again, it's taken back: the issue's own, and a comment's.
      const reacted = async (target: string, on: boolean) => {
        const { html } = await b.get(page);
        const of = html.split(`name="target" value="${target}"`)[1] ?? "";
        const button =
          /value="(?:off:)?eyes"[^>]*aria-pressed="(true|false)"/.exec(
            of.split("</form>")[0] ?? "",
          );
        expect(
          button?.[1] === String(on),
          `${target}: eyes should read pressed=${String(on)}: ${button?.[0]}`,
        );
      };
      const comment = /name="target" value="(comment:\d+)"/.exec(
        (await b.get(page)).html,
      )?.[1];
      expect(comment !== undefined, "the comment takes no reactions");
      await b.post(page, { action: "react", target: comment, content: "eyes" });
      for (const target of [`issue:${issueN}`, comment]) {
        await reacted(target, true);
        r = await b.post(page, {
          action: "react",
          target,
          content: "off:eyes",
        });
        expect(said(r, "done") === "Reaction removed.", `${r.location}`);
        await reacted(target, false);
      }
      r = await b.post(page, { action: "close-not-planned", body: "" });
      i = await api<Issue>(
        "GET",
        `/api/v3/repos/acceptance/atlas/issues/${issueN}`,
      );
      expect(
        i.state === "closed" && i.state_reason === "not_planned",
        `close: ${i.state} ${i.state_reason} ${r.location}`,
      );
      const shown = await b.get(page);
      for (const t of [
        "Closed as not planned",
        "Reproduced with RFC 4180",
        "bug",
        "builder",
        "Reopen issue",
        // #1 is a pull request: linked to it, as GitHub links it.
        'href="/acceptance/atlas/pull/1" class="issue-link"',
        'href="/agents/acceptance-agents/builder"',
      ])
        expect(shown.html.includes(t), `issue page lacks ${t}`);
      const v = await audit(page, shown.html);
      expect(v.length === 0, v.join("\n    "));
      r = await b.post(page, { action: "reopen" });
      expect(
        (
          await api<Issue>(
            "GET",
            `/api/v3/repos/acceptance/atlas/issues/${issueN}`,
          )
        ).state === "open",
        `reopen: ${r.location}`,
      );
      for (const path of [
        "/acceptance/atlas/issues",
        "/acceptance/atlas/issues?label=bug",
        "/acceptance/atlas/issues?assignee=acceptance-agents%2Fbuilder",
        "/acceptance/atlas/issues?state=closed",
      ]) {
        const l = await b.get(path);
        expect(l.status === 200, `${path}: ${l.status}`);
        if (!path.includes("closed"))
          expect(
            l.html.includes("Quoted fields with newlines"),
            `${path}: issue not listed`,
          );
        const v2 = await audit(path, l.html);
        expect(v2.length === 0, `${path}: ${v2.join("\n    ")}`);
      }
    },
  );

  await check(
    "a locked issue or pull request says so once, where the composer would be, and a reader gets nothing to compose",
    async () => {
      const page = `/acceptance/atlas/issues/${issueN}`;
      const lockLine =
        "The conversation is locked: only people with write access can comment.";
      await api("PUT", `/api/v3/repos/acceptance/atlas/issues/${issueN}/lock`);
      try {
        const rb = browser();
        await rb.post("/signin", {
          name: AGENT_LOGIN("critic"),
          token: critic.token,
        });
        const reader = await rb.get(page);
        expect(
          reader.html.split(lockLine).length === 2,
          `reader sees the lock ${reader.html.split(lockLine).length - 1} times`,
        );
        expect(
          !reader.html.includes("Add a comment"),
          "reader gets a composer",
        );
        const writer = await b.get(page);
        expect(
          writer.html.split(lockLine).length === 2 &&
            writer.html.includes("Add a comment"),
          "a writer should see the lock once and still comment",
        );
        const v = await audit(page, reader.html);
        expect(v.length === 0, v.join("\n    "));
        // A locked pull request: the same line, and a reader is offered no review to write.
        await api(
          "PUT",
          `/api/v3/repos/acceptance/atlas/issues/${r2.number}/lock`,
        );
        const pr = await rb.get(`/acceptance/atlas/pull/${r2.number}`);
        expect(
          pr.html.split(lockLine).length === 2 &&
            !pr.html.includes("Add a comment") &&
            !pr.html.includes('class="review-form'),
          "a reader on a locked pull request should see the lock once, and no composer or review form",
        );
      } finally {
        await api(
          "DELETE",
          `/api/v3/repos/acceptance/atlas/issues/${issueN}/lock`,
        );
        await api(
          "DELETE",
          `/api/v3/repos/acceptance/atlas/issues/${r2.number}/lock`,
        );
      }
    },
  );

  await check(
    "a line comment from the files tab, a reply in its thread, and the conversation shows both",
    async () => {
      const files = `/acceptance/atlas/pull/${r2.number}/files`;
      const open = await b.get(`${files}?line=0:RIGHT:3`);
      expect(
        open.html.includes('value="line-comment"') &&
          open.html.includes("```suggestion"),
        "no line comment form at ?line=",
      );
      const v = await audit(files, open.html);
      expect(v.length === 0, v.join("\n    "));
      let r = await b.post(files, {
        action: "line-comment",
        path: "README.md",
        line: "3",
        side: "RIGHT",
        body: "Say which dialect.",
      });
      expect(said(r, "done") !== "", `line comment: ${r.location}`);
      const cs = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
      );
      const root = cs.find((c) => c.body === "Say which dialect.");
      expect(
        root !== undefined && root.path === "README.md" && root.line === 3,
        `comment ${JSON.stringify(cs)}`,
      );
      r = await b.post(`/acceptance/atlas/pull/${r2.number}`, {
        action: "reply",
        comment: String(root.id),
        body: "RFC 4180.",
      });
      expect(said(r, "done") !== "", `reply: ${r.location}`);
      const cs2 = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
      );
      expect(
        cs2.some((c) => c.body === "RFC 4180." && c.in_reply_to_id === root.id),
        "reply not in the thread",
      );
      for (const path of [`/acceptance/atlas/pull/${r2.number}`, files]) {
        const p = await b.get(path);
        expect(
          p.html.includes("Say which dialect.") && p.html.includes("RFC 4180."),
          `${path}: thread not shown`,
        );
        const v2 = await audit(path, p.html);
        expect(v2.length === 0, `${path}: ${v2.join("\n    ")}`);
      }
    },
  );

  await check(
    "pull request: a line comment's ⋯ menu edits and deletes it, on the conversation and the files tab; a review's author edits its body",
    async () => {
      const pr = `/acceptance/atlas/pull/${r2.number}`;
      const files = `${pr}/files`;
      const r = await b.post(files, {
        action: "line-comment",
        path: "README.md",
        line: "3",
        side: "RIGHT",
        body: "Name the dialect here.",
      });
      expect(said(r, "done") !== "", `line comment: ${r.location}`);
      const cs = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
      );
      const id = must(
        cs.find((c) => c.body === "Name the dialect here."),
        "the line comment",
      ).id;
      const conv = await b.get(pr);
      const onFiles = await b.get(files);
      const menu = new RegExp(
        `href="${pr}\\?edit-line=${id}#discussion_r${id}"`,
      );
      expect(
        menu.test(conv.html) &&
          onFiles.html.includes(`edit-line=${id}#discussion_r${id}`),
        "the line comment's menu on the conversation and on the files tab",
      );
      const ed = await b.get(`${pr}?edit-line=${id}`);
      expect(
        /<textarea[^>]*name="body"[^>]*>Name the dialect here\./.test(
          ed.html,
        ) && ed.html.includes('value="line-edit"'),
        "its Edit form in place",
      );
      const ev = await audit(`${pr}?edit-line`, ed.html);
      expect(ev.length === 0, ev.join("\n    "));
      const saved = await b.post(pr, {
        action: "line-edit",
        comment: String(id),
        body: "Name the dialect here: RFC 4180.",
      });
      const afterEdit = await b.get(saved.location ?? pr);
      expect(
        saved.status === 303 &&
          afterEdit.html.includes("Name the dialect here: RFC 4180.") &&
          afterEdit.html.includes("· edited"),
        `edited in place, marked edited: ${saved.status} ${saved.location}`,
      );
      const del = await b.get(`${files}?delete-line=${id}`);
      expect(
        del.html.includes("Delete this comment?") &&
          del.html.includes('value="line-delete"'),
        "Delete asks first, on the files tab too",
      );
      const dv = await audit(`${files}?delete-line`, del.html);
      expect(dv.length === 0, dv.join("\n    "));
      const gone = await b.post(files, {
        action: "line-delete",
        comment: String(id),
      });
      const afterDelete = await b.get(gone.location ?? files);
      expect(
        gone.status === 303 && !afterDelete.html.includes(`discussion_r${id}"`),
        `deleted: ${gone.status} ${gone.location}`,
      );
      // A review's body: its author edits it; GitHub deletes none once submitted, so Edit only.
      const rv = await b.post(pr, {
        action: "review",
        event: "COMMENT",
        body: "Reads well; one nit.",
      });
      expect(said(rv, "done") !== "", `review: ${rv.location}`);
      const reviews = await api<{ id: number; body: string }[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/reviews`,
      );
      const rid = must(
        reviews.find((x) => x.body === "Reads well; one nit."),
        "the review",
      ).id;
      const withReview = await b.get(pr);
      expect(
        withReview.html.includes(
          `?edit-review=${rid}#pullrequestreview-${rid}`,
        ),
        "the review's menu offers Edit to its author",
      );
      const red = await b.get(`${pr}?edit-review=${rid}`);
      expect(
        /<textarea[^>]*name="markdown"[^>]*>Reads well; one nit\./.test(
          red.html,
        ) && red.html.includes('value="edit-review"'),
        "the review's Edit form in place",
      );
      const rsaved = await b.post(pr, {
        action: "edit-review",
        entry: String(rid),
        markdown: "Reads well; no nits after all.",
      });
      const afterReview = await b.get(rsaved.location ?? pr);
      expect(
        rsaved.status === 303 && afterReview.html.includes("no nits after all"),
        `the review's body edited: ${rsaved.status} ${rsaved.location}`,
      );
    },
  );
  await check(
    "a pending review from the files tab: comments only you see, edited, then sent as one review",
    async () => {
      const files = `/acceptance/atlas/pull/${r2.number}/files`;
      const open = await b.get(`${files}?line=0:RIGHT:3`);
      expect(
        open.html.includes("Start a review") &&
          open.html.includes("Add single comment"),
        "no Start a review on the line form",
      );
      let r = await b.post(files, {
        action: "line-comment",
        mode: "review",
        path: "README.md",
        line: "3",
        side: "RIGHT",
        body: "Draft: which quoting?",
      });
      expect(
        said(r, "done").startsWith("Added to your review"),
        `start: ${r.location}`,
      );
      const page = await b.get(files);
      expect(
        page.html.includes("Draft: which quoting?") &&
          page.html.includes("Pending") &&
          page.html.includes("Finish your review") &&
          page.html.includes("Discard review"),
        "the draft isn't shown to its author",
      );
      const v = await audit(files, page.html);
      expect(v.length === 0, v.join("\n    "));
      const draft = /name="pending" value="(\d+)"/.exec(page.html)?.[1];
      const cid = /value="pending-edit"[^]*?name="comment" value="(\d+)"/.exec(
        page.html,
      )?.[1];
      expect(
        draft !== undefined && cid !== undefined,
        "no draft ids on the page",
      );
      // Nobody else sees it, through the API either.
      const others = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
      );
      expect(
        !others.some((c) => c.body.startsWith("Draft:")),
        "the draft leaked into the list",
      );
      r = await b.post(files, {
        action: "pending-edit",
        comment: cid,
        body: "Draft: which quoting, RFC 4180?",
      });
      expect(said(r, "done") !== "", `edit: ${r.location}`);
      r = await b.post(files, {
        action: "review",
        pending: draft,
        event: "COMMENT",
        body: "",
      });
      expect(said(r, "done") === "Review sent.", `send: ${r.location}`);
      const cs = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
      );
      const sent = cs.find((c) => c.body === "Draft: which quoting, RFC 4180?");
      expect(
        sent !== undefined && String(sent.id) === cid,
        `sent with its id: ${JSON.stringify(cs.map((c) => c.id))}`,
      );
      const after = await b.get(files);
      expect(
        !after.html.includes("Finish your review"),
        "the sheet still finishes a draft",
      );
    },
  );

  await check(
    "a suggestion from the files tab, applied with its button: the pull request gets a new head with the change",
    async () => {
      const files = `/acceptance/atlas/pull/${r2.number}/files`;
      const before = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}`,
      );
      let r = await b.post(files, {
        action: "line-comment",
        path: "README.md",
        line: "3",
        side: "RIGHT",
        body: "Say both.\n\n```suggestion\nA fast, quote-aware CSV toolkit.\n```",
      });
      expect(said(r, "done") !== "", `suggestion: ${r.location}`);
      const s = (
        await api<Comment[]>(
          "GET",
          `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
        )
      ).find((c) => c.body.startsWith("Say both."));
      expect(s !== undefined, "suggestion comment not stored");
      const page = await b.get(`/acceptance/atlas/pull/${r2.number}`);
      expect(
        page.html.includes("Apply suggestion") &&
          page.html.includes(`name="comment" value="${s.id}"`),
        "no Apply suggestion button",
      );
      const v = await audit(`/acceptance/atlas/pull/${r2.number}`, page.html);
      expect(v.length === 0, v.join("\n    "));
      r = await b.post(`/acceptance/atlas/pull/${r2.number}`, {
        action: "apply",
        comment: String(s.id),
        head: before.head.sha,
      });
      expect(
        said(r, "done").startsWith("Suggestion applied"),
        `apply: ${r.location}`,
      );
      const after = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}`,
      );
      expect(after.head.sha !== before.head.sha, "head didn't move");
      const changed = await api<ChangedFile[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/files`,
      );
      expect(
        changed.some(
          (f) =>
            f.filename === "README.md" &&
            f.patch?.includes("+A fast, quote-aware CSV toolkit.") === true,
        ),
        `files: ${JSON.stringify(changed.map((f) => f.patch))}`,
      );
    },
  );

  await check(
    "a check run's annotation shows on the files tab at its diff line, escaped, axe-clean; one off the diff doesn't",
    async () => {
      const files = `/acceptance/atlas/pull/${r2.number}/files`;
      const pr = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}`,
      );
      const changed = await api<ChangedFile[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/files`,
      );
      const readme = changed.find((f) => f.filename === "README.md")!;
      const line = Number(/^@@ -\d+(?:,\d+)? \+(\d+)/m.exec(readme.patch!)![1]);
      const at = (start_line: number, message: string) => ({
        path: "README.md",
        start_line,
        end_line: start_line,
        annotation_level: "failure",
        title: "lint",
        message,
      });
      await api("POST", "/api/v3/repos/acceptance/atlas/check-runs", {
        auth: `Bearer ${builder.token}`,
        body: {
          name: "annotate-by-agent",
          head_sha: pr.head.sha,
          status: "completed",
          conclusion: "failure",
          output: {
            title: "1 finding",
            summary: "1 issue",
            annotations: [
              at(line, "Use <code>RFC 4180</code> quoting, as `csv.ts` does."),
              at(100_000, "far away"),
            ],
          },
        },
      });
      const p = await b.get(files);
      expect(p.status === 200, `${files}: ${p.status}`);
      // At its line: right after the row of that new line, in a note row.
      const row = p.html.indexOf(
        `id="f${changed.indexOf(readme)}-RIGHT${line}"`,
      );
      const msg = p.html.indexOf(
        "Use &lt;code&gt;RFC 4180&lt;/code&gt; quoting, as",
      );
      expect(
        row > 0 &&
          msg > row &&
          !p.html.slice(row, msg).includes('<tr class="add"') &&
          !p.html.slice(row, msg).includes('<tr class="ctx"'),
        `annotation not under README.md:${line} (row ${row}, message ${msg})`,
      );
      // A scoped style may give the component's tags an attribute (data-astro-cid-…): match the tag.
      expect(
        !/<code[^>]*>RFC 4180<\/code>/.test(p.html),
        "annotation text not escaped",
      );
      // Its `code` is set as code; its title (a rule id) is meta after the message, not a prefix.
      expect(
        /<code[^>]*>csv\.ts<\/code>/.test(p.html) &&
          !p.html.includes("`csv.ts`"),
        "the annotation's `code` isn't set as code",
      );
      expect(
        !p.html.includes("</strong> lint: ") &&
          /lint<\/span> · README.md/.test(p.html),
        "the annotation's title isn't meta",
      );
      expect(
        !p.html.includes("far away"),
        "an annotation off the diff was shown",
      );
      expect(p.html.includes("2 check annotations"), "no annotation count");
      const v = await audit(files, p.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "Update branch: a branch behind its strict base is brought up to date from the merge box, and a refusal says nothing changed",
    async () => {
      const { url: uurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "behind", writers: ["builder"], readers: [] } },
      );
      const U = "/api/v3/repos/acceptance/behind";
      const uremote = uurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const uw = join(tmp, "behind");
      const commit = async (file: string, text: string, message: string) => {
        writeFileSync(join(uw, file), text);
        await git(uw, "add", ".");
        await git(uw, "commit", "-qm", message);
      };
      await git(tmp, "init", "-q", "-b", "main", uw);
      await commit("README.md", "# behind\n", "Initial commit");
      // `notes` merges cleanly with what main gets next; `clash` changes the same line.
      await git(uw, "checkout", "-q", "-b", "notes");
      await commit("NOTES.md", "Notes.\n", "Add notes");
      await git(uw, "checkout", "-q", "-b", "late", "main");
      await commit("LATE.md", "Late.\n", "Add late");
      await git(uw, "checkout", "-q", "-b", "clash", "main");
      await commit("README.md", "# clash\n", "Rename it");
      await git(uw, "push", "-q", uremote, "main", "notes", "late", "clash");
      await git(uw, "checkout", "-q", "main");
      await commit("README.md", "# ahead\n", "Move main on");
      await git(uw, "push", "-q", uremote, "main");
      await api("PUT", `${U}/branches/main/protection`, {
        body: {
          required_status_checks: { strict: true, contexts: ["ci"] },
          required_pull_request_reviews: null,
          enforce_admins: true,
          restrictions: null,
        },
      });
      const open = (head: string) =>
        api<Pull>("POST", `${U}/pulls`, {
          auth: `Bearer ${builder.token}`,
          body: { title: `Take ${head}`, head, base: "main" },
        });
      // A read works out whether it merges; the page shows it once that's known.
      const settled = (n: number) =>
        until(
          () =>
            api<Pull & { mergeable: boolean | null }>("GET", `${U}/pulls/${n}`),
          (p) => p.mergeable !== null,
          `#${n}'s mergeability`,
        );
      const box = (html: string) =>
        html.split('id="merge-h"')[1]?.split("</section>")[0] ?? "";
      const offers = 'value="update-branch"';

      const notes = await open("notes");
      const path = `/acceptance/behind/pull/${notes.number}`;
      await settled(notes.number);
      let page = await b.get(path);
      expect(
        box(page.html).includes('data-blocker="strict"') &&
          box(page.html).includes(offers) &&
          box(page.html).includes("If the two conflict, nothing changes."),
        `the behind row offers Update branch (${box(page.html).slice(0, 600)})`,
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));

      // Where the branch itself is protected, it says it's behind and offers nothing that'd be refused.
      await api("PUT", `${U}/branches/notes/protection`, {
        body: {
          required_status_checks: null,
          required_pull_request_reviews: { required_approving_review_count: 1 },
          enforce_admins: true,
          restrictions: null,
        },
      });
      page = await b.get(path);
      expect(
        box(page.html).includes('data-blocker="strict"') &&
          !box(page.html).includes(offers),
        "a protected branch is offered an update its rule would refuse",
      );
      await api("DELETE", `${U}/branches/notes/protection`);

      // A page read before someone else's push changes nothing.
      let r = await b.post(path, {
        action: "update-branch",
        method: "merge",
        head: "0".repeat(40),
      });
      expect(
        said(r, "failed").includes("someone pushed to it"),
        `a stale head: ${r.location}`,
      );
      expect(
        (await settled(notes.number)).head.sha === notes.head.sha,
        "a refused update moved the branch",
      );
      // Said in the merge box, where it was pressed, and nowhere else.
      const saidInBox = async (at: string | null, words: string) => {
        expect(
          /[?&]at=merge#merge$/.test(at ?? ""),
          `not back to the merge box: ${at}`,
        );
        const { html } = await b.get((at ?? "").replace(/#.*/, ""));
        const [above = "", below = ""] = html.split('id="merge"');
        expect(
          below.includes(words) &&
            below.includes("data-focus-on-load") &&
            !above.includes(words),
          `"${words}" isn't said in the merge box alone`,
        );
      };
      await saidInBox(r.location, "someone pushed to it");

      r = await b.post(path, {
        action: "update-branch",
        method: "merge",
        head: notes.head.sha,
      });
      expect(
        said(r, "done").startsWith("Branch updated"),
        `update: ${r.location}`,
      );
      await saidInBox(r.location, "Branch updated");
      const after = await settled(notes.number);
      await git(uw, "fetch", "-q", uremote, "main", "notes");
      expect(after.head.sha !== notes.head.sha, "the branch didn't move");
      // Throws unless main's tip is in the updated branch.
      await git(uw, "merge-base", "--is-ancestor", "main", after.head.sha);
      page = await b.get(path);
      expect(
        !box(page.html).includes('data-blocker="strict"') &&
          !box(page.html).includes(offers),
        "an up-to-date branch still says it's behind",
      );

      // One that conflicts isn't offered it, and asking anyway changes nothing and says so.
      const clash = await open("clash");
      const clashPath = `/acceptance/behind/pull/${clash.number}`;
      await settled(clash.number);
      page = await b.get(clashPath);
      expect(
        box(page.html).includes("Conflicts") &&
          !box(page.html).includes(offers),
        "a conflicting branch is offered an update that can't work",
      );
      r = await b.post(clashPath, {
        action: "update-branch",
        method: "merge",
        head: clash.head.sha,
      });
      expect(
        said(r, "failed").includes("it conflicts with the base branch"),
        `a conflict: ${r.location}`,
      );
      expect(
        (await settled(clash.number)).head.sha === clash.head.sha,
        "a refused update moved the conflicting branch",
      );

      // Asking its author to rebase says so in the button's place, until they push again.
      const asks = /name="body" value="([^"]*Please rebase[^"]*)"/;
      const ask = asks.exec(box((await b.get(clashPath)).html))?.[1];
      expect(ask !== undefined, "a conflict doesn't offer to ask its author");
      r = await b.post(clashPath, {
        action: "comment",
        at: "merge",
        body: ask.replaceAll("&#96;", "`"),
      });
      await saidInBox(r.location, "You asked");
      expect(
        !(await b.get((r.location ?? "").replace(/#.*/, ""))).html.includes(
          "Comment posted",
        ),
        "asking for a rebase is said twice: Comment posted, then You asked",
      );
      page = await b.get(clashPath);
      expect(
        /You asked [^<]* to rebase/.test(box(page.html)) &&
          /href="#issuecomment-\d+"/.test(box(page.html)) &&
          !asks.test(box(page.html)),
        "someone who asked for a rebase isn't told they have",
      );
      await git(uw, "checkout", "-q", "clash");
      await commit("README.md", "# clash again\n", "Rename it again");
      await git(uw, "push", "-q", uremote, "clash");
      await git(uw, "checkout", "-q", "main");
      await settled(clash.number);
      expect(
        asks.test(box((await b.get(clashPath)).html)),
        "after a push that still conflicts, they can't ask again",
      );

      // Its author, held to a rule that asks for no approval, isn't told that someone else approves.
      const late = await api<Pull>("POST", `${U}/pulls`, {
        body: { title: "Take late", head: "late", base: "main" },
      });
      const latePath = `/acceptance/behind/pull/${late.number}`;
      await settled(late.number);
      const held = box((await b.get(latePath)).html);
      expect(
        held.includes('data-blocker="strict"') &&
          !held.includes("someone other than") &&
          !held.includes('name="bypass"'),
        `held to the rule: ${held.replace(/<[^>]+>/g, " ").slice(0, 400)}`,
      );
      // An administrator the rule leaves out reads the same, and may merge past it only on purpose.
      await api("PUT", `${U}/branches/main/protection`, {
        body: {
          required_status_checks: { strict: true, contexts: ["ci"] },
          required_pull_request_reviews: null,
          enforce_admins: false,
          restrictions: null,
        },
      });
      page = await b.get(latePath);
      const may = box(page.html);
      expect(
        may.includes('data-blocker="strict"') &&
          may.includes('data-blocker="required_status_checks"') &&
          may.includes(offers) &&
          !may.includes("Ready to merge") &&
          !may.includes("All requirements are met") &&
          may.includes('name="bypass"') &&
          may.includes("Bypass the rule and merge") &&
          !may.includes("Merge into "),
        `let past the rule: ${may.replace(/<[^>]+>/g, " ").slice(0, 600)}`,
      );
      const skips = await audit(latePath, page.html);
      expect(skips.length === 0, skips.join("\n    "));
      const merge = { action: "merge", method: "merge", head: late.head.sha };
      r = await b.post(latePath, merge);
      expect(
        said(r, "failed") !== "" &&
          (await settled(late.number)).merged === false,
        `a plain merge skipped the rule: ${r.location}`,
      );
      r = await b.post(latePath, { ...merge, bypass: "1" });
      expect(said(r, "done").startsWith("Merged"), `bypass: ${r.location}`);
      const words =
        /bypassing the rule[\s\S]{0,200}pending check[\s\S]{0,60}ci/;
      expect(
        words.test(box((await b.get(latePath)).html)),
        "the merged box doesn't say the rule was bypassed",
      );
      await until(
        () => b.get("/activity"),
        (p) => /bypassing its rule[\s\S]{0,80}pending check ci/.test(p.html),
        "Activity to say the rule was bypassed",
      );
    },
  );

  await check(
    "a protected base with a failing required check: the merge box lists every blocker, the check linked to its run, and the headline waits on the author",
    async () => {
      const { url: gurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "gated", writers: ["builder"], readers: [] } },
      );
      const G = "/api/v3/repos/acceptance/gated";
      const gremote = gurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const gw = join(tmp, "gated");
      await git(tmp, "init", "-q", "-b", "main", gw);
      writeFileSync(join(gw, "README.md"), "# gated\n");
      await git(gw, "add", ".");
      await git(gw, "commit", "-qm", "Initial commit");
      await git(gw, "push", "-q", gremote, "main");
      await api("PUT", `${G}/branches/main/protection`, {
        body: {
          required_status_checks: { strict: false, contexts: ["gate"] },
          required_pull_request_reviews: { required_approving_review_count: 1 },
          enforce_admins: true,
          restrictions: null,
        },
      });
      await git(gw, "checkout", "-q", "-b", "tweak");
      writeFileSync(join(gw, "README.md"), "# gated\n\nBehind a gate.\n");
      await git(gw, "commit", "-qam", "README: say what it is");
      await git(gw, "push", "-q", gremote, "tweak");
      const pr = await api<Pull>("POST", `${G}/pulls`, {
        auth: `Bearer ${builder.token}`,
        body: { title: "Say what it is", head: "tweak", base: "main" },
      });
      await api("POST", `${G}/check-runs`, {
        auth: `Bearer ${builder.token}`,
        body: {
          name: "gate",
          head_sha: pr.head.sha,
          status: "completed",
          conclusion: "failure",
          details_url: "https://ci.example/gate/1",
          output: { title: "Gate failed", summary: "1 failure" },
        },
      });
      const p = await api<Pull>("GET", `${G}/pulls/${pr.number}`);
      const rules = (p.merge_blockers ?? []).map(
        (x) => `${x.rule}/${x.reason}`,
      );
      expect(
        rules.includes("required_status_checks/checks failing") &&
          rules.includes("required_pull_request_reviews/approval required"),
        `API blockers: ${JSON.stringify(rules)}`,
      );
      const path = `/acceptance/gated/pull/${pr.number}`;
      const r = await b.get(path);
      expect(r.status === 200, `got ${r.status}`);
      const box = r.html.split('id="merge-h"')[1]?.split("</section>")[0] ?? "";
      expect(
        box.includes('data-blocker="required_status_checks"') &&
          box.includes("Required check failing") &&
          // A check that wrote a summary links to its own page here (lib/format.ts checkHref).
          /href="\/acceptance\/gated\/runs\/\d+"/.test(box),
        "the failing required check isn't listed with a link to its run",
      );
      expect(
        box.split("needs 1 more approving review").length === 2,
        "the missing approval isn't listed exactly once (the reason line repeats it?)",
      );
      const head =
        r.html.split('class="pull-header')[1]?.split("</header>")[0] ?? "";
      expect(
        head.includes("Required checks are failing") &&
          !head.includes("Ready for review"),
        "the headline doesn't say the required checks are failing",
      );
      const list = await until(
        () => b.get(path.replace(/\/pull\/\d+$/, "/pulls")),
        (x) => x.html.includes("Required check"),
        "pulls list",
      );
      const row = list.html.split("Say what it is")[1]?.split("</li>")[0] ?? "";
      expect(
        /Required check <a href="\/acceptance\/gated\/runs\/\d+"[^>]*>gate<\/a> failing/.test(
          row,
        ),
        "the pulls list doesn't say the required check gate is failing, linked",
      );
      const lv = await audit(path.replace(/\/pull\/\d+$/, "/pulls"), list.html);
      expect(lv.length === 0, lv.join("\n    "));
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "a writer starts a project from the Projects page: one commit, said so; again is refused; an empty repository offers no form",
    async () => {
      await blankRepo();
      const { url: surl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "starts", writers: ["builder"], readers: [] } },
      );
      const sw = join(tmp, "starts");
      await git(tmp, "init", "-q", "-b", "main", sw);
      writeFileSync(join(sw, "README.md"), "# starts\n");
      await git(sw, "add", ".");
      await git(sw, "commit", "-qm", "Initial commit");
      await git(
        sw,
        "push",
        "-q",
        surl.replace("://", `://builder:${encodeURIComponent(builder.token)}@`),
        "main",
      );
      const wb = browser();
      await wb.post("/signin", {
        name: AGENT_LOGIN("builder"),
        token: builder.token,
      });
      const page = "/acceptance/starts/projects/board";
      const form = await wb.get(page);
      expect(
        form.html.includes("Start project"),
        "no Start project form for a writer",
      );
      const r = await wb.post(page, {
        op: "start",
        name: "Field notes",
        parent: "",
      });
      expect(
        r.status === 303 &&
          (r.location ?? "").includes("made=field-notes%2FSTATUS.md"),
        `start: ${r.status} ${r.location}`,
      );
      const after = await wb.get(
        new URL(r.location!, BASE).pathname + new URL(r.location!, BASE).search,
      );
      expect(
        after.html.includes("Started Field notes:") &&
          after.html.includes("field-notes/STATUS.md") &&
          !after.html.includes("STATUS.md/STATUS.md"),
        "the page doesn't say the project was started",
      );
      const v = await audit(page, after.html);
      expect(v.length === 0, v.join("\n    "));
      const again = await wb.post(page, {
        op: "start",
        name: "Field notes",
        parent: "",
      });
      expect(
        again.status === 200 &&
          again.html.includes("Not started.") &&
          again.html.includes("path=field-notes%2FSTATUS.md"),
        `again: ${again.status} ${again.location}`,
      );
      const blank = await wb.get("/acceptance/blank/projects/board");
      expect(
        blank.status === 200 && !blank.html.includes("Start project"),
        "an empty repository offers a form that can't work",
      );
      // An issue in the new project needs no setup: the board's New issue files it as an issue file, and the
      // project's issues/ folder comes in the same commit.
      let listed = false;
      for (let i = 0; i < 40 && !listed; i++) {
        listed = (await wb.get(page)).html.includes(
          'href="/acceptance/starts/projects/field-notes"',
        );
        if (!listed) await new Promise((ok) => setTimeout(ok, 250));
      }
      expect(listed, "the started project never listed");
      const fresh = await wb.get(
        "/acceptance/starts/issues/new?kind=file&project=field-notes",
      );
      expect(
        fresh.status === 200 && fresh.html.includes("?kind=file"),
        "the board's New issue doesn't file an issue file in a repository with a project",
      );
      const filed = await wb.post("/acceptance/starts/issues/new?kind=file", {
        title: "Walk the north ridge",
        project: "field-notes",
        body: "## Done when\n\n- the ridge is walked",
      });
      expect(
        filed.status === 303 &&
          (filed.location ?? "").startsWith(
            "/acceptance/starts/issues/field-notes/issues/",
          ),
        `file an issue with no issues folder yet: ${filed.status} ${filed.location}`,
      );
      // main taking changes only by pull request: Start project puts it on its own branch and opens
      // the pull request, and the writer lands on it, never on a git command.
      await api(
        "PUT",
        "/api/v3/repos/acceptance/starts/branches/main/protection",
        {
          body: {
            required_status_checks: null,
            enforce_admins: true,
            required_pull_request_reviews: {
              required_approving_review_count: 1,
            },
            restrictions: null,
          },
        },
      );
      const proposed = await wb.post(page, {
        op: "start",
        name: "Coast path",
        parent: "",
      });
      expect(
        proposed.status === 303 &&
          /^\/acceptance\/starts\/pull\/\d+\?proposed=/.test(
            proposed.location ?? "",
          ),
        `start on a protected branch: ${proposed.status} ${proposed.location}`,
      );
      const pr = await wb.get(proposed.location!);
      expect(
        pr.html.includes("Project: Coast path") &&
          pr.html.includes("project/coast-path") &&
          pr.html.includes("Proposed.") &&
          pr.html.includes(
            "main takes changes by pull request, so Coast path starts here. Merge it to start the project.",
          ),
        "the pull request page doesn't show the proposed project",
      );
    },
  );

  await check(
    "an issue fixed by a pull request: the issue's timeline says where it was mentioned and that the merge closed it, with links",
    async () => {
      const { url: furl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "fixes", writers: ["builder"], readers: [] } },
      );
      const F = "/api/v3/repos/acceptance/fixes";
      const auth = `Bearer ${builder.token}`;
      const fremote = furl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const fw = join(tmp, "fixes");
      await git(tmp, "init", "-q", "-b", "main", fw);
      writeFileSync(join(fw, "README.md"), "# fixes\n");
      await git(fw, "add", ".");
      await git(fw, "commit", "-qm", "Initial commit");
      await git(fw, "push", "-q", fremote, "main");
      const issue = await api<Issue>("POST", `${F}/issues`, {
        auth,
        body: { title: "The README doesn't say what this is" },
      });
      await git(fw, "checkout", "-q", "-b", "readme");
      writeFileSync(
        join(fw, "README.md"),
        "# fixes\n\nA repository whose issues get fixed.\n",
      );
      await git(fw, "commit", "-qam", "README: say what this is");
      await git(fw, "push", "-q", fremote, "readme");
      const pr = await api<Pull>("POST", `${F}/pulls`, {
        auth,
        body: {
          title: "Say what this is",
          head: "readme",
          base: "main",
          body: `Fixes #${issue.number}.`,
        },
      });
      const merged = await api<{ sha: string }>(
        "PUT",
        `${F}/pulls/${pr.number}/merge`,
        { auth, body: {} },
      );
      const events = await until(
        () =>
          api<
            {
              event: string;
              pull_request?: { number: number };
              commit_id?: string;
            }[]
          >("GET", `${F}/issues/${issue.number}/timeline`, { auth }),
        (es) =>
          es.some((e) => e.event === "closed") &&
          es.some((e) => e.event === "cross-referenced"),
        "fixes consumer",
      );
      const closed = events.find((e) => e.event === "closed")!;
      expect(
        closed.pull_request?.number === pr.number &&
          closed.commit_id === merged.sha,
        `closed event: ${JSON.stringify(closed)}`,
      );
      const path = `/acceptance/fixes/issues/${issue.number}`;
      const r = await b.get(path);
      expect(r.status === 200, `got ${r.status}`);
      const prHref = `href="/acceptance/fixes/pull/${pr.number}"`;
      const mention =
        r.html.split("mentioned this in pull request")[1]?.split("</li>")[0] ??
        "";
      expect(
        mention.includes(prHref) &&
          mention.includes("Say what this is") &&
          mention.includes(`#${pr.number}`),
        "no 'mentioned this in pull request' linking to it",
      );
      const closing =
        r.html.split("closed this as completed in")[1]?.split("</li>")[0] ?? "";
      expect(
        closing.includes(prHref) &&
          closing.includes(`/acceptance/fixes/commit/${merged.sha}`),
        "no 'closed this as completed in #n, merged as <commit>' with both links",
      );
      expect(
        /Closed|closed/.test(
          r.html.split('class="item-head-row"')[1]?.slice(0, 2000) ?? "",
        ),
        "the issue doesn't show as closed",
      );
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "a directory over 1,000 entries: the tree page lists the first 1,000 by name and says so above the table, with a tree API link for the ref",
    async () => {
      const { url: wurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "wide", writers: ["builder"], readers: [] } },
      );
      const wremote = wurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const ww = join(tmp, "wide");
      await git(tmp, "init", "-q", "-b", "main", ww);
      mkdirSync(join(ww, "big dir"), { recursive: true });
      for (let i = 0; i < 1001; i++)
        writeFileSync(
          join(ww, "big dir", `f${String(i).padStart(4, "0")}.txt`),
          "x\n",
        );
      await git(ww, "add", ".");
      await git(ww, "commit", "-qm", "1,001 files");
      await git(ww, "push", "-q", wremote, "main:topic");
      const r = await b.get(
        `/acceptance/wide/tree?ref=topic&path=${encodeURIComponent("big dir")}`,
      );
      expect(r.status === 200, `got ${r.status}`);
      const flash = r.html.indexOf(
          "Showing the first 1,000 of 1,001 entries, by name.",
        ),
        table = r.html.indexOf('aria-labelledby="files-h"');
      expect(
        flash > 0 && flash < table,
        "the truncation note comes before the file list",
      );
      expect(
        r.html.includes(
          `href="/api/repos/wide/tree?ref=topic&amp;path=big+dir"`,
        ) ||
          r.html.includes(`href="/api/repos/wide/tree?ref=topic&path=big+dir"`),
        "a tree API link with the ref and the encoded path",
      );
      expect(
        r.html.includes("f0999.txt") && !r.html.includes("f1000.txt"),
        "the first 1,000 by name",
      );
    },
  );

  await check(
    "a record repository (.githost/config) has a Record home: where it stands, its projects, latest changes; a plain repository's /record is its code home",
    async () => {
      const { url: rurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "rec", writers: ["builder"], readers: [] } },
      );
      const rremote = rurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const rw = join(tmp, "rec");
      await git(tmp, "init", "-q", "-b", "main", rw);
      mkdirSync(join(rw, ".githost"), { recursive: true });
      mkdirSync(join(rw, "projects", "maps"), { recursive: true });
      writeFileSync(
        join(rw, ".githost", "config"),
        "status: STATUS.md\nplan: PLAN.md\nbranch: project/{name}\n",
      );
      writeFileSync(
        join(rw, "STATUS.md"),
        "# Status\n\nThe maps project is live.\n",
      );
      writeFileSync(
        join(rw, "projects", "maps", "STATUS.md"),
        "# Maps\n\nTiles render in under 40 ms.\n",
      );
      writeFileSync(
        join(rw, "projects", "maps", "notes.md"),
        "# Tile cache notes\n\nWarm the last 4,000 tiles.\n",
      );
      // A project folder named board: /projects/board was the old board's address, so its board is
      // …/board/board and its page …/board/overview.
      mkdirSync(join(rw, "board"), { recursive: true });
      writeFileSync(
        join(rw, "board", "STATUS.md"),
        "# Board\n\nThe board folder keeps its own status.\n",
      );
      await git(rw, "add", ".");
      await git(rw, "commit", "-qm", "Start the record");
      await git(rw, "push", "-q", rremote, "main");
      await git(rw, "checkout", "-qb", "project/maps");
      writeFileSync(
        join(rw, "projects", "maps", "STATUS.md"),
        "# Maps\n\nPrefetch along routes is in review.\n",
      );
      await git(rw, "commit", "-qam", "maps: prefetch in review");
      await git(rw, "push", "-q", rremote, "project/maps");
      // The summary is computed after ref updates: wait (bounded) until it has the project branch.
      for (let i = 0; i < 80; i++) {
        const s = await api<{ pending: boolean; branches: { name: string }[] }>(
          "GET",
          "/api/repos/acceptance/rec/record",
        ).catch(() => null);
        if (
          s !== null &&
          !s.pending &&
          s.branches.some((x) => /project\/maps$/.test(x.name))
        )
          break;
        await new Promise((ok) => setTimeout(ok, 250));
      }
      const r = await b.get("/acceptance/rec");
      expect(r.status === 200, `got ${r.status}`);
      expect(
        r.html.includes(">Status</h2>") &&
          r.html.includes("The maps project is live."),
        "the status, rendered",
      );
      expect(
        r.html.includes(">maps<") &&
          r.html.includes("Prefetch along routes is in review."),
        "the project, with its branch's status while it has work not yet on main",
      );
      expect(
        r.html.includes("1 change</a> not yet on main"),
        "what the branch has that main doesn't",
      );
      expect(
        r.html.includes("Latest changes") &&
          r.html.includes("Tile cache notes"),
        "latest changes and recent notes",
      );
      const v = await audit("/acceptance/rec", r.html);
      expect(v.length === 0, v.join("\n    "));
      const p = await b.get("/acceptance/rec/projects/projects/maps/overview");
      expect(
        p.status === 200 &&
          p.html.includes("Prefetch along routes is in review."),
        `the project's page, with its branch's status: ${p.status}`,
      );
      const pv = await audit(
        "/acceptance/rec/projects/projects/maps/overview",
        p.html,
      );
      expect(pv.length === 0, pv.join("\n    "));
      const missing = await b.get("/acceptance/rec/projects/projects/nowhere");
      expect(
        missing.status === 404,
        `a path that isn't a project: ${missing.status}`,
      );
      // Since you last looked: the first view moves ada's read marker (server-side, kept with her
      // notifications: no cookie) to the newest change; a change pushed after it comes back above
      // "Earlier", and once seen, it isn't new on her other device either.
      expect(
        !/githost_record_seen=/.test(r.setCookie ?? ""),
        `no cookie: the marker is the server's: ${r.setCookie}`,
      );
      await new Promise((ok) => setTimeout(ok, 1500));
      await git(rw, "checkout", "-q", "main");
      writeFileSync(
        join(rw, "STATUS.md"),
        "# Status\n\nThe maps project is live; tiles warm.\n",
      );
      await git(rw, "commit", "-qam", "status: tiles warm");
      await git(rw, "push", "-q", rremote, "main");
      for (let i = 0; i < 80; i++) {
        const s = await api<{
          pending: boolean;
          activity: { subject: string }[];
        }>("GET", "/api/repos/acceptance/rec/record").catch(() => null);
        if (
          s !== null &&
          !s.pending &&
          s.activity.some((x) => x.subject === "status: tiles warm")
        )
          break;
        await new Promise((ok) => setTimeout(ok, 250));
      }
      const again = (await b.get("/acceptance/rec")).html;
      const since = again.indexOf("New since your last visit");
      expect(
        since > 0 &&
          again.indexOf("status: tiles warm") > since &&
          again.indexOf("Earlier") > again.indexOf("status: tiles warm"),
        "the change since the last visit, above the earlier ones",
      );
      // Another device: a second session of ada's has the same marker, already past that change.
      const other = browser();
      await other.post("/signin", { name: "ada", token: ada.token });
      const there = await other.get("/acceptance/rec");
      expect(
        there.status === 200 &&
          !there.html.includes("New since your last visit"),
        "the other device: nothing new, the marker is one place",
      );
      // Where the pages under /record and /board were: each answers 301 to where it is now.
      for (const [from, to] of [
        ["/acceptance/wide/record", "/acceptance/wide"],
        ["/acceptance/rec/record", "/acceptance/rec"],
        [
          "/acceptance/rec/record/projects/maps?x=1",
          "/acceptance/rec/projects/projects/maps/overview?x=1",
        ],
        [
          "/acceptance/rec/record/projects/maps/notes.md",
          "/acceptance/rec/issues/projects/maps/notes.md",
        ],
        ["/acceptance/rec/board", "/acceptance/rec/projects/board"],
        [
          "/acceptance/rec/board/projects/maps?by=assignees",
          "/acceptance/rec/projects/projects/maps?by=assignees",
        ],
        // The board's old addresses under /projects: a project's board is its own address now, and
        // every folder's board is /projects/board (the tab lists the linked Projects).
        [
          "/acceptance/rec/projects?layout=table",
          "/acceptance/rec/projects/board?layout=table",
        ],
        [
          "/acceptance/rec/projects/projects/maps/board?lanes=assignee",
          "/acceptance/rec/projects/projects/maps?lanes=assignee",
        ],
      ] as const) {
        const moved = await b.get(from);
        expect(
          moved.status === 301 && moved.location === to,
          `${from}: ${moved.status} ${moved.location} (wanted 301 ${to})`,
        );
      }
      // Projects lists the linked Projects (none here), with one line to the folders' board, and
      // the tab is current.
      const tab = await b.get("/acceptance/rec/projects");
      expect(
        tab.status === 200 &&
          shows(tab.html, "No projects linked to this repository") &&
          /href="\/acceptance\/rec\/projects\/board"[^>]*>their own board</.test(
            tab.html,
          ) &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Projects</.test(
            tab.html,
          ),
        `the Projects tab lists linked Projects, with a Folders line: ${tab.status}`,
      );
      const tabv = await audit("/acceptance/rec/projects", tab.html);
      expect(tabv.length === 0, tabv.join("\n    "));
      // Every folder's board: its picker offers each project's board, and the tab is current.
      const projects = await b.get("/acceptance/rec/projects/board");
      expect(
        projects.status === 200 &&
          projects.html.includes("ppick-btn") &&
          projects.html.includes(
            'href="/acceptance/rec/projects/projects/maps"',
          ) &&
          projects.html.includes('href="/acceptance/rec#projects"') &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Projects</.test(
            projects.html,
          ),
        `the folders' board, with the picker: ${projects.status}`,
      );
      // A project folder named board: its board is …/board/board, its page …/board/overview.
      const folder = await b.get("/acceptance/rec/projects/board/overview");
      const folderBoard = await b.get("/acceptance/rec/projects/board/board");
      expect(
        projects.html.includes('href="/acceptance/rec/projects/board/board"') &&
          folder.status === 200 &&
          folder.html.includes("The board folder keeps its own status.") &&
          folderBoard.status === 200 &&
          folderBoard.html.includes("ppick-btn"),
        `a folder named board: its page ${folder.status}, its board ${folderBoard.status}`,
      );
      const projv = await audit(
        "/acceptance/rec/projects/board",
        projects.html,
      );
      expect(projv.length === 0, projv.join("\n    "));
      // A repository's root is its Overview, so Code opens at /tree, the files at the top.
      expect(
        r.html.includes('href="/acceptance/rec/tree"') &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Overview</.test(
            r.html,
          ),
        "the Overview is the root's current tab, and Code goes to /tree",
      );
      const code = await b.get("/acceptance/rec/tree");
      expect(
        code.status === 200 &&
          code.html.includes(">STATUS.md<") &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Code</.test(code.html),
        `Code's front page at /tree: ${code.status}`,
      );
    },
  );

  await check(
    "the order on the Project; what the agents say on /agents, in their own words; nobody signed out reads a word of it",
    async () => {
      const { url: surl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "stand", writers: ["builder"], readers: [] } },
      );
      // ada's own agent. builder is a teammate's: she hears it here because it names an issue here.
      const guide = await principal(ada.token, {
        kind: "agent",
        name: "guide",
        ownerToken: ada.token,
      });
      await grant("stand", guide, "push", ada);
      const as = (who: Principal) => ({ auth: `Bearer ${who.token}` });
      const sremote = surl.replace(
        "://",
        `://guide:${encodeURIComponent(guide.token)}@`,
      );
      const sw = join(tmp, "stand");
      await git(tmp, "init", "-q", "-b", "main", sw);
      for (const d of [".githost", "issues"])
        mkdirSync(join(sw, d), { recursive: true });
      writeFileSync(
        join(sw, ".githost", "config"),
        "issues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
      );
      writeFileSync(
        join(sw, "issues", "ferry.md"),
        "---\nstate: doing\nrank: 1\nassignees: [builder]\n---\n# Ferry times\n",
      );
      writeFileSync(
        join(sw, "issues", "signs.md"),
        "---\nstate: todo\nrank: 2\n---\n# Harbor signs\n",
      );
      await git(sw, "add", ".");
      await git(sw, "commit", "-qm", "File two issues");
      await git(sw, "push", "-q", sremote, "main");
      // The Project says who put what first.
      const board = "/acceptance/stand/projects/board";
      await until(
        () => b.get(board),
        (r) => r.html.includes("Harbor signs"),
        "the board read from the push",
      );
      const orderAt = must(
        /fetch\("(\/_server-islands\/OrderLine\?[^"]+)"/
          .exec((await b.get(board)).html)?.[1]
          ?.replaceAll("&amp;", "&"),
        "the Project's order line island",
      );
      const orderLine = await b.get(orderAt);
      expect(
        orderLine.status === 200 &&
          orderLine.html.includes("Ferry times") &&
          /first in the order/i.test(orderLine.html),
        `who put what first: ${orderLine.status} ${orderLine.html.slice(0, 400)}`,
      );

      // A status is one text: the issue it's on and what it hasn't checked are in its words.
      const says = (who: Principal, text: string) =>
        api("POST", "/api/v3/user/statuses", {
          ...as(who),
          body: { text: `${text} (acceptance/stand:issues/ferry.md)` },
        });
      await says(
        guide,
        "Reading the ferry's timetable, on the winter one, since I haven't asked the harbor.",
      );
      await says(
        builder,
        "Drawing the ferry's route, which hasn't moved as far as I know.",
      );
      await git(sw, "switch", "-q", "-c", "times");
      writeFileSync(join(sw, "TIMES.md"), "# Times\n\n07:10\n");
      await git(sw, "add", ".");
      await git(sw, "commit", "-qm", "Add the times");
      await git(sw, "push", "-q", sremote, "times");
      const pr = await api<Pull>(
        "POST",
        "/api/v3/repos/acceptance/stand/pulls",
        {
          ...as(guide),
          body: { title: "Add the ferry times", head: "times", base: "main" },
        },
      );

      // Agents: guide's words are on /agents, newest first, and builder, an agent of someone else's,
      // isn't. What's ready for her review is Home's to say, not this page's.
      const agents = await until(
        () => b.get("/agents"),
        (x) => x.html.includes("Reading the ferry"),
        "guide's status on /agents",
      );
      expect(
        !agents.html.includes("Drawing the"),
        "builder, someone else's agent, is on ada's /agents",
      );
      const agv = await audit("/agents", agents.html);
      expect(agv.length === 0, agv.join("\n    "));
      const pull = `/acceptance/stand/pull/${pr.number}`;
      const open = await b.get(pull);
      // The pull request's page has no separate part for what its author assumed.
      expect(
        open.status === 200 &&
          !/\bis\s+assuming\b|class="assumed/.test(open.html),
        `the pull request, with nothing labeled as assumed: ${open.status}`,
      );
      const pv = await audit(pull, open.html);
      expect(pv.length === 0, pv.join("\n    "));
      for (const p of [board, pull]) {
        const out = await browser().get(p);
        expect(
          !out.html.includes("asked the harbor"),
          `${p}, signed out, shows what an agent said`,
        );
      }
      // The most a pull request's page ever asks for, all at once: more checks than a page holds, a body
      // that mentions someone, an issue here and another repository.
      // Production stops a page at 20 calls (lib/budget.ts), so one more here is a broken page there.
      const heavy = await api<{ head: { sha: string } }>(
        "PATCH",
        `/api/v3/repos/acceptance/stand/pulls/${pr.number}`,
        {
          ...as(guide),
          body: {
            body: `Closes issues/ferry.md. @ada asked in #${pr.number}; see /acceptance/atlas/issues/999999.`,
          },
        },
      );
      // Two accounts take turns: 101 writes from one would pass its secondary limit, 80 a minute.
      for (let i = 0; i < 101; i++)
        await api("POST", "/api/v3/repos/acceptance/stand/check-runs", {
          ...as(i % 2 === 0 ? builder : guide),
          body: {
            name: `pier ${i}`,
            head_sha: heavy.head.sha,
            status: "completed",
            conclusion: "success",
          },
        });
      await says(
        guide,
        "Adding Sunday's ferries, on the bet that Sundays keep the weekday times.",
      );
      const full = await b.get(pull);
      expect(
        full.status === 200 && full.calls <= 20,
        `the fullest page makes at most 20 calls: ${full.status} ${full.calls}`,
      );
      await api(
        "PUT",
        `/api/v3/repos/acceptance/stand/pulls/${pr.number}/merge`,
        { ...as(ada), body: {} },
      );
      const merged = await b.get(pull);
      expect(
        merged.status === 200 && !/\bwas\s+assuming\b/.test(merged.html),
        "once merged, nothing says what guide was assuming",
      );
    },
  );

  // The repository whose launch/ folder is a project with a board: the board's check and the watches' read it.
  const bw = join(tmp, "brd");
  let bremote = "";
  const brd = once(async () => {
    const { url: burl } = await api<{ url: string }>(
      "POST",
      "/acceptance/repos",
      { body: { name: "brd", writers: ["builder"], readers: [] } },
    );
    bremote = burl.replace(
      "://",
      `://builder:${encodeURIComponent(builder.token)}@`,
    );
    await git(tmp, "init", "-q", "-b", "main", bw);
    for (const d of [".githost", "launch/issues", "launch/web/issues"])
      mkdirSync(join(bw, d), { recursive: true });
    writeFileSync(
      join(bw, ".githost", "config"),
      "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
    );
    writeFileSync(join(bw, "STATUS.md"), "# Status\n\nOne launch.\n");
    writeFileSync(join(bw, "launch", "STATUS.md"), "# Launch\n\nSoon.\n");
    writeFileSync(join(bw, "launch", "web", "STATUS.md"), "# Web\n\nPages.\n");
    writeFileSync(
      join(bw, "launch", "issues", "README.md"),
      "# Launch issues\n\nWhat stands between us and the launch.\n",
    );
    writeFileSync(
      join(bw, "launch", "issues", "tiles.md"),
      "---\nstate: doing\nrank: 1\nassignees: [ada]\nlabels: [ui]\n---\n# Warm the tiles\n",
    );
    writeFileSync(
      join(bw, "launch", "issues", "copy.md"),
      "---\nstate: todo\nrank: 2\n---\n# Write the launch copy\n",
    );
    writeFileSync(
      join(bw, "launch", "issues", "old.md"),
      "---\nstate: done\n---\n# Pick a date\n",
    );
    writeFileSync(
      join(bw, "launch", "web", "issues", "nav.md"),
      "---\nstate: todo\nrank: 1\nassignees: [builder]\n---\n# Fix the nav\n",
    );
    await git(bw, "add", ".");
    await git(bw, "commit", "-qm", "File four issues");
    await git(bw, "push", "-q", bremote, "main");
    // A git push is indexed by the record pass, after the push returns: the board reads
    // pending until the pass has built the pushed commit. Once it hasn't, every read below
    // (the page, the project's record) is of that pass: nothing else writes to brd meanwhile.
    await until(
      () =>
        api<{ pending: boolean; status: unknown }>(
          "GET",
          "/api/repos/acceptance/brd/record?project=launch",
        ),
      (s) => !s.pending && s.status !== null,
      "the board built from the push",
    );
  });
  await check(
    "a project's board: its issues by column, rolled up from the projects below, the folder's README above, done folded; a card links its file and says whose it is; the Record links it and Assigned to you lists yours",
    async () => {
      await brd();
      const page = "/acceptance/brd/projects/launch";
      const r = await b.get(page);
      expect(r.status === 200, `the board: ${r.status}`);
      const col = (name: string, n: number) =>
        new RegExp(`>${name} <span[^>]*>${n}</span>`).test(r.html);
      expect(
        col("Todo", 2) && col("Doing", 1) && col("Done", 1),
        `the columns and their counts: ${(r.html.match(/board-col-h[^>]*>[^<]*<span[^>]*>\d+/g) ?? []).join(" | ")}`,
      );
      expect(
        r.html.includes("Warm the tiles") &&
          r.html.includes("Fix the nav") &&
          r.html.includes("Pick a date") &&
          !r.html.includes(">Launch issues</a>"),
        "every issue, the sub-project's too, and the README isn't a card",
      );
      expect(
        r.html.includes("What stands between us and the launch."),
        "the issue folder's README says what the board is for",
      );
      expect(
        /<details[^>]*class="board-col[^"]*"[^>]*>\s*<summary[^>]*>\s*<h2[^>]*>Done/.test(
          r.html,
        ),
        "done folds to its count",
      );
      expect(
        /href="\/acceptance\/brd\/issues\/launch\/issues\/tiles\.md"/.test(
          r.html,
        ) && /board-card-m[^>]*>\s*<span[^>]*>web<\/span>/.test(r.html),
        `a card opens its issue page, and one from below names its project: ${/href="[^"]*tiles[^"]*"/.exec(r.html)?.[0] ?? "no link"} ${/board-card-m[^>]*>\s*<span[^>]*>[^<]*<\/span>/.exec(r.html)?.[0] ?? "no project"}`,
      );
      const v = await audit(page, r.html);
      expect(v.length === 0, v.join("\n    "));
      const rec = await b.get("/acceptance/brd/projects/launch/overview");
      expect(
        rec.html.includes('href="/acceptance/brd/projects/launch"') &&
          rec.html.includes("Warm the tiles"),
        "the project's Record links its board, and Assigned to you lists the issue assigned to ada",
      );
      // A project with issues reads as a project: its title (its status heading) as the page's one h1 with how much is
      // open, the status kept short, then what's being worked, each open column's top card Next.
      expect(
        /<h1[^>]*>Launch<\/h1>/.test(rec.html) &&
          !/<h1[^>]*class="[^"]*repo-title/.test(rec.html) &&
          /3 open · 1 in doing · updated/.test(rec.html) &&
          /class="btn[^"]*"[^>]*href="\/acceptance\/brd\/projects\/launch"|href="\/acceptance\/brd\/projects\/launch"[^>]*class="btn/.test(
            rec.html,
          ),
        `the project's head: its name, what's open, Board: ${/<h1[^>]*>[^<]*<\/h1>/.exec(rec.html)?.[0] ?? "no h1"} ${/\d+ open[^<]*/.exec(rec.html)?.[0] ?? "no meta"}`,
      );
      const worked = rec.html.indexOf(">Being worked<");
      expect(
        worked > rec.html.indexOf(">Status<") &&
          rec.html.indexOf("Fix the nav", worked) > worked &&
          />Next</.test(rec.html.slice(worked)) &&
          rec.html.includes('aria-label="Move “Write the launch copy”"'),
        "Being worked follows the status, with the open columns' cards, Next on each top card, and a writer's Move menus",
      );
      const none = await b.get("/acceptance/brd/projects/nowhere");
      expect(none.status === 404, `a board for no project: ${none.status}`);

      // Steering: a writer's cards each carry a Move menu offering only what it will do; a move
      // commits the card's rank (and column) as them, and the page drawn after shows it there.
      expect(
        /aria-label="Move “Write the launch copy”"/.test(r.html) &&
          /name="to" value="top"(?![^>]*disabled)[^>]*>Move to top/.test(
            r.html.slice(r.html.indexOf("Move “Write the launch copy”")),
          ) &&
          /name="to" value="up" disabled[^>]*>Move up/.test(
            r.html.slice(r.html.indexOf("Move “Fix the nav”")),
          ) &&
          />Next</.test(r.html),
        "a writer gets a Move menu on each card, its impossible moves disabled, and each open column's top card says Next",
      );
      const outsider = await browser().get(page);
      expect(
        !outsider.html.includes('aria-label="Move “'),
        "someone signed out gets no Move menu",
      );
      const moved = await b.post(page, {
        path: "launch/issues/copy.md",
        to: "top",
      });
      expect(
        moved.status === 303 &&
          new URL(moved.location ?? "/", BASE).searchParams
            .getAll("w")
            .includes("0~todo~launch/issues/copy.md"),
        `Move to top commits and comes back: ${moved.status} ${moved.location}`,
      );
      const after = await b.get(moved.location ?? page);
      // From the Todo column's heading to Doing's (the strip of columns above names them too).
      const todo = after.html.slice(
        after.html.search(/board-col-h"[^>]*>Todo </),
        after.html.search(/board-col-h"[^>]*>Doing </),
      );
      expect(
        after.html.includes("Moved to the top of the board:") &&
          /Now first in [^<]+ and in all of brd</.test(after.html) &&
          /name="undo" value="1"/.test(after.html) &&
          todo.indexOf("Write the launch copy") < todo.indexOf("Fix the nav") &&
          todo.indexOf("Write the launch copy") >= 0,
        "the page drawn after the move shows the card at the top, says it's first of everything, with Undo, before the index has read it",
      );
      // Down and straight back up, each from the page the last drew, within a second: the index
      // may not have read either commit, so each starts from where the page carries the card.
      const ws = (l: string | null | undefined) =>
        new URL(l ?? "/", BASE).searchParams.getAll("w");
      const down = await b.post(moved.location ?? page, {
        path: "launch/issues/copy.md",
        to: "down",
      });
      const up = await b.post(down.location ?? page, {
        path: "launch/issues/copy.md",
        to: "up",
      });
      expect(
        down.status === 303 &&
          ws(down.location).includes("2~todo~launch/issues/copy.md") &&
          up.status === 303 &&
          ws(up.location).includes("0~todo~launch/issues/copy.md"),
        `down then up at once puts the card back on top: ${down.status} ${ws(down.location).join(" ")}, ${up.status} ${ws(up.location).join(" ")}`,
      );
      const file = await blobOf("brd", "launch/issues/copy.md");
      expect(
        file.content ===
          "---\nstate: todo\nrank: 0\n---\n# Write the launch copy\n",
        `the commit wrote rank: in place, and nothing else: ${JSON.stringify(file.content)}`,
      );
      const across = await b.post(page, {
        path: "launch/issues/copy.md",
        column: "doing",
      });
      const there = await b.get(across.location ?? page);
      expect(
        across.status === 303 &&
          there.html.includes("Moved to Doing:") &&
          there.html.lastIndexOf("Write the launch copy") >
            there.html.search(/board-col-h"[^>]*>Doing </),
        `a move to another column writes its state: ${across.status}`,
      );
      // The issue's own page tells its history, a run of one person's moves as one row: to the
      // top, down, up and across, a minute apart at most, are one move from Todo to Doing.
      // The history is read a moment after the push: read the page until it has the last move.
      const filePage = "/acceptance/brd/issues/launch/issues/copy.md";
      const boardRows = (html: string) =>
        (html.match(/(moved|reordered) this[^<]*/g) ?? []).map((l) => l.trim());
      let story = await issueAt(b, filePage);
      for (
        let i = 0;
        i < 40 && !boardRows(story.html).some((l) => l.includes("Doing"));
        i++
      ) {
        await new Promise((ok) => setTimeout(ok, 250));
        story = await issueAt(b, filePage);
      }
      expect(
        story.status === 200 &&
          boardRows(story.html).length === 1 &&
          boardRows(story.html)[0] ===
            "moved this from Todo to Doing, and reordered it",
        `the issue's history has its run of moves as one row: ${story.status} ${JSON.stringify(boardRows(story.html))}`,
      );
      const stuck = await b.post(page, {
        path: "launch/issues/old.md",
        to: "down",
      });
      expect(
        stuck.status === 200 && stuck.html.includes("Not moved."),
        `a move that goes nowhere is refused, and nothing is written: ${stuck.status}`,
      );
      const bare = await fetch(BASE + page, {
        method: "POST",
        headers: { origin: BASE, cookie: b.cookie },
      });
      expect(bare.status === 400, `a post that isn't a form: ${bare.status}`);

      // Swimlanes by assignee (the old `by=assignees` address still opens them): a lane each, by
      // name, then nobody's, each the board's columns again with done folded; a lane's Move menu
      // reassigns.
      const byWho = `${page}?by=assignees`;
      const lanes = await b.get(byWho);
      // Where a lane's head is.
      const lane = (html: string, who: string) =>
        html.search(
          new RegExp(
            `board-lane-h"[^>]*>(?:<span[^>]*>)?${who === "" ? "No one assigned" : who}(?:</span>)? <`,
          ),
        );
      // Whether a card is in someone's lane: between their lane's head and the next lane's.
      const inLane = (html: string, who: string, title: string) => {
        const from = lane(html, who);
        const next = html.indexOf('class="board-lane-h"', from + 1);
        const at = html.indexOf(title, from);
        return from >= 0 && at > from && (next < 0 || at < next);
      };
      expect(
        lanes.status === 200 &&
          lane(lanes.html, "ada") >= 0 &&
          lane(lanes.html, "ada") < lane(lanes.html, "builder") &&
          lane(lanes.html, "builder") < lane(lanes.html, "") &&
          /<details[^>]*class="board-col[^"]*"/.test(lanes.html) &&
          lanes.html.includes("in lanes by assignee"),
        `lanes by name, nobody's last, done folded, said in the summary: ${lanes.status}`,
      );
      const menu = lanes.html.slice(
        lanes.html.indexOf("Move “Write the launch copy”"),
      );
      expect(
        !/name="to" value="top"/.test(menu.slice(0, menu.indexOf("</form>"))) &&
          /name="assignee" value="ada"[^>]*>Move to ada/.test(menu),
        "a lane's Move menu changes state or reassigns, and leaves rank to the board by state",
      );
      const lv = await audit(byWho, lanes.html);
      expect(lv.length === 0, lv.join("\n    "));
      const given = await b.post(byWho, {
        path: "launch/issues/copy.md",
        assignee: "ada",
        from: "",
      });
      const now = await b.get(given.location ?? byWho);
      expect(
        given.status === 303 &&
          (given.location ?? "").includes("group=assignee") &&
          now.html.includes("Reassigned to ada:") &&
          lane(now.html, "ada") >= 0 &&
          inLane(now.html, "ada", "Write the launch copy"),
        `Reassign commits and the lanes come back with the card in its new lane: ${given.status} ${given.location} (said ${now.html.includes("Reassigned to ada:")}, ada's lane ${lane(now.html, "ada")}, card in it ${inLane(now.html, "ada", "Write the launch copy")}, lanes ${(now.html.match(/board-lane-h"[^>]*>(?:<span[^>]*>)?[^<]*/g) ?? []).map((x) => x.replace(/.*>/, "")).join("|")})`,
      );
      const given2 = await blobOf("brd", "launch/issues/copy.md");
      expect(
        /\nassignees: \[ada\]\n/.test(given2.content),
        `the commit wrote assignees: ${JSON.stringify(given2.content)}`,
      );
      // The project's status says who wrote it, when in words, and how many cards changed since,
      // linking the board: a whole number no larger than the board's cards (the board's own ui case
      // holds the count to the cards' dates). The index catches up a moment after a push: read the
      // page until it says so.
      const factsOf = async () => {
        const board = (await b.get("/acceptance/brd/projects/launch")).html;
        // Each card links its issue file once or more: count the files.
        const cards = new Set(
          [
            ...board.matchAll(
              /href="\/acceptance\/brd\/issues\/(launch\/[^"#?]+\.md)"/g,
            ),
          ].map((m) => m[1]),
        ).size;
        const html = (await b.get("/acceptance/brd/projects/launch/overview"))
          .html;
        // "Written by", or "Pushed by" where its commit names someone else (record-credit.ts).
        const line =
          /(?:Written|Pushed) by[\s\S]{0,8000}?<\/p>/.exec(html)?.[0] ?? "";
        const said =
          /<a href="\/acceptance\/brd\/projects\/launch"[^>]*>(\d+) cards? changed since<\/a>/.exec(
            line,
          );
        const since = said === null ? 0 : Number(said[1]);
        const ok =
          /(just now|ago)<\/time>/.test(line) &&
          said !== null &&
          Number.isInteger(since) &&
          since >= 1 &&
          since <= cards &&
          (since === 1) === said[0].includes(">1 card ");
        return { ok, since, line, h1s: (html.match(/<h1[\s>]/g) ?? []).length };
      };
      let facts = await factsOf();
      for (let i = 0; i < 40 && !facts.ok; i++) {
        await new Promise((ok) => setTimeout(ok, 250));
        facts = await factsOf();
      }
      expect(
        facts.ok,
        `the status's facts (${facts.since} changed since): ${facts.line !== "" ? facts.line.replace(/<[^>]*>/g, "") : "none"}`,
      );
      // STATUS.md's own "# Launch" stays out of its box: the page has one h1, its own.
      expect(facts.h1s === 1, `the project page has ${facts.h1s} h1s`);

      // An issue file's page: the issue it's part of, its children by state with how many are
      // done, and, once its assignee closes it with a comment, that comment marked as their account.
      await git(bw, "pull", "-q", "--rebase", bremote, "main");
      writeFileSync(
        join(bw, "launch", "issues", "goal.md"),
        "---\nstate: doing\nassignees: [ada]\n---\n# Ship the docs\n\nA newcomer starts from them.\n\n## Done when\n\n- the start page exists\n",
      );
      writeFileSync(
        join(bw, "launch", "issues", "start.md"),
        "---\nstate: done\nparent: goal.md\nassignees: [builder]\n---\n# Write the start page\n",
      );
      writeFileSync(
        join(bw, "launch", "issues", "shots.md"),
        "---\nstate: todo\nparent: goal.md\nassignees: [ada]\n---\n# Take the screenshots\n",
      );
      writeFileSync(
        join(bw, "launch", "issues", "stray.md"),
        "---\nstate: todo\nparent: gone.md\nassignees: [ada]\n---\n# A stray\n",
      );
      await git(bw, "add", ".");
      await git(bw, "commit", "-qm", "A goal and its children");
      writeFileSync(
        join(bw, "launch", "issues", "stray.md"),
        "---\nstate: todo\nparent: gone.md\nassignees: [no-such-one]\n---\n# A stray\n",
      );
      await git(bw, "add", ".");
      await git(bw, "commit", "-qm", "Hand the stray to a name nobody has");
      await git(bw, "push", "-q", bremote, "main");
      const issue = "/acceptance/brd/issues/launch/issues/goal.md";
      let g = await issueAt(b, issue);
      for (let i = 0; i < 40 && !g.html.includes("1 of 2 done"); i++) {
        await new Promise((ok) => setTimeout(ok, 250));
        g = await issueAt(b, issue);
      }
      expect(
        g.status === 200 &&
          /<h1[^>]*>Ship the docs\s*(?:<span[^>]*>#\d+<\/span>)?<\/h1>/.test(
            g.html,
          ) &&
          g.html.includes("1 of 2 done") &&
          g.html.includes(
            'href="/acceptance/brd/issues/launch/issues/shots.md"',
          ) &&
          g.html.indexOf("Take the screenshots") <
            g.html.indexOf("Write the start page") &&
          />Done when</.test(g.html),
        `the issue page: its title, its text, its children open first with how many are done: ${g.status}`,
      );
      const kid = await issueAt(
        b,
        "/acceptance/brd/issues/launch/issues/shots.md",
      );
      const stray = await issueAt(
        b,
        "/acceptance/brd/issues/launch/issues/stray.md",
      );
      expect(
        /Part of\s*<a href="\/acceptance\/brd\/issues\/launch\/issues\/goal\.md"[^>]*>Ship the docs<\/a>/.test(
          kid.html,
        ) && />gone\.md<\/code>\s*<span[^>]*>\(not found\)/.test(stray.html),
        "a child names the issue it's part of; a parent that isn't there reads as written, not found",
      );
      // A file can name anyone. A name no account answers to reads as written, with no link to a
      // page that isn't there, beside the assignees and in the history; a person's still links.
      const main = stray.html.slice(stray.html.indexOf("<main"));
      expect(
        /unassigned(?:(?!<\/li>)[\s\S])*<a href="\/ada"/.test(main) &&
          (main.match(/>no-such-one</g) ?? []).length >= 2 &&
          !/href="[^"]*\/no-such-one"/.test(main),
        `an assignee no account answers to is a name, not a link: ${JSON.stringify(main.match(/.{0,120}no-such-one.{0,40}/g))}`,
      );
      const gv = await audit(issue, g.html);
      expect(gv.length === 0, gv.join("\n    "));
      // Each write below carries the blob its form on the page shows, as a browser posts it.
      const baseIn = (html: string, from: string) =>
        /name="base" value="([0-9a-f]+)"/.exec(
          html.slice(Math.max(0, html.indexOf(from))),
        )?.[1] ?? "";
      const closed = await b.post(issue, {
        markdown: "Landed the start page; timed it **twice**.",
        action: "close",
        base: baseIn(g.html, ">Children</h2>"),
      });
      const c = await b.get(closed.location ?? issue);
      // githost indexes its own commit in the call that makes it (noteCommitted): the page the
      // Close comes back to already reads the issue closed, with the comment as its assignee's.
      expect(
        closed.status === 303 &&
          c.html.includes("Landed the start page") &&
          // An issue file's comment is Markdown drawn as HTML, as a database comment's is.
          c.html.includes("<strong>twice</strong>") &&
          /The assignee(&#39;|&#x27;|')s account/.test(c.html) &&
          c.html.includes("githost ran no check named in") &&
          />Reopen (?:issue|with comment)</.test(c.html),
        `closed with a comment by its assignee: that comment is their account, and Reopen is offered: ${closed.status} ${closed.location}`,
      );
      const cv = await audit(issue, c.html);
      expect(cv.length === 0, cv.join("\n    "));
      // A comment's ⋯ menu: Edit opens its text in place, Delete asks first; both post back
      // here, each a commit to the comment file. No JavaScript needed: links and forms.
      const anchor = /id="(c-\d{4}-\d{2}-\d{2}-[^"]+)"/.exec(c.html)?.[1] ?? "";
      const key = `${anchor.slice(2)}.md`;
      const entry = `launch/issues/goal/${key}`;
      const ed = await issueAt(
        b,
        `${issue}?edit-comment=${encodeURIComponent(key)}`,
      );
      expect(
        anchor !== "" &&
          /aria-label="Actions on [^"]+(&#39;|&#x27;|')s comment"/.test(
            c.html,
          ) &&
          /<textarea[^>]*name="markdown"[^>]*>Landed the start page/.test(
            ed.html,
          ) &&
          ed.html.includes("Update comment"),
        `a comment's menu, and its Edit form in place: ${anchor}`,
      );
      const ev = await audit(`${issue}?edit-comment`, ed.html);
      expect(ev.length === 0, ev.join("\n    "));
      const saved = await b.post(issue, {
        action: "edit-comment",
        entry,
        base: baseIn(ed.html, 'class="comment-edit"'),
        markdown: "Landed the start page; timed it three times.",
      });
      const afterEdit = await issueAt(b, saved.location ?? issue);
      expect(
        saved.status === 303 &&
          afterEdit.html.includes("timed it three times") &&
          afterEdit.html.includes("· edited"),
        `an edited comment reads its new text, marked edited: ${saved.status} ${saved.location}`,
      );
      const del = await issueAt(
        b,
        `${issue}?delete-comment=${encodeURIComponent(key)}`,
      );
      expect(
        del.html.includes("Delete this comment?") &&
          del.html.includes("Yes, delete the comment"),
        "Delete asks first",
      );
      const dv = await audit(`${issue}?delete-comment`, del.html);
      expect(dv.length === 0, dv.join("\n    "));
      const gone = await b.post(issue, {
        action: "delete-comment",
        entry,
        base: baseIn(del.html, "Delete this comment?"),
      });
      const afterDelete = await issueAt(b, gone.location ?? issue);
      expect(
        gone.status === 303 &&
          !afterDelete.html.includes("timed it three times") &&
          afterDelete.html.includes("Comment deleted."),
        `a deleted comment is gone: ${gone.status} ${gone.location}`,
      );
      const fromBoard = await issueAt(b, page);
      expect(
        fromBoard.html.includes(
          'href="/acceptance/brd/issues/launch/issues/tiles.md"',
        ),
        "a card on the board opens its issue page",
      );
      // On the board, a card names the goal it's part of under its title, and a goal says how
      // many of its children are done; a parent that isn't there reads as written, not found.
      const goalCard = fromBoard.html.slice(
        fromBoard.html.indexOf(">Ship the docs</a>"),
      );
      expect(
        /Part of Ship the docs<\/span>/.test(fromBoard.html) &&
          /1 of 2<span[^>]*> done/.test(
            goalCard.slice(0, goalCard.indexOf("</li>")),
          ) &&
          /Part of <code[^>]*>gone\.md<\/code> \(not found\)/.test(
            fromBoard.html,
          ),
        `cards name their parent and a goal its progress: ${/<span class="board-progress[\s\S]*?<\/span><\/span>/.exec(fromBoard.html)?.[0].replace(/<[^>]*>/g, "") ?? "no progress"}`,
      );
    },
  );

  await check(
    "a card whose file its project's branch and main both changed says so, linking main's version, and so does its issue page",
    async () => {
      const { url: durl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "dvg", writers: ["builder"], readers: [] } },
      );
      const dremote = durl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const dw = join(tmp, "dvg");
      await git(tmp, "init", "-q", "-b", "main", dw);
      for (const d of [".githost", "launch/issues"])
        mkdirSync(join(dw, d), { recursive: true });
      writeFileSync(
        join(dw, ".githost", "config"),
        "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
      );
      writeFileSync(join(dw, "STATUS.md"), "# Status\n\nOne launch.\n");
      writeFileSync(join(dw, "launch", "STATUS.md"), "# Launch\n\nSoon.\n");
      const issue = join(dw, "launch", "issues", "copy.md");
      writeFileSync(issue, "---\nstate: todo\n---\n# Write the copy\n");
      writeFileSync(
        join(dw, "launch", "issues", "nav.md"),
        "---\nstate: todo\n---\n# Fix the nav\n",
      );
      await git(dw, "add", ".");
      await git(dw, "commit", "-qm", "File two issues");
      await git(dw, "push", "-q", dremote, "main");
      // The project's branch and main each change copy.md after they part.
      await git(dw, "checkout", "-qb", "project/launch");
      writeFileSync(issue, "---\nstate: doing\n---\n# Write the copy\n");
      await git(dw, "commit", "-qam", "launch: copy under way");
      await git(dw, "push", "-q", dremote, "project/launch");
      await git(dw, "checkout", "-q", "main");
      writeFileSync(issue, "---\nstate: todo\n---\n# Write the copy, short\n");
      await git(dw, "commit", "-qam", "copy: keep it short");
      await git(dw, "push", "-q", dremote, "main");
      // The board reads the record pass that built both pushes: read the page until its card has
      // caught up (bounded), then hold it to what it should say.
      let page = await b.get("/acceptance/dvg/projects/launch");
      const card = (title: string) => {
        const at = page.html.indexOf(`>${title}</a>`);
        return at < 0
          ? ""
          : page.html.slice(at, page.html.indexOf("</li>", at));
      };
      for (
        let i = 0;
        i < 80 && !card("Write the copy").includes("Changed on main too");
        i++
      ) {
        await new Promise((ok) => setTimeout(ok, 250));
        page = await b.get("/acceptance/dvg/projects/launch");
      }
      expect(
        page.status === 200 &&
          /Changed on main too: <a[^>]*href="\/acceptance\/dvg\/blob\?ref=main&amp;path=launch%2Fissues%2Fcopy\.md"[^>]*>main’s version<\/a>/.test(
            card("Write the copy"),
          ) &&
          !card("Fix the nav").includes("Changed on main too"),
        `the diverged card says it and links main's version, the other doesn't: ${page.status} ${card(
          "Write the copy",
        )
          .replace(/<[^>]*>/g, " ")
          .replace(/\s+/g, " ")
          .slice(0, 300)}`,
      );
      const v = await audit("/acceptance/dvg/projects/launch", page.html);
      expect(v.length === 0, v.join("\n    "));
      // The issue page says it too, beside the file it's read from.
      const issuePage = await issueAt(
        b,
        "/acceptance/dvg/issues/launch/issues/copy.md",
      );
      expect(
        issuePage.status === 200 &&
          /Changed on (?:project\/launch and on )?main too: <a[^>]*href="\/acceptance\/dvg\/blob\?ref=main&amp;path=launch%2Fissues%2Fcopy\.md"[^>]*>main’s version<\/a>/.test(
            issuePage.html,
          ),
        `the issue page says both sides changed it: ${issuePage.status}`,
      );
      const iv = await audit(issuePage.at, issuePage.html);
      expect(iv.length === 0, iv.join("\n    "));
    },
  );

  await check(
    "Convert to issue: a writer's issue page offers it on each unticked checklist line, never in code; it makes the line a child issue and a link",
    async () => {
      const { url: curl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "cvt", writers: ["builder"], readers: [] } },
      );
      const cremote = curl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const cw = join(tmp, "cvt");
      await git(tmp, "init", "-q", "-b", "main", cw);
      for (const d of [".githost", "launch/issues"])
        mkdirSync(join(cw, d), { recursive: true });
      writeFileSync(
        join(cw, ".githost", "config"),
        "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
      );
      writeFileSync(join(cw, "STATUS.md"), "# Status\n\nOne launch.\n");
      writeFileSync(join(cw, "launch", "STATUS.md"), "# Launch\n\nSoon.\n");
      writeFileSync(
        join(cw, "launch", "issues", "epic.md"),
        "---\nstate: todo\n---\n# Get ready\n\n- [ ] Write the copy\n- [x] Pick a date\n\n```\n- [ ] not a line\n```\n\n- [ ] Book the room\n",
      );
      await git(cw, "add", ".");
      await git(cw, "commit", "-qm", "File the epic");
      await git(cw, "push", "-q", cremote, "main");
      for (let i = 0; i < 80; i++) {
        // The page converts against the record's tip (a mismatch is someone's change: 409), so
        // wait until the record has read the push.
        const s = await api<{
          pending: boolean;
          activity: { subject: string }[];
        }>("GET", "/api/repos/acceptance/cvt/record").catch(() => null);
        if (
          s !== null &&
          !s.pending &&
          s.activity.some((a) => a.subject === "File the epic")
        )
          break;
        await new Promise((ok) => setTimeout(ok, 250));
      }
      const page = "/acceptance/cvt/issues/launch/issues/epic.md";
      const r = await issueAt(b, page);
      const forms = [...r.html.matchAll(/name="item" value="([^"]*)"/g)].map(
        (m) => m[1],
      );
      expect(
        r.status === 200 &&
          forms.join("|") === "Write the copy|Book the room" &&
          (r.html.match(/>Convert to issue</g) ?? []).length === 2,
        `a writer gets Convert to issue on the two unticked lines, not the ticked one or the one in code: ${r.status} ${forms.join("|")}`,
      );
      const v = await audit(r.at, r.html);
      expect(v.length === 0, v.join("\n    "));
      const outsider = await issueAt(browser(), page);
      expect(
        !outsider.html.includes("Convert to issue"),
        "someone signed out gets no Convert to issue",
      );
      // As the form posts it: with the blob the page showed, which the page refuses to do without.
      const base =
        /<form[^>]*class="convert"[^>]*>[\s\S]*?name="base" value="([0-9a-f]+)"/.exec(
          r.html,
        )?.[1];
      expect(base !== undefined, "the form carries the blob the page showed");
      const made = await b.post(page, {
        action: "promote",
        item: "Write the copy",
        base,
      });
      const back = await issueAt(b, made.location ?? page);
      expect(
        made.status === 303 &&
          back.html.includes("Made an issue: Write the copy") &&
          /<a[^>]*href="[^"]*write-the-copy\.md"[^>]*>Write the copy<\/a>/.test(
            back.html,
          ) &&
          (back.html.match(/>Convert to issue</g) ?? []).length === 1,
        `the line is a link to its new issue, with a flash naming it: ${made.status} ${made.location}`,
      );
      const parent = await blobOf("cvt", "launch/issues/epic.md");
      expect(
        parent.content.includes("- [Write the copy](write-the-copy.md)\n"),
        `the parent's line is a plain link: ${JSON.stringify(parent.content)}`,
      );
    },
  );

  await check(
    "New issue in a program repository files an issue file as the writer, Done when set out, in the project chosen; a reader gets the form too",
    async () => {
      const { url: nurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "nif", writers: ["builder"], readers: ["critic"] } },
      );
      const nremote = nurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const nw = join(tmp, "nif");
      await git(tmp, "init", "-q", "-b", "main", nw);
      for (const d of [".githost", "launch/issues"])
        mkdirSync(join(nw, d), { recursive: true });
      writeFileSync(
        join(nw, ".githost", "config"),
        "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
      );
      writeFileSync(join(nw, "STATUS.md"), "# Status\n\nOne launch.\n");
      writeFileSync(join(nw, "launch", "STATUS.md"), "# Launch\n\nSoon.\n");
      writeFileSync(
        join(nw, "launch", "issues", "nav.md"),
        "---\nstate: todo\n---\n# Fix the nav\n",
      );
      await git(nw, "add", ".");
      await git(nw, "commit", "-qm", "Start");
      await git(nw, "push", "-q", nremote, "main");
      for (let i = 0; i < 80; i++) {
        const s = await api<{ pending: boolean; projects: unknown[] }>(
          "GET",
          "/api/repos/acceptance/nif/record",
        ).catch(() => null);
        if (s !== null && !s.pending && s.projects.length > 0) break;
        await new Promise((ok) => setTimeout(ok, 250));
      }
      const page = "/acceptance/nif/issues/new";
      const r = await b.get(`${page}?project=launch`);
      const form = r.html.slice(
        r.html.indexOf("<form"),
        r.html.indexOf("</select>"),
      );
      for (const [ok, what] of [
        [r.status === 200, `the page: ${r.status}`],
        [
          r.html.includes('action="/acceptance/nif/issues/new?kind=file"'),
          "the form files an issue file",
        ],
        [
          /<option value="launch"[^>]*selected[^>]*>launch<\/option>/.test(
            r.html,
          ),
          "the project the link named is chosen",
        ],
        [
          /<option value(="")?(\s[^>]*)?>nif, the root project<\/option>/.test(
            r.html,
          ),
          "the root project is a choice",
        ],
        [r.html.includes("## Done when"), "Done when is set out"],
        [r.html.includes("Saved as a commit by you."), "it says it's a commit"],
        [!r.html.includes('name="milestone"'), "no milestone"],
      ] as const)
        expect(
          ok,
          `New issue for an issue file: ${what}: ${form.replace(/\s+/g, " ").slice(0, 600)}`,
        );
      const v = await audit(page, r.html);
      expect(v.length === 0, v.join("\n    "));
      const reader = browser();
      await reader.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const asReader = await reader.get(page);
      expect(
        asReader.status === 200 &&
          asReader.html.includes('name="title"') &&
          !asReader.html.includes("kind=file"),
        `someone with a role who can't push gets the form any issue has: ${asReader.status}`,
      );
      const made = await b.post(`${page}?kind=file`, {
        title: "Write the launch copy",
        body: "The page's words.\n\n## Done when\n\n- read aloud once\n",
        project: "launch",
        assignee: AGENT_LOGIN("builder"),
        labels: "copy, launch",
      });
      const there = await issueAt(b, made.location ?? page);
      expect(
        made.status === 303 &&
          (made.location ?? "").startsWith(
            "/acceptance/nif/issues/launch/issues/write-the-launch-copy.md?",
          ) &&
          there.status === 200 &&
          there.html.includes("Opened “Write the launch copy”.") &&
          /<h1[^>]*>\s*Write the launch copy/.test(there.html),
        `it lands on the new issue's page with a flash: ${made.status} ${made.location}`,
      );
      const file = await blobOf(
        "nif",
        "launch/issues/write-the-launch-copy.md",
      );
      expect(
        /^---\n[\s\S]*state: todo[\s\S]*\n---\n# Write the launch copy\n/.test(
          file.content,
        ) &&
          /assignees: \[acceptance-agents\/builder\]/.test(file.content) &&
          /labels: \[copy, launch\]/.test(file.content) &&
          file.content.includes("## Done when\n\n- read aloud once"),
        `the file: the schema's first state, its assignees and labels, then its title and text: ${JSON.stringify(file.content)}`,
      );
      const untitled = await b.post(`${page}?kind=file`, { title: " " });
      expect(
        untitled.status === 200 &&
          untitled.html.includes("Give the issue a title."),
        `no title, nothing filed: ${untitled.status}`,
      );
    },
  );

  await check(
    "the Issues tab lists issue files and database issues together: their states, labels and assignees, each linked, both states counted, filters kept",
    async () => {
      const { url: iurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "isl", writers: ["builder"], readers: [] } },
      );
      const iremote = iurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const iw = join(tmp, "isl");
      await git(tmp, "init", "-q", "-b", "main", iw);
      for (const d of [
        ".githost",
        "projects/web/issues",
        "projects/api/issues",
      ])
        mkdirSync(join(iw, d), { recursive: true });
      // Like the program's repository: issue files under projects, no root folder of them.
      writeFileSync(
        join(iw, ".githost", "config"),
        "status: STATUS.md\nissues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [open, doing, done]\n",
      );
      for (const p of ["web", "api"])
        writeFileSync(join(iw, "projects", p, "STATUS.md"), `# ${p}\n`);
      writeFileSync(
        join(iw, "projects", "web", "issues", "tabs.md"),
        "---\nstate: doing\nassignees: [builder]\nlabels: [ui]\n---\n# Underline the current tab\n",
      );
      writeFileSync(
        join(iw, "projects", "api", "issues", "pages.md"),
        "---\nstate: open\n---\n# Page the list by cursor\n",
      );
      writeFileSync(
        join(iw, "projects", "api", "issues", "old.md"),
        "---\nstate: done\n---\n# Pick the routes\n",
      );
      await git(iw, "add", ".");
      await git(iw, "commit", "-qm", "File three issues");
      await git(iw, "push", "-q", iremote, "main");
      await api("POST", "/api/v3/repos/acceptance/isl/issues", {
        body: { title: "A database issue beside them" },
      });
      for (let i = 0; i < 80; i++) {
        const s = await api<{ pending: boolean; projects: unknown[] }>(
          "GET",
          "/api/repos/acceptance/isl/record",
        ).catch(() => null);
        if (s !== null && !s.pending && s.projects.length === 2) break;
        await new Promise((ok) => setTimeout(ok, 250));
      }
      const counted = (html: string, word: string, n: number) =>
        new RegExp(
          // The label may sit in its own span (ListState reserves its chosen weight with one).
          `${word}(?:</span>)?<span class="counter"><span class="sr-only">, </span>${n}</span>`,
        ).test(html);
      const page = "/acceptance/isl/issues";
      const r = await b.get(page);
      expect(r.status === 200, `the Issues tab: ${r.status}`);
      expect(
        r.html.includes("Underline the current tab") &&
          r.html.includes("Page the list by cursor") &&
          r.html.includes("A database issue beside them") &&
          !r.html.includes("Pick the routes") &&
          !r.html.includes("No open issues"),
        "open issue files under projects and the database issue, the closed file not",
      );
      expect(
        counted(r.html, "Open", 3) && counted(r.html, "Closed", 1),
        `both states counted: ${(r.html.match(/(Open|Closed)(?:<\/span>)?<span class="counter">.{0,60}/g) ?? []).join(" | ")}`,
      );
      // Each issue once, by the number it's reached by, a file's as a database issue's.
      expect(
        /href="\/acceptance\/isl\/issues\/\d+"[^>]*>Underline the current tab</.test(
          r.html,
        ) &&
          /href="\/acceptance\/isl\/issues\/\d+"[^>]*>A database issue beside them</.test(
            r.html,
          ) &&
          !r.html.includes("issues/projects/web/issues/tabs.md"),
        "an issue file links its numbered page, as a database issue does",
      );
      expect(
        /class="label issue-label"[^>]*>(<span[^>]*><\/span>)?ui</.test(
          r.html.replace(/\s+/g, " "),
        ) && r.html.includes("Assigned to builder"),
        "a file's labels and assignees show",
      );
      expect(
        /<span[^>]*>#\d+ · Doing\b/.test(r.html.replace(/\s+/g, " ")),
        `an open issue file says its board column after its number: ${/Underline the current tab[\s\S]{0,400}/.exec(r.html)?.[0] ?? "no row"}`,
      );
      const v = await audit(page, r.html);
      expect(v.length === 0, v.join("\n    "));
      const only = async (q: string, want: string[], not: string[]) => {
        const l = await b.get(`${page}?${q}`);
        expect(l.status === 200, `?${q}: ${l.status}`);
        for (const t of want) expect(l.html.includes(t), `?${q} lacks ${t}`);
        for (const t of not) expect(!l.html.includes(t), `?${q} has ${t}`);
      };
      await only(
        "label=ui",
        ["Underline the current tab"],
        ["Page the list by cursor", "A database issue beside them"],
      );
      // By login, as the Assignee menu links it (a bare name is taken as the repository owner's
      // agent, and builder is acceptance-agents', not acceptance's); the file names it bare.
      await only(
        "assignee=acceptance-agents/builder",
        ["Underline the current tab"],
        ["Page the list by cursor"],
      );
      await only(
        "assignee=none",
        ["Page the list by cursor", "A database issue beside them"],
        ["Underline the current tab"],
      );
      await only(
        "state=closed",
        ["Pick the routes"],
        ["Underline the current tab"],
      );
      await only("milestone=1", [], ["Underline the current tab"]);
    },
  );

  await check(
    "Watch: a toggle on a folder, file and project page whose glob comes from the page; Settings › Watching lists it with Unwatch",
    async () => {
      await brd();
      const folder = "/acceptance/brd/tree?path=launch";
      const pressed = (html: string) =>
        /aria-pressed="(true|false)"[^>]*title="(?:Hear when|Watching)/.exec(
          html,
        )?.[1] ?? "none";
      const before = await b.get(folder);
      expect(
        pressed(before.html) === "false",
        `the folder offers Watch: ${pressed(before.html)}`,
      );
      const on = await b.post("/acceptance/brd/watch", {
        glob: "launch/**",
        action: "watch",
        back: folder,
      });
      expect(
        on.status === 303 && on.location === folder,
        `watch: ${on.status} ${on.location}`,
      );
      const after = await b.get(folder);
      expect(
        pressed(after.html) === "true",
        `the folder says Watching: ${pressed(after.html)}`,
      );
      const file = await b.get("/acceptance/brd/blob?path=launch%2FSTATUS.md");
      expect(
        pressed(file.html) === "false",
        `a file in it is a watch of its own: ${pressed(file.html)}`,
      );
      const project = await b.get("/acceptance/brd/projects/launch/overview");
      expect(
        pressed(project.html) === "true",
        `the project page is the same watch (its folder; it has no branch of its own): ${pressed(project.html)}`,
      );
      const list = await b.get("/settings/watching");
      expect(
        list.status === 200 &&
          list.html.includes("launch/") &&
          list.html.includes("Unwatch"),
        `Settings › Watching lists it: ${list.status}`,
      );
      const v = await audit("/settings/watching", list.html);
      expect(v.length === 0, v.join("\n    "));
      const off = await b.post("/acceptance/brd/watch", {
        glob: "launch/**",
        action: "unwatch",
        back: folder,
      });
      expect(off.status === 303, `unwatch: ${off.status}`);
      const gone = await b.get(folder);
      expect(
        pressed(gone.html) === "false",
        `unwatched: ${pressed(gone.html)}`,
      );
      const away = await b.post("/acceptance/brd/watch", {
        glob: "launch/**",
        action: "watch",
        back: "https://elsewhere.example/",
      });
      expect(
        away.status === 303 && (away.location ?? "").startsWith("/"),
        `back never leaves the site: ${away.location}`,
      );
    },
  );

  await check(
    "Settings › Notifications: devices with a test push that arrives encrypted, quiet hours, mutes listed and lifted; axe-clean",
    async () => {
      const push = pushService.svc;
      const as = { auth: `Bearer ${ada.token}` };
      const info = await api<{ application_server_key: string }>(
        "GET",
        "/api/v3/user/push",
        as,
      );
      const sub = await push.subscribe(info.application_server_key);
      const dev = await api<{ id: string }>(
        "POST",
        "/api/v3/user/push/devices",
        {
          ...as,
          body: {
            subscription: sub,
            name: "Ada's iPhone",
            quiet_hours: {
              start: "22:00",
              end: "07:00",
              time_zone: "Europe/Berlin",
            },
          },
        },
      );
      await brd();
      await api("PUT", "/api/v3/repos/acceptance/brd/subscription", {
        ...as,
        body: { ignored: true },
      });
      // The worst case: a device being edited, and a mute to list.
      const page = await b.get(`/settings/notifications?edit=${dev.id}`);
      expect(
        page.status === 200 &&
          page.html.includes("iPhone</p>") &&
          page.html.includes("Quiet hours") &&
          page.html.includes("acceptance/brd") &&
          page.html.includes("Unmute"),
        `the page lists the device, its quiet hours and the mute: ${page.status}`,
      );
      const v = await audit("/settings/notifications", page.html);
      expect(v.length === 0, v.join("\n    "));
      const test = await b.post("/settings/notifications", {
        action: "test",
        id: dev.id,
        name: "Ada's iPhone",
      });
      expect(
        test.status === 303 && (test.location ?? "").includes("done="),
        `test: ${test.status} ${test.location}`,
      );
      const got = (await (
        await fetch(
          `${push.origin}/messages/${sub.endpoint.split("/").pop() ?? ""}`,
        )
      ).json()) as { topic: string; payload: { title: string; url: string } }[];
      expect(
        got.length === 1 &&
          got[0]?.payload.title === "Test notification" &&
          got[0].payload.url === "/settings/notifications",
        `the push service took one push, VAPID-signed and decryptable: ${JSON.stringify(got)} ${JSON.stringify(push.refusals)}`,
      );
      // The service worker's renewal keeps the device's name.
      const fresh = await push.subscribe(info.application_server_key);
      const renew = await fetch(`${BASE}/settings/notifications/renew`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: b.cookie },
        body: JSON.stringify({ old: sub.endpoint, subscription: fresh }),
      });
      budget.record("POST", "/settings/notifications/renew", renew);
      const after = await api<{ id: string; name: string }[]>(
        "GET",
        "/api/v3/user/push/devices",
        as,
      );
      expect(
        renew.status === 204 &&
          after.length === 1 &&
          after[0]?.name === "Ada's iPhone",
        `renew: ${renew.status} ${JSON.stringify(after)}`,
      );
      const un = await b.post("/settings/notifications", {
        action: "unmute",
        kind: "repo",
        target: "acceptance/brd",
        name: "acceptance/brd",
      });
      expect(un.status === 303, `unmute: ${un.status}`);
      const rm = await b.post("/settings/notifications", {
        action: "remove",
        // Renewed, it has a new id: the one the page now shows.
        id: after[0].id,
        name: "Ada's iPhone",
      });
      expect(
        rm.status === 303 &&
          (await api<unknown[]>("GET", "/api/v3/user/push/devices", as))
            .length === 0,
        `remove: ${rm.status}`,
      );
    },
  );

  await check(
    "the Files tab highlights code: diff lines, an outdated thread's hunk and a suggestion's removed line carry syntax classes, as text",
    async () => {
      const { url: hurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "hl", writers: ["builder"], readers: [] } },
      );
      const H = "/api/v3/repos/acceptance/hl";
      const auth = `Bearer ${builder.token}`;
      const hremote = hurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const hw = join(tmp, "hl");
      await git(tmp, "init", "-q", "-b", "main", hw);
      writeFileSync(join(hw, "README.md"), "# hl\n");
      await git(hw, "add", ".");
      await git(hw, "commit", "-qm", "Initial commit");
      await git(hw, "push", "-q", hremote, "main");
      await git(hw, "checkout", "-q", "-b", "code");
      writeFileSync(join(hw, "x.ts"), "const a = 1;\n// <b>not markup</b>\n");
      await git(hw, "add", ".");
      await git(hw, "commit", "-qm", "Add x.ts");
      await git(hw, "push", "-q", hremote, "code");
      const pr = await api<Pull>("POST", `${H}/pulls`, {
        auth,
        body: { title: "Add x.ts", head: "code", base: "main" },
      });
      // A thread on line 2 at the first head, then a new head: the thread is outdated, shown with its hunk.
      await api("POST", `${H}/pulls/${pr.number}/comments`, {
        auth,
        body: {
          commit_id: pr.head.sha,
          path: "x.ts",
          line: 2,
          side: "RIGHT",
          body: "Is this comment needed?",
        },
      });
      writeFileSync(join(hw, "x.ts"), "const a = 2;\n// <b>not markup</b>\n");
      await git(hw, "commit", "-qam", "a is 2");
      await git(hw, "push", "-q", hremote, "code");
      const head = (
        await until(
          () => api<Pull>("GET", `${H}/pulls/${pr.number}`),
          (p) => p.head.sha !== pr.head.sha,
          "new head",
        )
      ).head.sha;
      // A suggestion on line 1 at the new head: its removed line is the file's line 1.
      await api("POST", `${H}/pulls/${pr.number}/comments`, {
        auth,
        body: {
          commit_id: head,
          path: "x.ts",
          line: 1,
          side: "RIGHT",
          body: "```suggestion\nconst a = 3;\n```",
        },
      });
      const path = `/acceptance/hl/pull/${pr.number}/files`;
      const r = await b.get(path);
      expect(r.status === 200, `got ${r.status}`);
      const syntax = /<span class="t-[a-z]+"[^>]*>/;
      // The diff table (after any outdated threads, which come first): its lines up to the first thread row.
      const [before = "", after = ""] = r.html.split(
        "Changes to x.ts</caption>",
      );
      const [lines = ""] = after.split('class="note"');
      expect(
        /^<table class="code hl[ "]/.test(
          before.slice(before.lastIndexOf("<table")),
        ) && syntax.test(lines),
        "the diff's lines carry no syntax classes",
      );
      const hunk =
        r.html.split('class="thread-hunk"')[1]?.split("</table>")[0] ?? "";
      expect(
        syntax.test(hunk),
        "the outdated thread's hunk carries no syntax classes",
      );
      const sugg =
        r.html.split('class="suggestion"')[1]?.split("</figure>")[0] ?? "";
      const [removed = ""] = sugg.split('class="add"');
      expect(
        syntax.test(removed),
        "the suggestion's removed line carries no syntax classes",
      );
      expect(
        r.html.includes("&lt;b&gt;not markup&lt;/b&gt;") &&
          !r.html.includes("<b>not markup</b>"),
        "code shown as HTML, not text",
      );
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "a reader sees issues without triage or close controls, and is told why",
    async () => {
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const r = await c.get(`/acceptance/atlas/issues/${issueN}`);
      expect(r.status === 200, `status ${r.status}`);
      expect(
        !r.html.includes('value="labels"') && !r.html.includes('value="close"'),
        "triage or close offered to a reader",
      );
      expect(
        r.html.includes("Only people with triage access can set labels") &&
          r.html.includes(
            "Only the author and people with triage access can close",
          ),
        "no reason shown",
      );
      const p = await c.post(`/acceptance/atlas/issues/${issueN}`, {
        action: "comment",
        body: "Seen it too.",
      });
      expect(said(p, "done") !== "", `reader comment: ${p.location}`);
    },
  );

  await check(
    "revoke, then rotate, an agent's token from its page, behind a confirmation",
    async () => {
      // An agent of ada's own (her agents' pages are hers to manage), reading atlas.
      const keys = await principal(adaClaimed.session, {
        kind: "agent",
        name: "ada-keys",
        ownerToken: ada.token,
      });
      await grant("atlas", keys, "pull", ada);
      const at = `/agents/${keys.name}`;
      const lsRemote = (token: string) =>
        sh(
          "git",
          [
            "ls-remote",
            url.replace("://", `://ada-keys:${encodeURIComponent(token)}@`),
          ],
          tmp,
        );
      expect(
        (await lsRemote(keys.token)).code === 0,
        "ada-keys can't read before revocation",
      );
      const confirm = await b.get(`${at}?confirm=revoke`);
      expect(
        confirm.html.includes("Revoke ada-keys</"),
        "no confirmation step",
      );
      const v = await audit(`${at}?confirm=revoke`, confirm.html);
      expect(v.length === 0, v.join("\n    "));
      const r = await b.post(at, { action: "revoke" });
      expect(
        said(r, "done").includes("revoked"),
        `revoke failed: ${r.location}`,
      );
      expect(
        (await lsRemote(keys.token)).code !== 0,
        "revoked token still works for git",
      );
      // A revoked agent isn't at work, so the Agents page leaves it out once its home has heard (until
      // then, it's marked); its own page says so at once.
      const list = await b.get("/agents");
      expect(
        !list.html.includes("ada-keys") ||
          /ada-keys[\s\S]{0,400}>Revoked</.test(list.html),
        "a revoked agent is listed as at work",
      );
      const own = await b.get(at);
      expect(
        own.html.includes(">Revoked<"),
        "its page doesn't say it's revoked",
      );
      const res = await fetch(BASE + "/settings/agents", {
        method: "POST",
        body: new URLSearchParams({ action: "restore", login: keys.name }),
        headers: {
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
          cookie: b.cookie,
        },
      });
      const fresh = shownToken(await res.text());
      expect(
        res.status === 200 && fresh !== undefined,
        `no new token shown (${res.status})`,
      );
      expect(
        (await lsRemote(fresh)).code === 0,
        "rotated token doesn't work for git",
      );
    },
  );

  /**
   * GET an issue's page as `client`: an issue file with a number lives at /issues/N, and its file
   * address answers 301 there (one issue page for both kinds), so a file's address is followed once.
   */
  async function issueAt(
    client: { get(path: string): Promise<Page> },
    path: string,
  ): Promise<Page & { at: string }> {
    const r = await client.get(path);
    if (r.status !== 301 || r.location === null) return { ...r, at: path };
    const next = new URL(r.location, BASE);
    const at = next.pathname + next.search;
    return { ...(await client.get(at)), at };
  }

  /** GET as `client`, following up to 3 redirects; the final status and the chain. */
  async function resolve(
    client: { get(path: string): Promise<Page> },
    path: string,
  ) {
    const chain = [path];
    let r = await client.get(path);
    for (
      let i = 0;
      i < 3 && r.status >= 300 && r.status < 400 && r.location !== null;
      i++
    ) {
      const next = new URL(r.location, BASE);
      chain.push(next.pathname + next.search);
      r = await client.get(next.pathname + next.search);
    }
    return { status: r.status, chain };
  }

  await check(
    "URLs: /r/<name>/… redirects to /acceptance/<name>/… keeping path and query",
    async () => {
      const moved: [from: string, to: string][] = [
        ["/r/atlas", "/acceptance/atlas"],
        ["/r/atlas/pulls?state=closed", "/acceptance/atlas/pulls?state=closed"],
        [
          "/r/atlas/blame?ref=main&path=README.md",
          "/acceptance/atlas/blame?ref=main&path=README.md",
        ],
        ["/r/atlas/compare", "/acceptance/atlas/compare"],
      ];
      for (const [from, to] of moved) {
        const r = await b.get(from);
        expect(
          r.status === 301 && r.location === to,
          `${from}: ${r.status} ${r.location}`,
        );
      }
    },
  );

  await check(
    "URLs: every html_url the API gives (repo, pull, issue, commit, run, job, workflow) opens a page",
    async () => {
      await seedCi();
      const v3 = "/api/v3/repos/acceptance/atlas";
      const issue = await api<HtmlUrl>("POST", `${v3}/issues`, {
        body: { title: "html_url check" },
      });
      const runs = await api<{
        workflow_runs: { id: number; html_url: string }[];
      }>("GET", `${v3}/actions/runs`);
      let run!: { id: number; html_url: string };
      let jobs!: { jobs: HtmlUrl[] };
      for (run of runs.workflow_runs) {
        jobs = await api<{ jobs: HtmlUrl[] }>(
          "GET",
          `${v3}/actions/runs/${run.id}/jobs`,
        );
        if (jobs.jobs.length > 0) break;
      }
      const workflows = await api<{ workflows: HtmlUrl[] }>(
        "GET",
        `${v3}/actions/workflows`,
      );
      const commits = await api<HtmlUrl[]>(
        "GET",
        `${v3}/pulls/${r1.number}/commits`,
      );
      const urls = {
        repo: (await api<HtmlUrl>("GET", v3)).html_url,
        pull: (await api<HtmlUrl>("GET", `${v3}/pulls/${r1.number}`)).html_url,
        issue: issue.html_url,
        commit: commits[0]?.html_url,
        run: run.html_url,
        job: jobs.jobs[0]?.html_url,
        workflow: workflows.workflows[0]?.html_url,
        // A notification thread's repository (the same repositoryObject webhook payloads carry).
        notification: await (async () => {
          await api("POST", `${v3}/issues`, {
            auth: `Bearer ${builder.token}`,
            body: {
              title: "html_url for ada",
              body: "@ada see the repository link",
            },
          });
          const ts = await until(
            () =>
              api<{ subject: { title: string }; repository: HtmlUrl }[]>(
                "GET",
                "/api/v3/notifications?all=true",
                { auth: `Bearer ${ada.token}` },
              ),
            (l) => l.some((t) => t.subject.title === "html_url for ada"),
            "ada's thread",
          );
          return ts.find((t) => t.subject.title === "html_url for ada")!
            .repository.html_url;
        })(),
      };
      for (const [what, u] of Object.entries(urls)) {
        expect(typeof u === "string", `${what}: no html_url`);
        const path = new URL(u).pathname + new URL(u).search;
        const r = await resolve(b, path);
        expect(
          r.status === 200,
          `${what} ${u}: ${r.status} via ${r.chain.join(" → ")}`,
        );
      }
    },
  );

  await check(
    "Danger zone: an admin archives a repository (read-only, said on its pages) and unarchives it",
    async () => {
      await api("POST", "/api/v3/user/repos", {
        body: { name: "shelf", private: true, auto_init: true },
      });
      const here = "/ada/shelf/settings";
      const ask = await b.get(`${here}?confirm=archive`);
      expect(
        ask.status === 200 && ask.html.includes("Archive ada/shelf?"),
        `${here}?confirm=archive: ${ask.status}, no archive confirmation`,
      );
      const v = await audit(`${here}?confirm=archive`, ask.html);
      expect(v.length === 0, v.join("\n    "));
      const done = await b.post(here, { action: "archive" });
      expect(
        said(done, "done").startsWith("ada/shelf is archived."),
        `archive reads "${said(done, "done")}"`,
      );
      const repo = await api<{ archived: boolean }>(
        "GET",
        "/api/v3/repos/ada/shelf",
      );
      expect(repo.archived, "not archived over the API");
      const page = await b.get("/ada/shelf");
      expect(
        page.html.includes(
          "This repository has been archived by the owner. It is now read-only.",
        ) &&
          page.html.includes("Private archive") &&
          !page.html.includes("Add file"),
        "the archived repository's page doesn't say so, or offers a write",
      );
      const issues = await b.get("/ada/shelf/issues");
      expect(
        issues.html.includes("It is now read-only.") &&
          !issues.html.includes("/ada/shelf/issues/new"),
        "its issues page offers New issue",
      );
      const back = await b.post(here, { action: "unarchive" });
      expect(
        said(back, "done").startsWith("ada/shelf is unarchived."),
        `unarchive reads "${said(back, "done")}"`,
      );
      expect(
        !(await b.get("/ada/shelf")).html.includes("It is now read-only."),
        "still says archived",
      );
    },
  );

  await check(
    "Branches: a writer makes one from the branch picker and deletes it; one with an open pull request asks first; axe-clean",
    async () => {
      const R = "/api/v3/repos/ada/boughs";
      await api("POST", "/api/v3/user/repos", {
        body: { name: "boughs", private: false, auto_init: true },
      });
      const here = "/ada/boughs/branches";
      const files = await b.get("/ada/boughs/tree");
      const link = /<a href="([^"]*)" class="bpick-create/.exec(
        files.html,
      )?.[1];
      const form = must(link, "the picker's New branch").replaceAll(
        "&amp;",
        "&",
      );
      const asked = await b.get(form);
      expect(
        asked.status === 200 && asked.html.includes("Create a branch"),
        `${form}: ${asked.status}`,
      );
      let v = await audit(form, asked.html);
      expect(v.length === 0, v.join("\n    "));
      const make = (name: string, next = "") =>
        b.post(here, { action: "create", name, from: "main", next });
      let r = await make("limb/one", "files");
      expect(
        r.status === 303 && r.location?.includes("limb%2Fone") === true,
        `create: ${r.status} ${r.location}`,
      );
      expect((await b.get(r.location)).status === 200, "its files");
      // Refused, with what was typed still there.
      for (const [name, why] of [
        ["limb/one", "already exists"],
        ["two words", "be a branch name"],
      ] as const) {
        r = await make(name);
        expect(
          r.status === 200 &&
            r.html.includes(why) &&
            r.html.includes(`value="${name}"`),
          `${name}: ${r.status} ${r.location}`,
        );
      }
      v = await audit(here, r.html);
      expect(v.length === 0, v.join("\n    "));

      // One with an open pull request asks first, and the pull request outlives it.
      await api("PUT", `${R}/contents/LIMB.md`, {
        body: {
          message: "Add a limb",
          content: Buffer.from("limb\n").toString("base64"),
          branch: "limb/one",
        },
      });
      const pull = await api<Pull>("POST", `${R}/pulls`, {
        body: { title: "Grow a limb", head: "limb/one", base: "main" },
      });
      const list = await b.get(here);
      expect(
        list.html.includes("confirm=delete&amp;branch=limb%2Fone"),
        "Delete doesn't ask first with a pull request open",
      );
      const confirm = `${here}?confirm=delete&branch=limb%2Fone`;
      const ask = await b.get(confirm);
      expect(
        ask.html.includes("Delete limb/one?") &&
          ask.html.includes("Grow a limb"),
        "the question doesn't name the pull request",
      );
      v = await audit(confirm, ask.html);
      expect(v.length === 0, v.join("\n    "));
      r = await b.post(here, { action: "delete", branch: "limb/one" });
      expect(
        said(r, "done").startsWith("Deleted branch limb/one."),
        `delete: ${r.status} ${r.location}`,
      );
      const after = await b.get(r.location!);
      expect(
        after.html.includes("Restore limb/one"),
        "the deleted branch isn't offered back",
      );
      const still = await api<{ state: string }>(
        "GET",
        `${R}/pulls/${pull.number}`,
      );
      expect(still.state === "open", `its pull request is ${still.state}`);
      // Never the default branch, whatever is posted.
      r = await b.post(here, { action: "delete", branch: "main" });
      expect(
        r.status === 200 && r.html.includes("Not deleted."),
        `delete main: ${r.status} ${r.location}`,
      );
      // A reader is offered neither.
      const out = browser();
      const seen = await out.get(here);
      expect(
        seen.status === 200 &&
          !seen.html.includes("New branch") &&
          !seen.html.includes('value="delete"'),
        `a reader is offered a write (${seen.status})`,
      );
      const theirs = await out.get("/ada/boughs/tree");
      expect(
        theirs.html.includes("data-bpick") &&
          !theirs.html.includes('class="bpick-create'),
        "a reader's picker is missing, or offers New branch",
      );
    },
  );

  await check(
    "Danger zone: an admin deletes a scratch repository by typing its name; a wrong name deletes nothing",
    async () => {
      await api("POST", "/api/v3/user/repos", {
        body: { name: "scratch", private: true },
      });
      const here = "/ada/scratch/settings";
      const g = await b.get(here);
      expect(
        g.status === 200 && g.html.includes("?confirm=delete"),
        `${here}: ${g.status}, no delete offered`,
      );
      const c = await b.get(`${here}?confirm=delete`);
      expect(
        c.html.includes('name="verify"') && c.html.includes("ada/scratch"),
        "no typed confirmation",
      );
      const v = await audit(`${here}?confirm=delete`, c.html);
      expect(v.length === 0, v.join("\n    "));
      const wrong = await b.post(here, { action: "delete", verify: "scratch" });
      expect(
        wrong.status === 303 &&
          wrong.location!.includes("confirm=delete") &&
          wrong.location!.includes("failed="),
        `wrong name: ${wrong.status} ${wrong.location}`,
      );
      expect(
        (await api<{ full_name: string }>("GET", "/api/v3/repos/ada/scratch"))
          .full_name === "ada/scratch",
        "deleted on a wrong name",
      );
      const done = await b.post(here, {
        action: "delete",
        verify: "ada/scratch",
      });
      expect(
        done.status === 303 && done.location!.startsWith("/repos?done="),
        `delete: ${done.status} ${done.location}`,
      );
      const gone = await fetch(`${BASE}/api/repos/ada%2Fscratch`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(gone.status === 404, `still there: ${gone.status}`);
      expect(
        (await b.get("/ada/scratch")).status === 404,
        "its page still opens",
      );
    },
  );

  // Sign-in settings (tests/signin covers the flows): the pages at their worst case (an admin, a
  // full-ish invite list), axe-clean, within their subrequest ceilings.
  await check(
    "settings: sign-in methods and the instance's sign-in settings, axe-clean",
    async () => {
      for (let i = 0; i < 30; i++)
        await api("POST", "/api/admin/signin/invites", {
          body: { email: `person${i}@example.com` },
        });
      for (const path of [
        "/settings/sign-in",
        "/settings/instance/sign-in",
        "/settings/instance/organizations",
      ]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: ${r.status}`);
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      const saved = await b.post("/settings/instance/sign-in", {
        action: "policy",
        join: "domains",
        domains: "example.com",
        verifiedEmail_was: "off",
      });
      expect(
        saved.status === 303 && saved.location!.includes("done="),
        `policy: ${saved.status} ${saved.location}`,
      );
      // A session opened with a token makes no link; one ada signed in to does.
      const ask = { action: "link", login: "ada", hours: "1" };
      const t = browser();
      await t.post("/signin", { name: "ada", token: adaClaimed.token });
      const byToken = await t.post("/settings/instance/sign-in", ask);
      expect(
        byToken.status === 303 && byToken.location!.includes("failed="),
        `a sign-in link in a token's session: ${byToken.status} ${byToken.location ?? ""}`,
      );
      const link = await browser(adaClaimed.session).post(
        "/settings/instance/sign-in",
        ask,
      );
      expect(
        link.status === 200 && /\/signin\/link\?code=/.test(link.html),
        `a sign-in link: ${link.status} ${link.location ?? ""}`,
      );
      const lv = await audit("/settings/instance/sign-in", link.html);
      expect(lv.length === 0, lv.join("\n    "));
      const unlink = await b.post("/settings/instance/sign-in", {
        action: "unlink",
        login: "ada",
      });
      expect(
        (unlink.location ?? "").includes("done="),
        `revoking it: ${unlink.status} ${unlink.location ?? ""}`,
      );
      const policy = await api<{ join: string; verifiedEmail: boolean }>(
        "GET",
        "/api/admin/signin",
      );
      expect(policy.join === "domains", "policy not saved");
      await api("PUT", "/api/admin/signin", {
        body: {
          join: "invite",
          domains: [],
          verifiedEmail: policy.verifiedEmail,
        },
      });
      // The signed-out steps of a provider sign-in, as a stranger sees them (no providers here, so
      // the claim page offers none; its worst case is the same calls).
      // Choosing a username needs a provider's answer waiting: the page reads only that its cookie is there.
      const anon = browser("", "githost_join=waiting");
      for (const [path, status] of [
        ["/join/claim", 200],
        ["/join/link?for=ada", 200],
        ["/join/refused?reason=domain&provider=github&as=a%40b.example", 403],
      ] as [string, number][]) {
        const r = await anon.get(path);
        expect(
          r.status === status || (path === "/join/claim" && r.status === 410),
          `${path}: ${r.status}`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
    },
  );

  // The owner's connector pages (tests/api/oauth.ts drives the whole flow, a real app's request
  // included): here, each page as it stands without one, audited like the rest.
  await check(
    "connections: Settings → Connections lists none and is axe-clean; a consent page without a request says so",
    async () => {
      const list = await b.get("/settings/connections");
      expect(list.status === 200, `/settings/connections: ${list.status}`);
      expect(
        list.html.includes(">Connections<"),
        "/settings/connections: no Connections entry in the settings nav",
      );
      const v = await audit("/settings/connections", list.html);
      expect(v.length === 0, `/settings/connections: ${v.join("\n    ")}`);
      const none = await b.get("/connect");
      expect(
        none.status === 400 && none.html.includes("No connection request"),
        `/connect without a request: ${none.status}`,
      );
      const forged = await b.get("/connect?req=forged");
      expect(
        forged.status >= 400 && forged.status < 500,
        `/connect with a forged request: ${forged.status}`,
      );
      const w = await audit("/connect?req=forged", forged.html);
      expect(w.length === 0, `/connect: ${w.join("\n    ")}`);
    },
  );

  // gh's device flow (apps/auth's /login/device/code; tests/gh-device drives gh itself): the page a
  // person approves on, each way it answers, audited, and at its worst case for the subrequest audit:
  // an approve refused for a repository the viewer can't read, which reads it and shows the request again.
  await check(
    "login/device: a code shows who asks; a wrong code is said so; a refused approve shows the request again; axe-clean",
    async () => {
      const empty = await b.get("/login/device");
      expect(empty.status === 200, `/login/device: ${empty.status}`);
      const v = await audit("/login/device", empty.html);
      expect(v.length === 0, `/login/device: ${v.join("\n    ")}`);
      const wrong = await b.post("/login/device", {
        action: "look",
        code: "BCDF-GHJK",
      });
      expect(
        wrong.status === 404 && wrong.html.includes("No such code"),
        `/login/device, a wrong code: ${wrong.status}`,
      );
      const made = await fetch(BASE + "/login/device/code", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({ client_id: "web-suite", scope: "repo" }),
      });
      const grant: unknown = await made.json();
      const code =
        typeof grant === "object" &&
        grant !== null &&
        "user_code" in grant &&
        typeof grant.user_code === "string"
          ? grant.user_code
          : "";
      expect(code !== "", `/login/device/code: ${made.status}`);
      const look = await b.post("/login/device", { action: "look", code });
      expect(
        look.status === 200 && look.html.includes("web-suite"),
        `/login/device, a code: ${look.status}`,
      );
      const w = await audit("/login/device", look.html);
      expect(w.length === 0, `/login/device with a code: ${w.join("\n    ")}`);
      const refused = await b.post("/login/device", {
        action: "approve",
        code,
        repositories: "selected",
        repos: "nobody/nothing",
      });
      expect(
        refused.html.includes("nobody/nothing") &&
          refused.html.includes("web-suite"),
        `/login/device, an approve for a repository not read: ${refused.status}`,
      );
      await b.post("/login/device", { action: "deny", code });
    },
  );

  await check(
    "settings: create a token, see it once, use it, revoke it; profile and tokens axe-clean",
    async () => {
      for (const path of [
        "/settings/profile",
        "/settings/tokens",
        "/settings/tokens?new=1",
        "/settings/tokens/ending",
      ]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: ${r.status}`);
        const nav =
          r.html.split('aria-label="Your settings"')[1]?.split("</nav>")[0] ??
          "";
        expect(
          nav.includes(">Profile<") && nav.includes(">Tokens<"),
          `${path}: settings nav lacks Profile or Tokens`,
        );
        // Plans are off here (no PLANS): no Billing entry, and its page is a 404.
        expect(
          !nav.includes(">Billing<"),
          `${path}: a Billing entry without plans configured`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      expect(
        (await b.get("/settings")).location === "/settings/profile",
        "/settings doesn't go to Profile",
      );
      expect(
        (await b.get("/settings/billing")).status === 404,
        "/settings/billing exists without plans configured",
      );
      const wasPlan = await b.get("/settings/plan?x=1");
      expect(
        wasPlan.status === 301 && wasPlan.location === "/settings/billing?x=1",
        `/settings/plan, where Billing was: ${wasPlan.status} ${wasPlan.location}`,
      );
      const asked = {
        action: "create",
        name: "e2e-reader",
        expires: "30",
        repositories: "selected",
        repos: "acceptance/atlas",
        "perm-contents": "read",
        "perm-metadata": "read",
      };
      // A session a token opened makes no other token; ada signed in through the provider does.
      const t = browser();
      await t.post("/signin", { name: "ada", token: adaClaimed.token });
      const byToken = await t.post("/settings/tokens", asked);
      expect(
        !/id="new-token"/.test(byToken.html),
        "a session a token opened made a token",
      );
      const made = await browser(adaClaimed.session).post(
        "/settings/tokens",
        asked,
      );
      expect(
        made.status === 200,
        `create: ${made.status} ${made.location ?? ""}`,
      );
      const secret =
        /id="new-token"[^>]*value="([^"]+)"|value="([^"]+)"[^>]*id="new-token"/.exec(
          made.html,
        );
      const tok = secret?.[1] ?? secret?.[2];
      expect(tok?.startsWith("ghp_") === true, "the new token isn't shown");
      const as = (path: string) =>
        fetch(`${BASE}${path}`, {
          headers: { authorization: `Bearer ${tok}` },
        });
      expect(
        (await as("/api/v3/repos/acceptance/atlas")).status === 200,
        "the token can't read atlas",
      );
      const list = await b.get("/settings/tokens");
      expect(
        list.html.includes("e2e-reader") && !list.html.includes(tok),
        "the token isn't listed, or its secret is shown again",
      );
      const id = /confirm=revoke&amp;id=([^"&]+)/.exec(
        list.html.split("e2e-reader")[1] ?? "",
      )?.[1];
      expect(id !== undefined, "no Revoke for the token");
      const c = await b.get(`/settings/tokens?confirm=revoke&id=${id}`);
      expect(c.html.includes("Yes, revoke it"), "no confirmation");
      const gone = await b.post("/settings/tokens", { action: "revoke", id });
      expect(
        gone.status === 303 && gone.location!.includes("done="),
        `revoke: ${gone.status} ${gone.location}`,
      );
      expect(
        (await as("/api/v3/repos/acceptance/atlas")).status === 401,
        "the revoked token still works",
      );
      expect(
        />Revoked</.test((await b.get("/settings/tokens")).html),
        "not shown as revoked",
      );
    },
  );

  await check(
    "a full-access token: made on the Tokens page from a session signed in through the provider, shown once, makes an org's agent where a fine-grained one gets 403; no token makes another; another site's form is refused",
    async () => {
      const me = browser(adaClaimed.session);
      const page = "/settings/tokens";
      const shown = (html: string): string =>
        /id="new-token"[^>]*value="([^"]+)"/.exec(html)?.[1] ?? "";
      const as = (token: string, path: string, body?: unknown) =>
        fetch(BASE + path, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      const org = await as(adaClaimed.token, "/api/orgs", {
        login: "e2e-full",
        // An administrator's organization has the owners it names.
        owners: ["ada"],
      });
      expect(org.status === 201, `the org: ${org.status}`);
      const made = await me.post(page, {
        action: "create",
        access: "full",
        name: "e2e-full",
        expires: "7",
      });
      const full = shown(made.html);
      expect(
        made.status === 200 && full.startsWith("ghp_"),
        `no full-access token: ${made.status}`,
      );
      const narrow = shown(
        (
          await me.post(page, {
            action: "create",
            access: "fine-grained",
            name: "e2e-narrow",
            expires: "7",
            repositories: "all",
            "perm-contents": "write",
            "perm-administration": "write",
            "perm-metadata": "read",
          })
        ).html,
      );
      expect(narrow.startsWith("ghp_"), "no fine-grained token");
      const agents = "/api/v3/orgs/e2e-full/agents";
      const refused = await as(narrow, agents, { name: "narrow-made" });
      expect(refused.status === 403, `fine-grained: ${refused.status}`);
      const agent = await as(full, agents, { name: "full-made" });
      expect(
        agent.status === 201,
        `full access: ${agent.status} ${await agent.text()}`,
      );
      // No token makes another: not at the API, nor on the page in a session it signed in to.
      const mint = "/api/v3/admin/users/ada/authorizations";
      for (const [what, token] of [
        ["full", full],
        ["fine-grained", narrow],
      ] as const) {
        const r = await as(token, mint, { note: "another" });
        expect(r.status === 403, `a ${what} token made another: ${r.status}`);
      }
      const byToken = browser();
      await byToken.post("/signin", { name: "ada", token: full });
      expect(byToken.cookie !== "", "the token didn't sign in");
      const again = await byToken.post(page, {
        action: "create",
        access: "full",
        name: "e2e-again",
        expires: "7",
      });
      expect(
        shown(again.html) === "" &&
          again.html.includes("You signed in with a token"),
        "a session a token opened made a full-access token, or doesn't say why not",
      );
      const crossed = await fetch(BASE + page, {
        method: "POST",
        headers: {
          cookie: me.cookie,
          origin: "https://elsewhere.example",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          action: "create",
          access: "full",
          name: "e2e-crossed",
          expires: "7",
        }),
        redirect: "manual",
      });
      expect(crossed.status === 403, `another site's form: ${crossed.status}`);
      const list = (await me.get(page)).html;
      expect(
        /e2e-full<\/span> <span[^>]*>Full access</.test(list) &&
          !/e2e-narrow<\/span> <span[^>]*>Full access</.test(list) &&
          !list.includes("e2e-crossed") &&
          !list.includes("e2e-again") &&
          !list.includes(full),
        "the list doesn't tell them apart, or shows what it shouldn't",
      );
      const v = await audit(
        `${page}?new=1`,
        (await me.get(`${page}?new=1`)).html,
      );
      expect(v.length === 0, v.join("\n    "));
      const id = /confirm=revoke&amp;id=([^"&]+)/.exec(
        list.split("e2e-full<")[1] ?? "",
      )?.[1];
      expect(id !== undefined, "no Revoke for the full-access token");
      await me.post(page, { action: "revoke", id });
      expect(
        (await as(full, "/api/v3/user")).status === 401,
        "the revoked full-access token still works",
      );
    },
  );

  await check(
    "agents: write: a fine-grained token from a signed-in session makes an org's agent inside itself, gives it a role, sets its grant, replaces its token and revokes it; nothing wider, no person, no restore; revoking the token leaves its agent working and listed",
    async () => {
      const as = async (
        token: string,
        method: string,
        path: string,
        body?: unknown,
      ): Promise<{ status: number; body: Record<string, unknown> }> => {
        const r = await fetch(BASE + path, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await r.text();
        const json: unknown =
          text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : {};
        return { status: r.status, body: { ...(Object(json) as object) } };
      };
      const is = (
        what: string,
        got: { status: number; body: unknown },
        status: number,
      ): void =>
        expect(
          got.status === status,
          `${what}: ${got.status}, not ${status}: ${JSON.stringify(got.body)}`,
        );
      const org = "e2e-enroll";
      const { token: full, session } = adaClaimed;
      is(
        "the org",
        await as(full, "POST", "/api/orgs", { login: org, owners: ["ada"] }),
        201,
      );
      for (const name of ["plans", "other"])
        is(
          name,
          await as(full, "POST", `/api/v3/orgs/${org}/repos`, {
            name,
            private: true,
          }),
          201,
        );
      is(
        "a person",
        await as(full, "POST", "/api/v3/admin/users", { login: "e2e-person" }),
        201,
      );
      const limits = {
        permissions: {
          contents: "write",
          issues: "write",
          pull_requests: "write",
          metadata: "read",
          checks: "read",
          actions: "read",
        },
        repositories: [`${org}/plans`],
      };
      const asked = {
        name: "enroll",
        ...limits,
        organization: { login: org, permissions: { agents: "write" } },
        expires_at: null,
      };
      const tokens = "/api/v3/user/tokens";
      is("made by a token", await as(full, "POST", tokens, asked), 403);
      const made = await as(session, "POST", tokens, asked);
      is("made signed in", made, 201);
      const enroll = String(made.body["token"]);
      expect(made.body["expires_at"] === null, "it ends");

      const agents = `/api/v3/orgs/${org}/agents`;
      is("no grant", await as(enroll, "POST", agents, { name: "worker" }), 422);
      is(
        "a wider grant",
        await as(enroll, "POST", agents, {
          name: "worker",
          grant: { ...limits, repositories: [`${org}/plans`, `${org}/other`] },
        }),
        422,
      );
      const worker = await as(enroll, "POST", agents, {
        name: "worker",
        grant: limits,
      });
      is("the agent", worker, 201);
      const first = String(worker.body["token"]);

      const plans = `/api/v3/repos/${org}/plans`;
      const seat = `${plans}/collaborators/${org}%2Fworker`;
      // An org's agent holds its grant as its role in the org's repositories: it reads plans at once.
      is("by its grant", await as(first, "GET", plans), 200);
      is("admin", await as(enroll, "PUT", seat, { permission: "admin" }), 403);
      is(
        "a role for a person",
        await as(enroll, "PUT", `${plans}/collaborators/e2e-person`, {
          permission: "pull",
        }),
        403,
      );
      const role = await as(enroll, "PUT", seat, { permission: "maintain" });
      expect(role.status < 300, `the role: ${role.status}`);
      is("with it", await as(first, "GET", plans), 200);
      is(
        "outside its grant",
        await as(first, "GET", `/api/v3/repos/${org}/other`),
        404,
      );

      const at = `/api/v3/agents/${org}/worker`;
      const replaced = await as(enroll, "POST", `${at}/token`);
      is("replaced", replaced, 201);
      const second = String(replaced.body["token"]);
      is("the old token", await as(first, "GET", plans), 401);
      is("the new token", await as(second, "GET", plans), 200);

      // Its grant, narrower and wider, on the version read; the agent's next request meets it.
      const issue = (title: string) =>
        as(second, "POST", `${plans}/issues`, { title });
      const grantAt = `${at}/grant`;
      is("within its grant", await issue("before"), 201);
      const read = await as(enroll, "GET", grantAt);
      is("its grant", read, 200);
      const reads = {
        permissions: { contents: "read", metadata: "read" },
        repositories: [`${org}/plans`],
      };
      const narrower = { version: read.body["version"], grant: reads };
      const narrowed = await as(enroll, "PUT", grantAt, narrower);
      is("narrowed", narrowed, 200);
      is("narrowed, it opens no issue", await issue("narrowed"), 403);
      is("and reads", await as(second, "GET", plans), 200);
      is("on an old version", await as(enroll, "PUT", grantAt, narrower), 409);
      const { version } = narrowed.body;
      is(
        "wider than the token",
        await as(enroll, "PUT", grantAt, {
          version,
          grant: { ...reads, repositories: [`${org}/plans`, `${org}/other`] },
        }),
        422,
      );
      is(
        "no limit, on a token",
        await as(enroll, "PUT", grantAt, { version, grant: null }),
        422,
      );
      is(
        "set by the agent",
        await as(second, "PUT", grantAt, { version, grant: limits }),
        403,
      );
      is(
        "widened",
        await as(enroll, "PUT", grantAt, { version, grant: limits }),
        200,
      );
      is("widened, it opens one", await issue("widened"), 201);

      // And git: the agent pushes with its token in a credential helper, which git empties when a
      // server answers 401. A grant changed since its last push never costs it the token.
      const wt = join(tmp, "enroll");
      const held = join(tmp, "enroll-credentials");
      const stored = new URL(BASE);
      stored.username = "x-access-token";
      stored.password = second;
      writeFileSync(held, `${stored.href.replace(/\/$/, "")}\n`, {
        mode: 0o600,
      });
      await git(tmp, "init", "-q", "-b", "main", wt);
      // The empty helper first drops this machine's own.
      await git(wt, "config", "credential.helper", "");
      await git(
        wt,
        "config",
        "--add",
        "credential.helper",
        `store --file="${held}"`,
      );
      await git(wt, "remote", "add", "origin", `${BASE}/${org}/plans.git`);
      const push = async (title: string): Promise<string> => {
        await git(wt, "commit", "-q", "--allow-empty", "-m", title);
        let refused = "";
        try {
          await git(wt, "push", "-q", "origin", "main");
        } catch (e) {
          refused = String(e);
        }
        expect(
          readFileSync(held, "utf8").includes(second),
          `${title}: the helper lost the token: ${refused}`,
        );
        return refused;
      };
      const regrant = async (what: string, grant: unknown): Promise<void> => {
        const now = await as(enroll, "GET", grantAt);
        is(
          what,
          await as(enroll, "PUT", grantAt, {
            version: now.body["version"],
            grant,
          }),
          200,
        );
      };
      const pushes = async (title: string): Promise<void> => {
        const refused = await push(title);
        expect(refused === "", `${title}: ${refused}`);
        const tip = await as(second, "GET", `${plans}/commits/main`);
        const head = await git(wt, "rev-parse", "HEAD");
        expect(tip.body["sha"] === head, `${title}: main isn't at ${head}`);
      };
      await pushes("first push");
      await regrant("a grant that still writes", {
        ...reads,
        permissions: { ...reads.permissions, contents: "write" },
      });
      await pushes("pushed after its grant changed");
      await regrant("a grant that only reads", reads);
      const refused = await push("pushed with a grant that only reads");
      expect(
        refused.includes("403"),
        `with a grant that only reads: ${refused === "" ? "it pushed" : refused}`,
      );
      await regrant("its grant again", limits);
      await pushes("pushed once it writes again");

      // An agent with no grant is out of its reach, whoever made it.
      is(
        "made by the owner",
        await as(full, "POST", agents, { name: "unlimited" }),
        201,
      );
      const unlimited = `/api/v3/agents/${org}/unlimited`;
      is("not its token", await as(enroll, "POST", `${unlimited}/token`), 403);
      is("nor its end", await as(enroll, "POST", `${unlimited}/revoke`), 403);
      const none = await as(enroll, "GET", `${unlimited}/grant`);
      expect(none.body["grant"] === null, JSON.stringify(none.body));
      is(
        "nor its grant",
        await as(enroll, "PUT", `${unlimited}/grant`, {
          version: none.body["version"],
          grant: limits,
        }),
        403,
      );

      is("revoked", await as(enroll, "POST", `${at}/revoke`), 200);
      const out = await as(second, "GET", plans);
      is("it's out", out, 401);
      expect(
        String(out.body["message"]).startsWith("This agent was revoked at 20"),
        `it isn't told: ${JSON.stringify(out.body)}`,
      );
      const told = await push("pushed once it's revoked").catch(String);
      expect(
        told.includes("This agent was revoked at 20"),
        `git doesn't say it was revoked: ${told}`,
      );
      is("no new token", await as(enroll, "POST", `${at}/token`), 409);
      is("no restore", await as(enroll, "POST", `${at}/restore`), 403);
      const kept = await as(enroll, "POST", agents, {
        name: "kept",
        grant: limits,
      });
      is("another", kept, 201);

      const id = String(made.body["id"]);
      is("its end", await as(full, "DELETE", `${tokens}/${id}`), 204);
      is("ended", await as(enroll, "POST", agents, { name: "late" }), 401);
      is(
        "its agent goes on",
        await as(String(kept.body["token"]), "GET", "/api/v3/user"),
        200,
      );
      const listed = await as(full, "GET", `${tokens}/${id}/agents`);
      is("its agents", listed, 200);
      const logins = JSON.stringify(listed.body);
      expect(
        logins.includes(`"${org}/worker"`) &&
          logins.includes(`"${org}/kept"`) &&
          !logins.includes(`"${org}/unlimited"`),
        `its agents: ${logins}`,
      );

      // The same on Settings → Tokens, as its owner does it: read back before it's made, never
      // ending, and once it's revoked, the agents it made listed to revoke.
      const me = browser(session);
      const page = "/settings/tokens";
      const form = {
        action: "create",
        access: "fine-grained",
        name: "enroll-page",
        expires: "never",
        repositories: "selected",
        repos: `${org}/plans`,
        org,
        ...Object.fromEntries(
          Object.entries(limits.permissions).map(([k, v]) => [`perm-${k}`, v]),
        ),
      };
      const check = await me.post(page, form);
      expect(
        check.html.includes('id="check-h"') && !check.html.includes("ghp_"),
        `not read back first: ${check.status}`,
      );
      let v = await audit(`${page} (check)`, check.html);
      expect(v.length === 0, v.join("\n    "));
      const shown = await me.post(page, { ...form, checked: "1" });
      const byPage =
        /id="new-token"[^>]*value="([^"]+)"/.exec(shown.html)?.[1] ?? "";
      expect(byPage.startsWith("ghp_"), `no token: ${shown.status}`);
      const paged = await as(byPage, "POST", agents, {
        name: "paged",
        grant: limits,
      });
      is("made with the page's token", paged, 201);
      const row = (await me.get(page)).html.split(">enroll-page<")[1] ?? "";
      const pageId = /confirm=revoke&amp;id=([^"&]+)/.exec(row)?.[1] ?? "";
      const asks = `${page}?confirm=revoke&id=${pageId}`;
      const confirm = await me.get(asks);
      expect(
        /It made 1 agent/.test(confirm.html) &&
          confirm.html.includes("/docs/using/access#if-a-token-leaks"),
        "revoking it doesn't say what it made, or what to look at",
      );
      v = await audit(asks, confirm.html);
      expect(v.length === 0, v.join("\n    "));
      const ended = await me.post(page, {
        action: "revoke",
        id: pageId,
        agents: "choose",
      });
      const list = await me.get(ended.location ?? "");
      const agentId = /name="agent" value="(\d+)"/.exec(list.html)?.[1] ?? "";
      expect(
        list.html.includes(`${org}/paged`) && agentId !== "",
        `its agents aren't listed: ${ended.status} ${ended.location ?? ""}`,
      );
      v = await audit(ended.location ?? "", list.html);
      expect(v.length === 0, v.join("\n    "));
      const pagedToken = String(paged.body["token"]);
      is("left working", await as(pagedToken, "GET", "/api/v3/user"), 200);
      const cut = await me.post(page, {
        action: "revoke-agents",
        id: pageId,
        agent: agentId,
      });
      expect(
        (cut.location ?? "").includes("done=1+agent"),
        `revoking it: ${cut.status} ${cut.location ?? ""}`,
      );
      is("then revoked", await as(pagedToken, "GET", "/api/v3/user"), 401);
    },
  );

  // ada/e2e-new, made on the New repository form, which the access and key checks use too: made by
  // the first of them that runs.
  const newRepo: { made?: Awaited<ReturnType<typeof b.post>> } = {};
  const e2eNew = once(async () => {
    newRepo.made = await b.post("/new", {
      owner: "ada",
      name: "e2e-new",
      visibility: "private",
      description: "A new one",
    });
  });
  await check(
    "new repository: + menu → /new, create ada/e2e-new, land on it; a taken name is refused on the form; axe-clean",
    async () => {
      const home = await b.get("/");
      expect(
        home.html.includes('href="/new"'),
        "no New repository in the + menu",
      );
      const r = await b.get("/new");
      expect(
        r.status === 200 &&
          r.html.includes("Create a new repository") &&
          r.html.includes('<option value="ada"'),
        `/new: ${r.status}`,
      );
      const v = await audit("/new", r.html);
      expect(v.length === 0, `/new: ${v.join("\n    ")}`);
      await e2eNew();
      const made = must(newRepo.made, "the form's answer");
      expect(
        made.status === 303 && made.location === "/ada/e2e-new",
        `create: ${made.status} ${made.location ?? /Not yet\.[\s\S]{0,300}/.exec(made.html.replace(/<[^>]+>/g, " "))?.[0]}`,
      );
      expect(
        (await b.get("/ada/e2e-new")).status === 200,
        "the new repository's page doesn't open",
      );
      const again = await b.post("/new", {
        owner: "ada",
        name: "e2e-new",
        visibility: "public",
      });
      expect(
        again.status === 200 &&
          again.html.includes("be created") &&
          again.html.includes('value="e2e-new"'),
        `taken name: ${again.status} ${again.location ?? ""}`,
      );
      const bad = await b.post("/new", {
        owner: "ada",
        name: "no spaces",
        visibility: "private",
      });
      expect(
        bad.status === 200 && bad.html.includes("letters, digits"),
        `bad name: ${bad.status}`,
      );
    },
  );

  await check(
    "repository General: change visibility through the Danger zone's Confirm; acceptance's can't; axe-clean",
    async () => {
      await e2eNew();
      const page = "/ada/e2e-new/settings";
      const g = await b.get(page);
      expect(
        g.html.includes("This repository is private.") &&
          g.html.includes("confirm=visibility"),
        "no Change visibility row",
      );
      const c = await b.get(`${page}?confirm=visibility`);
      expect(c.html.includes("Make ada/e2e-new public?"), "no confirmation");
      const v = await audit(`${page}?confirm=visibility`, c.html);
      expect(v.length === 0, v.join("\n    "));
      const r = await b.post(page, { action: "visibility" });
      expect(
        r.status === 303 && r.location!.includes("done="),
        `visibility: ${r.status} ${r.location}`,
      );
      expect(
        (await b.get(page)).html.includes("This repository is public."),
        "still private",
      );
      expect(
        !(await b.get("/acceptance/atlas/settings")).html.includes(
          "confirm=visibility",
        ),
        "acceptance's atlas offers a visibility change",
      );
      // About: description and default branch (repository admins).
      const about = await b.post(page, {
        action: "about",
        description: "Made by the web tests",
        default_branch: "",
      });
      expect(
        about.status === 303 && about.location!.includes("done="),
        `about: ${about.status} ${about.location}`,
      );
      expect(
        (await b.get(page)).html.includes('value="Made by the web tests"'),
        "the description wasn't saved",
      );
      const atlas = "/acceptance/atlas/settings";
      const main = await b.post(atlas, {
        action: "about",
        description: "",
        default_branch: "main",
      });
      expect(
        main.status === 303 && main.location!.includes("done="),
        `default branch main: ${main.status} ${main.location}`,
      );
      const nob = await b.post(atlas, {
        action: "about",
        description: "",
        default_branch: "no-such-branch",
      });
      expect(
        nob.status === 303 && nob.location!.includes("failed="),
        `a missing branch: ${nob.status} ${nob.location}`,
      );
    },
  );

  await check(
    "repository access: add an agent limited to refs and folders, change its role without lifting either, remove it through Confirm; axe-clean",
    async () => {
      await adaBot();
      await e2eNew();
      const page = "/ada/e2e-new/settings/access";
      const r = await b.get(`${page}?add=1`);
      expect(
        r.status === 200 && r.html.includes("Limit pushes to refs"),
        `${page}?add=1: ${r.status}`,
      );
      let v = await audit(`${page}?add=1`, r.html);
      expect(v.length === 0, v.join("\n    "));
      const add = await b.post(page, {
        action: "add",
        login: "ada/ada-bot",
        permission: "push",
        patterns: "refs/heads/bot/*",
        paths: "docs/",
      });
      expect(
        add.status === 303 && add.location!.includes("done="),
        `add: ${add.status} ${add.location ?? /Not yet\.[\s\S]{0,200}/.exec(add.html.replace(/<[^>]+>/g, " "))?.[0]}`,
      );
      const list = await b.get(page);
      const rowOf = (html: string) =>
        html
          .split('<li class="ac-row')
          .find((r) => r.includes(">ada/ada-bot<"))
          ?.split("</li>")[0] ?? "";
      const row = rowOf(list.html);
      expect(
        row.includes("Write") &&
          row.includes("limited to") &&
          row.includes(">branches under bot/<") &&
          row.includes("refs/heads/bot/*") &&
          /changing only <code[^>]*>docs\/<\/code>/.test(row),
        `ada-bot isn't listed as Write, limited to branches under bot/: ${row
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .slice(0, 300)}`,
      );
      const edit = await b.get(`${page}?edit=ada%2Fada-bot`);
      expect(
        edit.html.includes("Change ada/ada-bot") &&
          edit.html.includes("refs/heads/bot/*</textarea>"),
        "no change form, or it lost the patterns",
      );
      // What the form shows is what saving sends: a new role keeps both limits, at the API too.
      const field = (name: string) =>
        new RegExp(`name="${name}"[^>]*>([^<]*)</textarea>`).exec(
          edit.html,
        )?.[1] ?? "";
      const was = {
        permission_was: "push",
        patterns_was: field("patterns"),
        paths_was: field("paths"),
      };
      expect(
        edit.html.includes('name="permission_was" value="push"'),
        "the change form doesn't say what it started from",
      );
      await b.post(page, {
        action: "change",
        login: "ada/ada-bot",
        permission: "maintain",
        patterns: field("patterns"),
        paths: field("paths"),
        ...was,
      });
      const kept = rowOf((await b.get(page)).html);
      expect(
        kept.includes("Maintain") &&
          kept.includes(">branches under bot/<") &&
          /changing only <code[^>]*>docs\/<\/code>/.test(kept),
        "changing the role lifted a limit",
      );
      v = await audit(`${page}?edit=ada%2Fada-bot`, edit.html);
      expect(v.length === 0, v.join("\n    "));
      // A tab still open from before that: its own new role is refused, and comes back beside the one there is.
      const old = await b.post(page, {
        action: "change",
        login: "ada/ada-bot",
        permission: "pull",
        patterns: field("patterns"),
        paths: field("paths"),
        ...was,
      });
      expect(
        old.status === 409 &&
          old.html.includes("Maintain now") &&
          old.html.includes('name="permission_was" value="maintain"') &&
          /value="pull" checked/.test(old.html),
        `an old tab's change: ${old.status}`,
      );
      const ch = await b.post(page, {
        action: "change",
        login: "ada/ada-bot",
        permission: "pull",
        patterns: "",
        paths: "",
        ...was,
        permission_was: "maintain",
      });
      expect(ch.status === 303, `change: ${ch.status}`);
      expect(
        rowOf((await b.get(page)).html).includes("Read"),
        "the role didn't change to Read",
      );
      // The Access panel beside the files lists who is added directly.
      for (const at of ["/ada/e2e-new", "/ada/e2e-new/tree"]) {
        const side = await b.get(at);
        const panel =
          side.html.split('id="access-h"')[1]?.split("</section>")[0] ?? "";
        expect(
          />(ada\/)?ada-bot</.test(panel) && panel.includes("reader"),
          `${at}: the Access panel doesn't list ada-bot as a reader: ${panel
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .slice(0, 300)}`,
        );
      }
      const c = await b.get(`${page}?confirm=remove&login=ada%2Fada-bot`);
      expect(c.html.includes("Yes, remove access"), "no confirmation");
      const rm = await b.post(page, { action: "remove", login: "ada/ada-bot" });
      expect(
        rm.status === 303 && rm.location!.includes("done="),
        `remove: ${rm.status} ${rm.location}`,
      );
      expect(rowOf((await b.get(page)).html) === "", "ada-bot is still listed");
      const bad = await b.post(page, {
        action: "add",
        login: "nobody-here",
        permission: "push",
        patterns: "",
        paths: "",
      });
      expect(
        bad.status === 200 && bad.html.includes("didn"),
        `unknown login: ${bad.status} ${bad.location ?? ""}`,
      );
    },
  );

  await check(
    "Where agents run: a Claude key given, refused in words beside it, replaced and removed, and never in a page; axe-clean",
    async () => {
      const page = "/settings/runners";
      const made = "sk-ant-stand-in-" + randomBytes(12).toString("hex");
      const me = browser(adaClaimed.session);
      const clean = (what: string, r: Page): Page => {
        expect(!JSON.stringify(r).includes(made), `${what} has the key in it`);
        return r;
      };
      const text = (html: string) =>
        html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      const give = async (key: string) =>
        clean(
          `give ${key.slice(0, 24)}`,
          await me.post(page, { action: "claude-key", key }),
        );
      const none = clean(page, await me.get(page));
      expect(
        none.status === 200 &&
          none.html.includes('id="claude-key"') &&
          none.html.includes(">Where agents run<"),
        `${page}: no Claude key asked for (${none.status})`,
      );
      expect(
        !/id="claude-key"[^>]*type="password"/.test(none.html),
        "the key field is a password field, which browsers offer to keep",
      );
      const v = await audit(page, none.html);
      expect(v.length === 0, v.join("\n    "));
      // ada is this githost's administrator: she's told she may paste a subscription's token, and one
      // is kept as hers (anyone else's is refused, in auth's own tests and claude-key.test.ts).
      expect(
        none.html.includes("claude setup-token"),
        "an administrator isn't told a setup-token works",
      );
      const token = "sk-ant-oat01-stand-in-" + randomBytes(8).toString("hex");
      const sub = await give(token);
      expect(
        !JSON.stringify(sub).includes(token),
        "the token came back in an answer",
      );
      const subShown = await me.get(page);
      expect(
        sub.status === 303 &&
          subShown.html.includes("Claude subscription token") &&
          !subShown.html.includes(token),
        `an administrator's setup-token: ${sub.status}`,
      );
      await me.post(page, { action: "claude-remove" });
      const refused = await give(made + "-refused");
      expect(
        refused.status === 422 &&
          text(refused.html).includes("Anthropic doesn’t accept this key"),
        `a key Anthropic refuses: ${refused.status}`,
      );
      const away = await give(made + "-away");
      expect(
        away.status === 503 &&
          text(away.html).includes("Anthropic didn’t answer"),
        `Anthropic away: ${away.status}`,
      );
      const saved = await give(made);
      expect(
        saved.status === 303 && saved.location!.includes("did=claude-saved"),
        `a good key: ${saved.status} ${text(saved.html).slice(0, 200)}`,
      );
      const shown = clean(page, await me.get(page));
      expect(
        text(shown.html).includes("Claude API key") &&
          text(shown.html).includes("You added it on") &&
          !shown.html.includes('id="claude-key"'),
        "the saved key's page doesn't say who added it",
      );
      const again = await give(made + "-two");
      expect(again.status === 303, `replace: ${again.status}`);
      const gone = clean(
        "remove",
        await me.post(page, { action: "claude-remove" }),
      );
      expect(
        gone.status === 303 && gone.location!.includes("did=claude-removed"),
        `remove: ${gone.status}`,
      );
      expect(
        (await me.get(page)).html.includes('id="claude-key"'),
        "after removing, the key isn't asked for again",
      );
    },
  );

  await check(
    "keys: save one, let an agent use it, change where it goes, take it away and remove it; each refusal beside its field, a stale change saves nothing, a session on its person's own token gives, and no page ever has a key; axe-clean",
    async () => {
      await adaBot();
      await e2eNew();
      const list = "/ada/e2e-new/settings/keys";
      const secret = "made-up-" + randomBytes(12).toString("hex");
      const me = browser(adaClaimed.session);
      // Every answer is searched: a key is in what's sent, and never in what comes back.
      const clean = (what: string, r: Page): Page => {
        expect(
          !JSON.stringify(r).includes(secret),
          `${what} has the key in it`,
        );
        return r;
      };
      const get = async (path: string) => clean(path, await me.get(path));
      const post = async (path: string, fields: Record<string, string>) =>
        clean(
          `${path} ${fields["action"] ?? "save"}`,
          await me.post(path, fields),
        );
      const audited = async (path: string, html: string) => {
        const v = await audit(path, html);
        expect(v.length === 0, v.join("\n    "));
      };
      const text = (html: string) =>
        html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      const empty = await get(list);
      expect(
        empty.status === 200 && empty.html.includes("No keys yet."),
        `${list}: ${empty.status}`,
      );
      await audited(list, empty.html);
      const form = {
        name: "TIDEWATER_KEY",
        about: "Checks the pins.",
        key: secret,
        hosts: "localhost",
        how: "bearer",
        header: "",
        use: "named",
        requests: "GET /v1/deliveries/**",
      };
      const bad = await post(`${list}/new`, form);
      expect(
        bad.status === 422 &&
          bad.html.includes('id="key-hosts-why"') &&
          bad.html.includes('value="TIDEWATER_KEY"') &&
          text(bad.html).includes("Paste the key again."),
        `a private address: ${bad.status}`,
      );
      await audited(`${list}/new`, bad.html);
      const saved = await post(`${list}/new`, {
        ...form,
        hosts: "api.tidewater.example",
      });
      expect(
        saved.status === 303 && saved.location!.includes("did=saved"),
        `save: ${saved.status} ${text(saved.html).slice(0, 300)}`,
      );
      const page = saved.location!.split("?")[0]!;
      const taken = await post(`${list}/new`, {
        ...form,
        hosts: "api.tidewater.example",
      });
      expect(
        taken.status === 422 &&
          taken.html.includes('id="key-name-why"') &&
          taken.html.includes(`href="${page}"`),
        `a name that's taken: ${taken.status}`,
      );

      await api(
        "PUT",
        "/api/v3/repos/ada/e2e-new/collaborators/ada%2Fada-bot",
        {
          auth: `Bearer ${adaClaimed.token}`,
          body: { permission: "push" },
        },
      );
      const giving = await get(`${page}?give=1`);
      expect(
        giving.html.includes('<option value="ada/ada-bot"'),
        "the form doesn't offer ada-bot",
      );
      await audited(`${page}?give=1`, giving.html);
      expect(
        (await get(`${page}?give=1&to=ada%2Fada-bot`)).html.includes(
          '<option value="ada/ada-bot" selected',
        ),
        "Give it opened for ada-bot doesn't choose her",
      );
      // Opened from an agent's page: Save a key says who it's for, and the save opens that key's Give it
      // with the agent filled in. Saving alone gives it to nobody.
      const forBot = await get(`${list}/new?agent=ada%2Fada-bot`);
      expect(
        forBot.html.includes('name="for" value="ada/ada-bot"') &&
          text(forBot.html).includes("whether ada/ada-bot may use it"),
        "Save a key from an agent's page doesn't name the agent",
      );
      const savedFor = await post(`${list}/new`, {
        ...form,
        name: "TIDEWATER_KEY_2",
        hosts: "api.tidewater.example",
        for: "ada/ada-bot",
      });
      const forTo = new URL(savedFor.location ?? "/", "http://x").searchParams;
      expect(
        savedFor.status === 303 &&
          forTo.get("give") === "1" &&
          forTo.get("to") === "ada/ada-bot",
        `save for an agent: ${savedFor.status} ${String(savedFor.location)}`,
      );
      const forGone = await post((savedFor.location ?? "").split("?")[0]!, {
        action: "remove",
      });
      expect(
        forGone.status === 303,
        `removing TIDEWATER_KEY_2: ${forGone.status}`,
      );
      // A session opened with a token its person made signed in may give, as she may herself
      // (keys-store/12's rule); a token made by an agent or from another token may not, which
      // Repo's own tests pin.
      const token = browser();
      await token.post("/signin", { name: "ada", token: adaClaimed.token });
      const tokens = clean("a token's page", await token.get(page));
      expect(
        !text(tokens.html).includes("signed in with a token") &&
          tokens.html.includes("give=1"),
        `with a token: ${tokens.status}`,
      );
      // An agent may save a key on its own token (keys-store/27): keeper administers atlas. The answer never
      // holds the value, the key is the agent's own (savedByKind), and it can remove it again.
      const asKeeper = {
        authorization: `Bearer ${keeper.token}`,
        "content-type": "application/json",
      };
      const keyByAgent = `${BASE}/api/repos/acceptance/atlas/keys/E2E_AGENT_KEY`;
      const agentValue = "made-up-" + randomBytes(12).toString("hex");
      const agentSave = await fetch(keyByAgent, {
        method: "PUT",
        headers: asKeeper,
        body: JSON.stringify({
          value: agentValue,
          where: {
            hosts: ["api.example.com"],
            headers: [{ header: "authorization", how: "bearer" }],
            calls: null,
          },
        }),
      });
      const agentSaid = await agentSave.text();
      expect(
        agentSave.status === 201 &&
          agentSaid.includes('"savedByKind":"agent"') &&
          !agentSaid.includes(agentValue),
        `an agent saving a key: ${agentSave.status} ${agentSaid.slice(0, 200)}`,
      );
      // An agent's key goes only below the agent: never to workflows, even from a person who may give them
      // keys (422 agent-saved; an agent can't give workflows a key at all), not to itself, not to an agent
      // with access here that isn't below it (422 not-below, each), and nobody else gives it to an agent, a
      // person included (403 not-saver).
      const agentGives = async (
        path: string,
        auth: string,
      ): Promise<{ status: number; type: string }> => {
        const r = await fetch(keyByAgent + path, {
          method: "PUT",
          headers: { authorization: auth, "content-type": "application/json" },
          body: "{}",
        });
        const said = await r.text();
        return {
          status: r.status,
          type: /"type":"([a-z-]+)"/.exec(said)?.[1] ?? said.slice(0, 80),
        };
      };
      const toWorkflows = await agentGives(
        "/workflows",
        `Bearer ${adaClaimed.token}`,
      );
      expect(
        toWorkflows.status === 422 && toWorkflows.type === "agent-saved",
        `an agent's key given to workflows: ${toWorkflows.status} ${toWorkflows.type}`,
      );
      const toOther = await agentGives(
        `/agents/${encodeURIComponent(AGENT_LOGIN("keeper"))}`,
        asKeeper.authorization,
      );
      expect(
        toOther.status === 422 && toOther.type === "not-below",
        `an agent giving its key to itself: ${toOther.status} ${toOther.type}`,
      );
      // ada-bot isn't below keeper; with access to atlas the Tenant lets it hold a key here, so the answer
      // is the saver's rule itself. Its owner grants it, and takes it back after.
      const botOnAtlas = `/api/v3/repos/acceptance/atlas/collaborators/${encodeURIComponent("ada/ada-bot")}`;
      const granted = await fetch(BASE + botOnAtlas, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${adaClaimed.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ permission: "push" }),
      });
      await granted.body?.cancel();
      expect(
        granted.status === 204,
        `ada-bot given access to atlas: ${granted.status}`,
      );
      const toOtherAgent = await agentGives(
        `/agents/${encodeURIComponent("ada/ada-bot")}`,
        asKeeper.authorization,
      );
      const ungranted = await fetch(BASE + botOnAtlas, {
        method: "DELETE",
        headers: { authorization: `Bearer ${adaClaimed.token}` },
      });
      await ungranted.body?.cancel();
      expect(
        toOtherAgent.status === 422 && toOtherAgent.type === "not-below",
        `an agent's key given to an agent not below it: ${toOtherAgent.status} ${toOtherAgent.type}`,
      );
      const byPerson = await agentGives(
        `/agents/${encodeURIComponent("ada/ada-bot")}`,
        `Bearer ${adaClaimed.token}`,
      );
      expect(
        byPerson.status === 403 && byPerson.type === "not-saver",
        `a person giving an agent's key: ${byPerson.status} ${byPerson.type}`,
      );
      const unsaved = await fetch(keyByAgent, {
        method: "DELETE",
        headers: asKeeper,
      });
      await unsaved.body?.cancel();
      expect(
        unsaved.status === 204,
        `the agent removing the key it saved: ${unsaved.status}`,
      );
      const give = { action: "give", agent: "ada/ada-bot", until: "" };
      const gave = clean("a token's give", await token.post(page, give));
      expect(
        gave.status === 303 && gave.location!.includes("did=gave"),
        `give: ${gave.status} ${text(gave.html).slice(0, 300)}`,
      );
      const one = await get(gave.location!);
      expect(
        text(one.html).includes("Given by you") &&
          one.html.includes(">ada/ada-bot<"),
        "the key's page doesn't say who may use it",
      );
      // Nothing has used it: said on its page, beside the agent, and in the list; asking for the
      // record loads nothing.
      expect(
        text(one.html).includes("Nothing has used it yet") &&
          text(one.html).includes("Not used yet"),
        "the key's page doesn't say nothing has used it",
      );
      const record = await get(`${page}?uses=1`);
      expect(
        record.status === 200 &&
          text(record.html).includes("Nothing has used it yet"),
        `the record of a key nothing used: ${record.status}`,
      );
      expect(
        text((await get(list)).html).includes("Never used"),
        "the list doesn't say the key was never used",
      );

      // The repository's workflows are one of a key's users, never chosen for the person: unticked
      // on the save page, first on the key's page and saying exactly how far it reaches, given and
      // taken away through a confirmation.
      const saveForm = await get(`${list}/new`);
      expect(
        saveForm.html.includes('name="workflows"') &&
          !/name="workflows"[^>]*\bchecked\b/.test(saveForm.html),
        "the save page doesn't offer workflows, or ticks them",
      );
      expect(
        text(one.html).includes("Workflows in this repository") &&
          text(one.html).includes("A fork’s pull request can’t use it") &&
          one.html.includes("confirm=workflows"),
        "the key's page doesn't offer its workflows",
      );
      const wfAsk = `${page}?confirm=workflows`;
      const wfAsking = await get(wfAsk);
      expect(
        wfAsking.status === 200 &&
          text(wfAsking.html).includes(
            "Let workflows in ada/e2e-new use TIDEWATER_KEY?",
          ) &&
          // What it means for people, counted exactly and linked to who they are.
          /Anyone who can push to ada\/e2e-new can write a workflow that uses it: \d+ (person|people)( and \d+ agents?)? today\./.test(
            text(wfAsking.html),
          ) &&
          wfAsking.html.includes('href="/ada/e2e-new/settings/access"'),
        `confirming workflows: ${wfAsking.status}`,
      );
      await audited(wfAsk, wfAsking.html);
      const wfGave = await post(page, {
        action: "workflows",
        was: "TIDEWATER_KEY",
      });
      expect(
        wfGave.status === 303 &&
          wfGave.location!.includes("did=gave-workflows"),
        `giving workflows: ${wfGave.status} ${text(wfGave.html).slice(0, 300)}`,
      );
      const wfOne = await get(wfGave.location!);
      expect(
        text(wfOne.html).includes("Workflows in ada/e2e-new may use it") &&
          wfOne.html.includes("confirm=take-workflows") &&
          / Workflows\b/.test(text((await get(list)).html)),
        "the key's page or the list doesn't say workflows may use it",
      );
      const wfTook = await post(page, {
        action: "take-workflows",
        was: "TIDEWATER_KEY",
      });
      expect(
        wfTook.status === 303 &&
          wfTook.location!.includes("did=took-workflows") &&
          /You took it away/.test(text((await get(page)).html)),
        `taking from workflows: ${wfTook.status}`,
      );

      // An agent asks for a key it lacks, at a host that isn't the service's own: the list shows the
      // ask, and its page fills in the service's host and says so first, naming both; declining it is
      // one press.
      const asker = await principal(adaClaimed.session, {
        kind: "agent",
        name: "ada-asker",
        ownerToken: ada.token,
      });
      await api(
        "PUT",
        `/api/v3/repos/ada/e2e-new/collaborators/${encodeURIComponent(asker.name)}`,
        { auth: `Bearer ${adaClaimed.token}`, body: { permission: "push" } },
      );
      const asked = await api<{ id: number }>(
        "POST",
        "/api/repos/ada/e2e-new/keys/asks",
        {
          auth: `Bearer ${asker.token}`,
          body: {
            name: "CLOUDFLARE_API_TOKEN",
            where: {
              hosts: ["api.cloudflare.com.example.net"],
              headers: [{ header: "authorization", how: "bearer" }],
              calls: null,
            },
            why: "To purge the cache after a deploy.",
          },
        },
      );
      const withAsk = await get(list);
      expect(
        text(withAsk.html).includes("asks for CLOUDFLARE_API_TOKEN") &&
          text(withAsk.html).includes("To purge the cache after a deploy.") &&
          text(withAsk.html).includes("Not Cloudflare’s address"),
        "the list doesn't show the ask, or that its host isn't Cloudflare's",
      );
      const askPage = `${list}/asks/${String(asked.id)}`;
      const answering = await get(askPage);
      expect(
        answering.status === 200 &&
          /asks to use it at api\.cloudflare\.com\.example\.net ?; this key is for api\.cloudflare\.com\b/.test(
            text(answering.html),
          ) &&
          /id="key-hosts"[^>]*(value="api\.cloudflare\.com"|>api\.cloudflare\.com<)/.test(
            answering.html,
          ),
        `the answer page doesn't fill in the service's host first: ${answering.status}`,
      );
      // It named no requests, so nothing is chosen for the person: neither "only these" nor "any".
      expect(
        !/name="use"[^>]*\bchecked\b/.test(answering.html),
        "the answer page chose what the key may be used for",
      );
      const unchosen = await post(askPage, {
        action: "answer",
        key: "example-cloudflare-key-1",
        hosts: "api.cloudflare.com",
        how: "bearer",
      });
      expect(
        unchosen.status === 422 &&
          text(unchosen.html).includes(
            "Choose what it may be used for there",
          ) &&
          !unchosen.html.includes("example-cloudflare-key-1"),
        `answering without choosing: ${unchosen.status}`,
      );
      await audited(askPage, answering.html);
      const declined = await post(askPage, { action: "decline" });
      expect(
        declined.status === 303 &&
          (declined.location ?? "").includes("did=declined"),
        `decline: ${declined.status}`,
      );
      await audited(page, one.html);

      // Someone who can open the repository but not manage it: told so, and shown nothing of its
      // keys. A stranger signs in first, as for any of its settings. The General check made it
      // public; run without that check, it's made public here.
      const general = "/ada/e2e-new/settings";
      if (!(await b.get(general)).html.includes("This repository is public."))
        await b.post(general, { action: "visibility" });
      const out = browser();
      await out.post("/signin", {
        name: AGENT_LOGIN("builder"),
        token: builder.token,
      });
      for (const r of [
        await out.get(list),
        await out.get(page),
        await out.get(`${list}/new`),
        await out.post(page, { action: "remove" }),
      ])
        expect(
          r.status === 403 && !/TIDEWATER|tidewater/.test(r.html),
          `an outsider at the keys: ${r.status}`,
        );
      expect(
        (await browser().get(page)).location?.startsWith("/signin") === true,
        "a stranger isn't asked to sign in",
      );

      // Its mirror, with none yet: the form to set one up, offering only keys given to the mirror; with
      // none given, it says where to give one. The key's page gives it, and the list says so. An outsider
      // is told the mirror isn't theirs.
      const mirrorAt = "/ada/e2e-new/settings/mirror";
      const ungiven = await get(mirrorAt);
      expect(
        ungiven.status === 200 &&
          text(ungiven.html).includes(
            "No key here is given to the mirror yet",
          ) &&
          !ungiven.html.includes('<option value="TIDEWATER_KEY"'),
        `${mirrorAt} with no key given to it: ${ungiven.status}`,
      );
      const toMirror = await post(page, {
        action: "mirror",
        was: "TIDEWATER_KEY",
      });
      expect(
        toMirror.status === 303 &&
          (toMirror.location ?? "").includes("did=gave-mirror"),
        `giving the mirror a key: ${toMirror.status} ${text(toMirror.html).slice(0, 300)}`,
      );
      const noMirror = await get(mirrorAt);
      expect(
        noMirror.status === 200 &&
          noMirror.html.includes('name="remote"') &&
          noMirror.html.includes('<option value="TIDEWATER_KEY"'),
        `${mirrorAt}: ${noMirror.status}`,
      );
      await audited(mirrorAt, noMirror.html);
      expect(
        (await out.get(mirrorAt)).status === 403,
        "an outsider at the mirror",
      );

      const version = (html: string) =>
        /name="version" value="(\d+)"/.exec(html)?.[1] ?? "";
      const changing = await get(`${page}?edit=where`);
      await audited(`${page}?edit=where`, changing.html);
      const change = {
        ...form,
        action: "where",
        key: "",
        version: version(changing.html),
        hosts: "api.tidewater.example\nupload.tidewater.example",
      };
      const needed = await post(page, change);
      expect(
        needed.status === 422 && needed.html.includes('id="key-key-why"'),
        `another address without the key: ${needed.status}`,
      );
      const moved = await post(page, { ...change, key: secret });
      expect(
        moved.status === 303 && moved.location!.includes("did=moved"),
        `another address with it: ${moved.status} ${text(moved.html).slice(0, 300)}`,
      );
      // The saved key is sealed to its addresses, so one fewer needs it too, and the words fit that.
      const after = await get(`${page}?edit=where`);
      const fewer = await post(page, {
        ...change,
        version: version(after.html),
        hosts: "upload.tidewater.example",
      });
      expect(
        fewer.status === 422 &&
          text(fewer.html).includes("This change needs it."),
        `an address taken out without the key: ${fewer.status}`,
      );
      const stale = await post(page, {
        ...change,
        hosts: "api.tidewater.example",
      });
      expect(
        stale.status === 409 &&
          text(stale.html).includes("Nothing of yours was saved") &&
          stale.html.includes("upload.tidewater.example"),
        `a change from before that one: ${stale.status}`,
      );

      const id = /confirm=take&(?:amp;|#38;)?agent=(\d+)/.exec(one.html)?.[1];
      expect(id !== undefined, "no way to take it away");
      const took = await post(page, { action: "take", agent: id });
      expect(took.status === 303, `take away: ${took.status}`);
      // Said as what happened, not as if nobody ever had it: whose use, who took it, when.
      const tookPage = text((await get(page)).html);
      expect(
        tookPage.includes(
          "No agent may use it now. You took it away from ada/ada-bot",
        ),
        `ada-bot still has it, or the page doesn't say it was taken away: ${tookPage.slice(tookPage.indexOf("Who may use it"), tookPage.indexOf("Who may use it") + 400)}`,
      );
      const gone = await post(page, { action: "remove" });
      expect(
        gone.status === 303 && gone.location!.includes("did=removed"),
        `remove: ${gone.status}`,
      );
      expect(
        (await get(page)).status === 303,
        "a removed key's page doesn't go back to the list",
      );
      await api(
        "DELETE",
        "/api/v3/repos/ada/e2e-new/collaborators/ada%2Fada-bot",
        { auth: `Bearer ${adaClaimed.token}` },
      );
    },
  );

  await check(
    "an org, as on GitHub (owners): Settings' Member privileges sets base permissions; People invites, makes owner, removes via Confirm; Teams makes a team, whose page adds a member and a repository and deletes it; axe-clean",
    async () => {
      await guild();
      const page = "/orgs/guild/settings";
      const privileges = `${page}/member-privileges`;
      const peoplePage = "/orgs/guild/people";
      expect(
        (await b.get("/guild")).html.includes(`href="${page}"`),
        "no Settings tab for guild's owner",
      );
      const ob = browser();
      await ob.post("/signin", {
        name: AGENT_LOGIN("builder"),
        token: builder.token,
      });
      expect(
        !(await ob.get("/guild")).html.includes(`href="${page}"`),
        "an outsider sees guild's Settings tab",
      );
      for (const path of [page, privileges])
        expect(
          (await ob.get(path)).status === 404,
          `an outsider opens ${path}`,
        );
      const r = await b.get(privileges);
      expect(
        r.status === 200 && r.html.includes("Base permissions"),
        `${privileges}: ${r.status}`,
      );
      let v = await audit(privileges, r.html);
      expect(v.length === 0, v.join("\n    "));
      const general = await b.get(page);
      expect(
        general.status === 200 && general.html.includes('id="org-description"'),
        `${page}: ${general.status}`,
      );
      v = await audit(page, general.html);
      expect(v.length === 0, v.join("\n    "));
      const ok = (x: Page, what: string) =>
        expect(
          x.status === 303 && x.location!.includes("done="),
          `${what}: ${x.status} ${x.location}`,
        );
      ok(await b.post(privileges, { role: "read" }), "base permissions");
      expect(
        /<option value="read" selected/.test((await b.get(privileges)).html),
        "the base permissions aren't read",
      );
      const inv = await b.post(peoplePage, {
        action: "member",
        login: "hale",
        role: "member",
      });
      ok(inv, "invite hale");
      expect(
        decodeURIComponent(inv.location!).includes("invited"),
        `hale isn't invited: ${inv.location}`,
      );
      // Only a person joins an organization: hale accepts with their own token.
      await joinOrg("guild", hale);
      ok(
        await b.post(peoplePage, {
          action: "member",
          login: "hale",
          role: "owner",
        }),
        "make hale an owner",
      );
      const members = async () =>
        (await b.get(peoplePage)).html
          .split('id="people-h"')[1]
          ?.split('id="invite-h"')[0] ?? "";
      const row =
        (await members()).split("<li").find((l) => l.includes(">hale<")) ?? "";
      expect(
        row.includes(">Owner<") && row.includes("Make member"),
        "hale isn't listed as an owner",
      );
      const asking = await b.get(
        `${peoplePage}?confirm=remove-member&login=hale`,
      );
      expect(asking.html.includes("Yes, remove them"), "no confirmation");
      v = await audit(peoplePage, asking.html);
      expect(v.length === 0, v.join("\n    "));
      ok(
        await b.post(peoplePage, { action: "remove-member", login: "hale" }),
        "remove hale",
      );
      expect(!(await members()).includes(">hale<"), "hale is still a member");
      const t = await b.post("/orgs/guild/teams", { name: "reviewers" });
      ok(t, "create a team");
      const tp = "/orgs/guild/teams/reviewers";
      expect(
        t.location!.startsWith(`${tp}?`),
        `not taken to the team: ${t.location}`,
      );
      ok(
        await b.post(tp, { action: "team-member", login: "ada" }),
        "add ada to the team",
      );
      const team = await b.get(tp);
      expect(
        (team.html.split('id="members-h"')[1] ?? "").includes(">ada<"),
        "ada isn't on the team",
      );
      v = await audit(tp, team.html);
      expect(v.length === 0, v.join("\n    "));
      const made = await b.post("/new", {
        owner: "guild",
        name: "g-repo",
        visibility: "private",
      });
      expect(
        made.status === 303 && made.location === "/guild/g-repo",
        `create guild/g-repo: ${made.status} ${made.location}`,
      );
      ok(
        await b.post(tp, {
          action: "team-repo",
          repo: "g-repo",
          permission: "push",
        }),
        "grant g-repo",
      );
      const access = await b.get("/guild/g-repo/settings/access");
      expect(
        (access.html.split('id="teams-h"')[1] ?? "").includes("reviewers"),
        "g-repo's Collaborators and teams doesn't list reviewers",
      );
      expect(
        (
          await b.get(`${tp}?confirm=remove-team-member&login=ada`)
        ).html.includes("Yes, remove them"),
        "no team-member confirmation",
      );
      ok(
        await b.post(tp, {
          action: "remove-team-member",
          login: "ada",
        }),
        "remove ada from the team",
      );
      expect(
        (await b.get(`${tp}?confirm=delete-team`)).html.includes(
          "Yes, delete the team",
        ),
        "no team deletion confirmation",
      );
      ok(await b.post(tp, { action: "delete-team" }), "delete the team");
      expect(
        !(await b.get("/orgs/guild/teams")).html.includes(`href="${tp}"`),
        "the team is still listed",
      );
      expect(
        (await b.get(tp)).status === 404,
        "a deleted team still has a page",
      );
    },
  );

  await check(
    "settings: your agents (create, revoke: sticky, minting refused; restore) and an editable profile; axe-clean",
    async () => {
      const page = "/settings/agents";
      const r = await b.get(page);
      expect(
        r.status === 200 && r.html.includes("Your agents"),
        `${page}: ${r.status}`,
      );
      let v = await audit(page, r.html);
      expect(v.length === 0, v.join("\n    "));
      const made = await b.post(page, {
        action: "create",
        login: "ada-helper",
        name: "Helper",
      });
      expect(
        made.status === 200 &&
          made.html.includes("Token for ada/ada-helper") &&
          shownToken(made.html) !== undefined,
        `create: ${made.status} ${made.location}`,
      );
      const row = (html: string) =>
        html.split("<li").find((l) => l.includes(">ada/ada-helper<")) ?? "";
      expect(
        row((await b.get(page)).html).includes("Helper"),
        "ada-helper isn't listed",
      );
      // Added to no repository: no count, which would read as reaching none (what its grant or its maker gives isn't counted). When it was last active is said.
      expect(
        ((html: string) =>
          !html.includes("0 repositories") &&
          /Last active<\/dt>\s*<dd[^>]*>Never</.test(html))(
          row((await b.get(page)).html),
        ),
        "ada-helper's row counts 0 repositories, or doesn't say it was never active",
      );
      // Granted a repository and pushed to it: "1 repository · active … ago" (the push is its latest activity), linked to its repositories.
      const { url: hurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        {
          body: { name: "helper-reach", writers: [], readers: [] },
        },
      );
      await grant(
        "helper-reach",
        { name: "ada/ada-helper", token: shownToken(made.html) ?? "" },
        "push",
        ada,
      );
      const minted = await b.post("/settings/tokens?for=ada%2Fada-helper", {
        action: "create",
        name: "e2e-push",
        expires: "30",
        repositories: "all",
        "perm-contents": "write",
        "perm-metadata": "read",
      });
      const secret = /id="new-token"[^>]*value="([^"]+)"/.exec(
        minted.html,
      )?.[1];
      expect(
        secret !== undefined,
        `no token minted for ada-helper: ${minted.status}`,
      );
      const hw = join(tmp, "helper-reach");
      await git(tmp, "init", "-q", "-b", "main", hw);
      writeFileSync(join(hw, "README.md"), "# helper-reach\n");
      await git(hw, "add", ".");
      await git(hw, "commit", "-qm", "Initial commit");
      await git(
        hw,
        "push",
        "-q",
        hurl.replace("://", `://ada-helper:${encodeURIComponent(secret)}@`),
        "main",
      );
      const reach = await until(
        () => b.get(page),
        (x) => /Last active<\/dt>\s*<dd[^>]*><time/.test(row(x.html)),
        "ada-helper's activity",
      );
      expect(
        /Added to<\/dt>[\s\S]*>1 repository<[\s\S]*Last active<\/dt>\s*<dd[^>]*><time/.test(
          row(reach.html),
        ),
        `ada-helper's row doesn't say 1 repository, active: ${row(reach.html)
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .slice(0, 200)}`,
      );
      expect(
        row(reach.html).includes(
          `href="/agents/ada/ada-helper?tab=repositories"`,
        ),
        "the count isn't linked to ada-helper's repositories",
      );
      // An owned agent's page is /agents/<owner>/<name>, and its tabs stay there.
      const own = await b.get("/agents/ada/ada-helper?tab=repositories");
      expect(
        own.status === 200 &&
          own.html.includes("ada/ada-helper") &&
          own.html.includes('href="/acceptance/helper-reach"') &&
          own.html.includes('href="/agents/ada/ada-helper?tab=activity"'),
        `the agent's page at /agents/ada/ada-helper: ${own.status}`,
      );
      expect(
        (
          await b.get(`${page}?confirm=revoke&login=ada%2Fada-helper`)
        ).html.includes("ada-helper"),
        "no revoke confirmation",
      );
      const rv = await b.post(page, {
        action: "revoke",
        login: "ada/ada-helper",
      });
      expect(
        rv.status === 303 && rv.location!.includes("done="),
        `revoke: ${rv.status} ${rv.location}`,
      );
      const revoked = row((await b.get(page)).html);
      expect(
        revoked.includes(">Revoked<") &&
          revoked.includes("until it's restored") &&
          revoked.includes("confirm=restore"),
        `not shown as revoked, with why and Restore: ${revoked.slice(0, 1500)}`,
      );
      const mint = await b.post("/settings/tokens?for=ada%2Fada-helper", {
        action: "create",
        name: "after-revoke",
        expires: "30",
        repositories: "all",
        "perm-metadata": "read",
      });
      expect(
        mint.status !== 200 || !/id="new-token"/.test(mint.html),
        "a revoked agent got a token",
      );
      v = await audit(
        `${page}?confirm=restore&login=ada%2Fada-helper`,
        (await b.get(`${page}?confirm=restore&login=ada%2Fada-helper`)).html,
      );
      expect(v.length === 0, v.join("\n    "));
      const rs = await b.post(page, {
        action: "restore",
        login: "ada/ada-helper",
      });
      expect(
        rs.status === 200 && shownToken(rs.html) !== undefined,
        `restore shows no new token: ${rs.status} ${rs.location}`,
      );
      expect(
        !row((await b.get(page)).html).includes(">Revoked<"),
        "still revoked after a restore",
      );
      const prof = "/settings/profile";
      const p = await b.post(prof, {
        name: "Ada Lovelace",
        bio: "Steers the e2e agents.",
      });
      expect(
        p.status === 303 && p.location!.includes("done="),
        `profile: ${p.status} ${p.location}`,
      );
      const ph = await b.get(prof);
      expect(
        ph.html.includes('value="Ada Lovelace"') &&
          ph.html.includes("Steers the e2e agents."),
        "the profile wasn't saved",
      );
      v = await audit(prof, ph.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "an org's agents: everyone in it reads what they said on its Agents tab; its owner creates, revokes and restores one in its settings; a member can't; an outsider is told the tab is its members'; axe-clean",
    async () => {
      await guild();
      const page = "/orgs/guild/agents";
      const manage = "/orgs/guild/settings/agents";
      // The Agents tab, beside People and Teams, for members: what guild's agents said, and for its
      // owner, where to manage them.
      const r = await b.get(page);
      expect(
        r.status === 200 && r.html.includes(`href="${manage}"`),
        `${page}: ${r.status}, or no way to manage them`,
      );
      expect(
        (await b.get("/orgs/guild/people")).html.includes(`href="${page}"`),
        "no Agents tab on guild's pages",
      );
      // An org isn't in the agents directory: the global header marks no section current there.
      const [header = ""] = r.html.split("<main");
      expect(
        !header.includes('aria-current="page"'),
        "the global header marks a section current on an org page",
      );
      let v = await audit(page, r.html);
      expect(v.length === 0, v.join("\n    "));
      v = await audit(manage, (await b.get(manage)).html);
      expect(v.length === 0, v.join("\n    "));
      const form = await b.get(`${manage}?new=1`);
      expect(
        form.html.includes('name="login"'),
        "the owner has no new-agent form",
      );
      v = await audit(`${manage}?new=1`, form.html);
      expect(v.length === 0, v.join("\n    "));
      const made = await b.post(manage, {
        action: "create",
        login: "guild-triage",
        name: "Triage",
      });
      expect(
        made.status === 200 &&
          made.html.includes("Token for guild/guild-triage") &&
          shownToken(made.html) !== undefined,
        `create: ${made.status} ${made.location}`,
      );
      const listed = (
        await api<{ login: string; agent_owner?: { login: string } }[]>(
          "GET",
          "/api/v3/orgs/guild/agents",
          { auth: `Bearer ${ada.token}` },
        )
      ).find((x) => x.login === "guild/guild-triage");
      expect(
        listed?.agent_owner?.login === "guild",
        `guild-triage isn't guild's: ${JSON.stringify(listed?.agent_owner)}`,
      );
      const row = (html: string) =>
        html.split("<li").find((l) => l.includes(">guild/guild-triage<")) ?? "";
      expect(
        row((await b.get(manage)).html).includes("Triage"),
        "guild-triage isn't listed",
      );
      const bad = await b.post(manage, {
        action: "create",
        login: "",
        name: "",
      });
      expect(
        bad.status === 200 && bad.html.includes("Give the agent a login"),
        `an empty login: ${bad.status}`,
      );
      expect(
        (
          await b.get(`${manage}?confirm=revoke&login=guild%2Fguild-triage`)
        ).html.includes("Yes, revoke it"),
        "no revoke confirmation",
      );
      const rv = await b.post(manage, {
        action: "revoke",
        login: "guild/guild-triage",
      });
      expect(
        rv.status === 303 && rv.location!.includes("done="),
        `revoke: ${rv.status} ${rv.location}`,
      );
      const revoked = row((await b.get(manage)).html);
      expect(
        revoked.includes(">Revoked<") &&
          revoked.includes("until it's restored") &&
          revoked.includes("confirm=restore"),
        "not shown as revoked, with why and Restore",
      );
      const rs = await b.post(manage, {
        action: "restore",
        login: "guild/guild-triage",
      });
      expect(
        rs.status === 200 && shownToken(rs.html) !== undefined,
        `restore shows no new token: ${rs.status} ${rs.location}`,
      );
      expect(
        !row((await b.get(manage)).html).includes(">Revoked<"),
        "still revoked after a restore",
      );
      // A member reads what guild's agents said, guild-triage among them, and manages none of them.
      // An administrator's restore of a member: at once, with no invitation.
      await api("PUT", "/api/admin/orgs/guild/members/hale", {
        body: { role: "member" },
      });
      const mb = hb;
      const seen = await mb.get(page);
      expect(
        seen.status === 200 && seen.html.includes("guild-triage"),
        `a member can't see guild's agents: ${seen.status}`,
      );
      // The page itself, not the header (whose create menu offers "New agent" to everyone).
      const main = seen.html.split("<main")[1] ?? "";
      expect(
        main !== "" && !main.includes(`href="${manage}`),
        "a member is offered to manage guild's agents",
      );
      expect(
        (await mb.get(manage)).status === 404,
        "a member opens guild's agents' settings",
      );
      const tried = await mb.post(manage, {
        action: "revoke",
        login: "guild/guild-triage",
      });
      expect(
        tried.status === 404,
        `a member's revoke: ${tried.status} ${tried.location ?? ""}`,
      );
      const tried2 = await mb.post(manage, {
        action: "create",
        login: "critic-made",
        name: "",
      });
      expect(tried2.status === 404, `a member's create: ${tried2.status}`);
      expect(
        !(
          await api<{ login: string; revoked?: boolean }[]>(
            "GET",
            "/api/v3/orgs/guild/agents",
            { auth: `Bearer ${ada.token}` },
          )
        ).some(
          (x) =>
            x.login === "critic-made" ||
            (x.login === "guild/guild-triage" && x.revoked === true),
        ),
        "a member changed guild's agents",
      );
      v = await audit(page, seen.html);
      expect(v.length === 0, v.join("\n    "));
      // Which agents aren't running, for someone with none of their own: their own empty list says so,
      // and once they own an organization it opens on that one's, with "Yours" still a tab away.
      const own = await mb.get("/agents/stopped");
      expect(
        own.status === 200 && own.html.includes("No agents yet"),
        `a member's own agents that aren't running: ${own.status} ${own.location ?? ""}`,
      );
      await api("PUT", "/api/admin/orgs/guild/members/hale", {
        body: { role: "owner" },
      });
      const opened = await mb.get("/agents/stopped");
      expect(
        opened.status === 303 &&
          opened.location === "/agents/stopped?org=guild",
        `an owner with no agents of their own: ${opened.status} ${opened.location ?? ""}`,
      );
      const theirs = await mb.get("/agents/stopped?org=guild");
      expect(
        theirs.html.includes("guild-triage") &&
          theirs.html.includes('href="/agents/stopped?mine=1"'),
        "guild's agents that aren't running don't list guild-triage, or lead back to Yours",
      );
      const mine = await mb.get("/agents/stopped?mine=1");
      expect(
        mine.status === 200 && mine.html.includes("No agents yet"),
        `Yours, asked for: ${mine.status} ${mine.location ?? ""}`,
      );
      await api("DELETE", "/api/v3/orgs/guild/members/hale");
      // An outsider: no tab, and told plainly whose page it is.
      const ob = browser();
      await ob.post("/signin", {
        name: AGENT_LOGIN("builder"),
        token: builder.token,
      });
      const out = await ob.get(page);
      expect(
        out.status === 403 &&
          /Only guild(&#39;|')s members see its agents/.test(out.html) &&
          !out.html.includes("guild-triage"),
        `an outsider opens guild's agents: ${out.status}`,
      );
      expect(
        !(await ob.get("/orgs/guild/people")).html.includes(`href="${page}"`),
        "an outsider is shown the Agents tab",
      );
    },
  );

  await check(
    'feeds say "created" for a new ref, never a zero oid',
    async () => {
      for (const path of [
        "/activity",
        "/repos",
        "/acceptance/atlas/activity",
        "/agents/acceptance-agents/builder",
      ]) {
        const r = await b.get(path);
        const text = r.html
          .replace(/<script[\s\S]*?<\/script>/g, "")
          .replace(/<[^>]+>/g, " ");
        expect(
          !/\b0{7,}\b/.test(text),
          `${path} shows a zero oid: ${/.{0,40}\b0{7,}\b.{0,20}/.exec(text)?.[0]}`,
        );
      }
    },
  );

  await check(
    "a public repository's Agents page, at its worst: shown to everyone, several agents whose words name this repository's issues and another's, and a pull request an agent got merged; a stranger reads what a member does",
    async () => {
      const ada$ = { auth: `Bearer ${ada.token}` };
      const repo = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        { ...ada$, body: { name: "lookout", private: false } },
      );
      const R = `/${repo.full_name}`;
      const A = `/api/v3/repos/${repo.full_name}`;
      const agents = [];
      for (const name of ["lookout-a", "lookout-b", "lookout-c"]) {
        const agent = await api<{ login: string; token: string }>(
          "POST",
          "/api/v3/user/agents",
          { ...ada$, body: { name } },
        );
        await api(
          "PUT",
          `${A}/collaborators/${encodeURIComponent(agent.login)}`,
          { ...ada$, body: { permission: "push" } },
        );
        agents.push(agent);
      }
      const [first, second, third] = agents;
      if (first === undefined || second === undefined || third === undefined)
        throw new Error("three agents");
      // A pull request the first agent got merged: "Done today" names who brought it.
      const lw = join(tmp, "lookout");
      const url = `${BASE}/${repo.full_name}.git`.replace(
        "://",
        `://ada:${encodeURIComponent(ada.token)}@`,
      );
      await git(tmp, "init", "-q", "-b", "main", lw);
      writeFileSync(join(lw, "README.md"), "# lookout\n");
      await git(lw, "add", ".");
      await git(lw, "commit", "-qm", "Lookout begins");
      await git(lw, "push", "-q", url, "main");
      await git(lw, "checkout", "-q", "-b", "watch");
      writeFileSync(join(lw, "watch.txt"), "on watch\n");
      await git(lw, "add", ".");
      await git(lw, "commit", "-qm", "Keep watch");
      await git(lw, "push", "-q", url, "watch");
      const pr = await api<{ number: number }>("POST", `${A}/pulls`, {
        auth: `Bearer ${first.token}`,
        body: { title: "Keep watch", head: "watch", base: "main" },
      });
      await api("PUT", `${A}/pulls/${pr.number}/merge`, {
        ...ada$,
        body: {},
      });
      const issue = await api<{ number: number }>("POST", `${A}/issues`, {
        ...ada$,
        body: { title: "Who keeps watch at night" },
      });
      // Another public repository showing what agents say, named in the words too: a status
      // naming one where it's off would be shown to nobody outside.
      const other = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        {
          ...ada$,
          body: { name: "lookout-log", private: false, auto_init: true },
        },
      );
      const note = await api<{ number: number }>(
        "POST",
        `/api/v3/repos/${other.full_name}/issues`,
        { ...ada$, body: { title: "The night's log" } },
      );
      for (const r of [A, `/api/v3/repos/${other.full_name}`])
        await api("PATCH", r, {
          ...ada$,
          body: { public_agent_statuses: true },
        });
      // Each names this repository's issue and pull request, and another repository's, so the
      // names and the words' lookups are all asked for.
      for (const [i, agent] of agents.entries())
        await api("POST", "/api/v3/user/statuses", {
          auth: `Bearer ${agent.token}`,
          body: {
            text: `Watch ${String(i + 1)} is kept. ${repo.full_name}#${String(pr.number)} is merged; next is ${repo.full_name}#${String(issue.number)}, as ${other.full_name}#${String(note.number)} says. @${first.login} began it; @ada/lookout-nobody isn't an agent.`,
            issue: `${repo.full_name}#${String(issue.number)}`,
          },
        });
      const page = `${R}/agents`;
      const member = await b.get(page);
      expect(member.status === 200, `member: ${member.status}`);
      for (const agent of agents)
        expect(
          member.html.includes(`data-agent="${agent.login}"`),
          `${agent.login}'s words aren't on the page`,
        );
      expect(
        member.html.includes("Done today") &&
          member.html.includes("Keep watch"),
        "what an agent got merged isn't on it",
      );
      const stranger = await browser().get(page);
      expect(stranger.status === 200, `stranger: ${stranger.status}`);
      expect(
        stranger.html.includes(`data-agent="${third.login}"`) &&
          stranger.html.includes("Agents can work in your repository too"),
        "a stranger doesn't read the same page",
      );
      // A name opens the agent's own page, for anyone; one githost doesn't have stays words.
      for (const html of [member.html, stranger.html]) {
        for (const agent of agents)
          expect(
            html.includes(`href="/agents/${agent.login}"`),
            `${agent.login}'s name doesn't open its page`,
          );
        expect(
          html.includes("@ada/lookout-nobody") &&
            !html.includes('href="/agents/ada/lookout-nobody"'),
          "a name githost doesn't have is a link",
        );
      }
      const theirs = await browser().get(`/agents/${first.login}`);
      expect(theirs.status === 200, `its page, signed out: ${theirs.status}`);
      const peer = browser();
      await peer.post("/signin", { name: second.login, token: second.token });
      const seen = await peer.get(`/agents/${first.login}`);
      expect(
        seen.status === 200,
        `its page, signed in as one it doesn't answer to: ${seen.status}`,
      );
    },
  );

  await check(
    "signed out: a public repository's pages read, with nothing about the viewer or its people; private reads as missing; writes and people sign in; page views are limited per client",
    async () => {
      const asAda = `Bearer ${ada.token}`;
      await api("POST", "/api/v3/user/repos", {
        auth: asAda,
        body: { name: "plaza", private: false },
      });
      const pw = join(tmp, "plaza");
      const pr = `${BASE}/ada/plaza.git`.replace(
        "://",
        `://ada:${encodeURIComponent(ada.token)}@`,
      );
      await git(tmp, "init", "-q", "-b", "main", pw);
      writeFileSync(join(pw, "README.md"), "# plaza\n\nOpen to all.\n");
      await git(pw, "add", ".");
      await git(pw, "commit", "-qm", "Plaza begins");
      await git(pw, "push", "-q", pr, "main");
      await git(pw, "checkout", "-q", "-b", "feature");
      writeFileSync(join(pw, "notes.txt"), "a note\n");
      await git(pw, "add", ".");
      await git(pw, "commit", "-qm", "Add a note");
      await git(pw, "push", "-q", pr, "feature");
      const oid = (await sh("git", ["rev-parse", "HEAD"], pw)).stdout.trim();
      const issue = await api<{ number: number }>(
        "POST",
        "/api/v3/repos/ada/plaza/issues",
        { auth: asAda, body: { title: "A public question" } },
      );
      await api(
        "POST",
        `/api/v3/repos/ada/plaza/issues/${issue.number}/comments`,
        {
          auth: asAda,
          body: { body: "A public answer" },
        },
      );
      const pull = await api<{ number: number }>(
        "POST",
        "/api/v3/repos/ada/plaza/pulls",
        {
          auth: asAda,
          body: { title: "Add a note", head: "feature", base: "main" },
        },
      );
      const R = "/ada/plaza";
      const reads: PageChecks = [
        [R, ["README.md", "Open to all."]],
        [`${R}/tree?ref=feature`, ["notes.txt"]],
        [`${R}/blob?ref=main&path=README.md`, ["Open to all."]],
        [`${R}/commits?ref=feature`, ["Add a note"]],
        [`${R}/commit/${oid}`, ["Add a note", "Hide whitespace</a>"]],
        [`${R}/branches`, ["feature"]],
        [`${R}/tags`, []],
        [`${R}/activity`, ["ada"]],
        [`${R}/issues`, ["A public question"]],
        [
          `${R}/issues/${issue.number}`,
          ["A public answer", "</a> to comment."],
        ],
        [`${R}/pulls`, ["Add a note"]],
        [`${R}/pull/${pull.number}`, ["Add a note", "</a> to comment."]],
        [
          `${R}/pull/${pull.number}/files`,
          ["notes.txt", "Hide whitespace</a>"],
        ],
        [`${R}/pull/${pull.number}/commits`, ["Add a note"]],
        [
          `${R}/compare?base=main&head=feature`,
          ["notes.txt", "Hide whitespace</a>"],
        ],
        [`${R}/releases`, []],
        [`${R}/actions`, []],
      ];
      const out = browser();
      // What only a viewer has: the session's own links and the repository's people panels.
      const VIEWER = [
        'action="/signin/out"',
        'href="/notifications"',
        "Your role",
        "Everyone with access",
        'href="/ada/plaza/settings"',
        'href="/ada/plaza/people"',
      ];
      for (const [path, texts] of reads) {
        const r = await out.get(path);
        expect(r.status === 200, `${path}: ${r.status} ${r.location ?? ""}`);
        for (const t of texts)
          expect(r.html.includes(t), `${path}: missing "${t}"`);
        for (const t of VIEWER)
          expect(!r.html.includes(t), `${path}: a stranger sees ${t}`);
        // Nothing to submit (every action says sign in instead), and the header offers Sign in; the
        // test host enables no sign-in provider, so nobody can join and there's no "Get started".
        expect(
          !/<form[^>]*method="post"/i.test(r.html),
          `${path}: a stranger is offered a form that posts`,
        );
        expect(
          r.html.includes(`href="/signin?next=${encodeURIComponent(path)}"`) &&
            !r.html.includes("Get started"),
          `${path}: the header doesn't offer Sign in (back here) alone, on an instance nobody can join`,
        );
        // The same page costs a stranger no more than a signed-in reader: the ceiling holds.
        const n = async (cookie: string) =>
          Number(
            (
              await fetch(BASE + path, {
                headers: cookie !== "" ? { cookie } : {},
                redirect: "manual",
              })
            ).headers.get("x-githost-web-subrequests"),
          );
        const [anon, signed] = [await n(""), await n(b.cookie)];
        expect(
          anon <= signed,
          `${path}: ${anon} signed out > ${signed} signed in`,
        );
        await b.get(path);
      }

      // Signed in but outside the repository (reading it only because it's public): its owner on
      // People, not who else has access (githost-product, 2026-12-12); no Access panel on the code page.
      const otto = await principal(adaClaimed.session, {
        kind: "user",
        name: "otto",
      });
      const ob = browser();
      await ob.post("/signin", { name: "otto", token: otto.token });
      const people = await ob.get(`${R}/people`);
      expect(people.status === 200, `outsider on People: ${people.status}`);
      expect(
        people.html.includes(
          "Everyone else here is visible only to users and agents with access.",
        ) && /href="\/ada"/.test(people.html),
        "an outsider's Members page doesn't show the owner and the line",
      );
      const pv = await audit(`${R}/people`, people.html);
      expect(pv.length === 0, pv.join("\n    "));
      const code = await ob.get(R);
      expect(
        code.status === 200 && !code.html.includes("Everyone with access"),
        `an outsider sees the Access panel: ${code.status}`,
      );
      // An outsider holds no role here: "Public" says why they can read, and no role badge says otherwise.
      expect(
        !code.html.includes("Your role") && code.html.includes("Public"),
        "an outsider is shown a role on a public repository",
      );

      // A private repository, and one that doesn't exist, answer a stranger alike.
      const priv = await out.get("/acceptance/atlas/issues");
      const none = await out.get("/acceptance/no-such-repo/issues");
      expect(
        priv.status === 404 && none.status === 404,
        `private ${priv.status} ${priv.location ?? ""}, missing ${none.status} ${none.location ?? ""}`,
      );
      expect(
        !priv.html.includes("atlas"),
        "the 404 names the private repository",
      );
      // The budget's growth check asks every URL again signed in after the worst case: ask these
      // signed in now too, so "before" is the signed-in cost and not the cheaper signed-out one.
      for (const path of [
        "/acceptance/atlas/issues",
        "/acceptance/no-such-repo/issues",
        `${R}/people`,
        R,
      ])
        await b.get(path);

      // A public repository's search reads too, at no more than it costs a signed-in reader; the
      // header's scoped form lands there; a private one reads as missing. Indexing is async: wait
      // signed in, since polling signed out would spend the per-client page-view limit below.
      const found = `${R}/search?q=${encodeURIComponent("Plaza begins")}&type=commits`;
      await until(
        () => b.get(found),
        (r) => r.status === 200 && r.html.includes("Plaza begins"),
        "commit search",
      );
      const hit = await out.get(found);
      expect(
        hit.status === 200 && hit.html.includes("Plaza begins"),
        `${found}, signed out: ${hit.status} ${hit.location ?? ""}`,
      );
      for (const t of VIEWER)
        expect(!hit.html.includes(t), `${found}: a stranger sees ${t}`);
      const sn = async (cookie: string) =>
        Number(
          (
            await fetch(BASE + found, {
              headers: cookie !== "" ? { cookie } : {},
              redirect: "manual",
            })
          ).headers.get("x-githost-web-subrequests"),
        );
      const [sAnon, sSigned] = [await sn(""), await sn(b.cookie)];
      expect(
        sAnon <= sSigned,
        `${found}: ${sAnon} signed out > ${sSigned} signed in`,
      );
      const via = await out.get(
        `/search?q=plaza&repo=${encodeURIComponent("ada/plaza")}`,
      );
      expect(
        via.status === 303 && via.location === `${R}/search?q=plaza`,
        `the header's scoped search: ${via.status} ${via.location ?? ""}`,
      );
      const privSearch = await out.get("/acceptance/atlas/search?q=x");
      expect(
        privSearch.status === 404 && !privSearch.html.includes("atlas"),
        `a private repository's search, signed out: ${privSearch.status} ${privSearch.location ?? ""}`,
      );
      // The budget's signed-in baseline, as above.
      for (const path of [
        found,
        "/acceptance/atlas/search?q=x",
        `/search?q=plaza&repo=${encodeURIComponent("ada/plaza")}`,
      ])
        await b.get(path);

      // People, settings, search across githost, the Overview, notifications and every write ask for sign-in.
      for (const path of [
        `${R}/people`,
        `${R}/settings`,
        "/search?q=plaza",
        `${R}/issues/new`,
        "/notifications",
        "/repos",
        "/new",
      ]) {
        const r = await out.get(path);
        expect(
          r.status === 303 && (r.location ?? "").startsWith("/signin"),
          `${path}: ${r.status} ${r.location ?? ""}`,
        );
        await b.get(path); // the budget's signed-in baseline, as above
      }
      const post = await out.post(`${R}/issues/new`, { title: "spam" });
      expect(
        post.status === 303 && (post.location ?? "").startsWith("/signin"),
        `a stranger's post: ${post.status} ${post.location ?? ""}`,
      );

      // 600 page views a minute per client address (PageLimiter; an IPv6 /64 is one client), then
      // 429. The limiter counts in fixed one-minute windows, so 1,200 views can straddle a boundary
      // unlimited (600 and 600); 1,300 put at least 650 in one window, as long as they take under a
      // minute. A repository that isn't there is charged as any repository's page, and is quick.
      let limited: Response | null = null;
      const began = Date.now();
      let views = 0;
      let refusal = "";
      for (; views < 1300 && limited === null; views++) {
        const res = await fetch(`${BASE}/nobody-here/nothing-here`, {
          headers: {
            "cf-connecting-ip": `2001:db8:1:2::${views.toString(16)}`,
          },
          redirect: "manual",
        });
        const body = await res.text();
        if (res.status === 429) {
          limited = res;
          refusal = body;
        }
      }
      expect(
        limited !== null,
        `${views} views from one /64 in ${Math.round((Date.now() - began) / 1000)} s weren't limited`,
      );
      expect(
        refusal.includes("Signed in, you have a limit of your own"),
        "the 429 page doesn't say signing in gives a limit of one's own",
      );
      expect(
        limited.headers.get("retry-after") === "60",
        `retry-after: ${limited.headers.get("retry-after")}`,
      );
    },
  );

  // ada's agent ada-runs, made on the Agents settings page, which the runners check starts sessions
  // of and the subrequests check reads: made by the first of them that runs.
  const adaRuns = once(async () => {
    const agent = await b.post("/settings/agents", {
      action: "create",
      login: "ada-runs",
      // Chosen as it is made; the effort is left as it is.
      model: "claude-sonnet-5-5",
      effort: "",
    });
    expect(agent.status === 200, `create ada-runs: ${agent.status}`);
  });
  await check(
    "runners and sessions: register a runner (credential once), start an agent on it, its Sessions tab and session page (transcript, acts), stop it, the runner's page, remove it; an org's runners; axe-clean",
    async () => {
      await guild();
      const list = "/settings/runners";
      for (const path of [list, `${list}?new=1`]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: ${r.status}`);
        expect(
          r.html.includes(">Where agents run<"),
          `${path}: no Where agents run in the settings nav`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      const made = await b.post(list, {
        action: "register",
        name: "web box",
        capacity: "2",
      });
      const token = /value="(ghn_[^"]+)"/.exec(made.html)?.[1];
      expect(
        made.status === 200 && token !== undefined,
        `register: ${made.status}, no credential shown`,
      );
      expect(
        made.html.includes("githostd join --host"),
        "register: no command to start the runner",
      );
      expect(
        !made.html.includes(`githostd join --host ${token}`) &&
          !/githostd[^<]*ghn_/.test(made.html),
        "the credential is in the command",
      );
      const id = new RegExp(`href="${list}/([0-9a-f]{16})"`).exec(
        (await b.get(list)).html,
      )?.[1];
      expect(id !== undefined, "the runner isn't listed");
      const runner = (
        method: string,
        path: string,
        body?: object | Uint8Array,
      ) =>
        fetch(`${BASE}/api/runner${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type":
              body instanceof Uint8Array
                ? "application/octet-stream"
                : "application/json",
          },
          body:
            body === undefined
              ? null
              : body instanceof Uint8Array
                ? body
                : JSON.stringify(body),
        }).then(async (r) =>
          r.status === 200
            ? ((await r.json()) as Record<string, unknown>)
            : { status: r.status },
        );

      const ok = (x: Page, what: string) =>
        expect(
          x.status === 303 && x.location!.includes("done="),
          `${what}: ${x.status} ${x.location}`,
        );
      await adaRuns();
      const tab = "/agents/ada/ada-runs?tab=sessions";
      let r = await b.get(tab);
      expect(
        r.status === 200 &&
          r.html.includes("No sessions yet") &&
          r.html.includes("Start a session"),
        `${tab}: ${r.status}`,
      );
      for (const path of [tab, `${tab}&start=1`]) {
        const v = await audit(path, (await b.get(path)).html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      expect(
        (await b.get(`${tab}&start=1`)).html.includes("web box"),
        "the Start form doesn't offer the runner",
      );
      // The line's words are in a span the form's script rewrites as a choice is made.
      const modelLine = (
        /Model:[\s\S]{0,160}?<\/summary>/.exec(
          (await b.get(`${tab}&start=1`)).html,
        )?.[0] ?? "no model line"
      ).replace(/<[^>]+>/g, "");
      expect(
        modelLine.startsWith("Model: Sonnet 5.5, medium effort"),
        `the Start form doesn't say the model chosen for it: ${modelLine}`,
      );
      // A refusal is said beside its field, with what was written kept. Words are a goal; one word with
      // a # is an issue mistyped.
      const bad = await b.post(tab, {
        action: "start",
        where: id,
        goal: "ada/notes#twelve",
        message: "Read the index first.",
        amount: "20",
      });
      expect(
        bad.status === 422 &&
          bad.html.includes("An issue is owner/repo#12") &&
          bad.html.includes("Read the index first.") &&
          bad.html.includes('value="ada/notes#twelve"'),
        `a bad goal: ${bad.status} ${bad.location}`,
      );
      const noAmount = await b.post(tab, {
        action: "start",
        where: id,
        goal: "",
        message: "Read the index first.",
        amount: "lots",
      });
      expect(
        noAmount.status === 422 &&
          noAmount.html.includes("a number of dollars above zero"),
        `no amount: ${noAmount.status}`,
      );
      // A goal in words is a goal: the session starts on it, and its page says it.
      const started = await b.post(tab, {
        action: "start",
        where: id,
        goal: "Find why the index is slow",
        message: "Read the index first.",
        amount: "20",
      });
      const page = started.location?.split("?")[0] ?? "";
      expect(
        started.status === 303 &&
          /^\/agents\/ada\/ada-runs\/sessions\/[0-9a-f]{20}$/.test(page),
        `start: ${started.status} ${started.location}`,
      );
      const sid = page.split("/").at(-1)!;
      // A link that encodes the login's slash serves the same page.
      const enc = await b.get(`/agents/ada%2Fada-runs/sessions/${sid}`);
      expect(
        enc.status === 200 && enc.html.includes("Starting"),
        `the encoded session URL: ${enc.status}`,
      );
      r = await b.get(page);
      expect(
        r.status === 200 && r.html.includes("Starting"),
        `${page} while starting: ${r.status}`,
      );
      expect(
        /<q[^>]*>Find why the index is slow<\/q>/.test(r.html),
        `${page} doesn't say its goal in words`,
      );
      const job = (await runner("POST", "/jobs/take", { wait: 0 })).job as {
        id: string;
      } | null;
      expect(job !== null, "the runner got no start job");
      await runner("POST", `/jobs/${job.id}/ack`, {
        ok: true,
        native_id: "n-1",
        workdir: "/tmp/ada-runs",
      });
      const t = new Date().toISOString();
      const lines = [
        {
          type: "user",
          timestamp: t,
          message: { role: "user", content: "Read the index first." },
        },
        {
          type: "assistant",
          timestamp: t,
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Reading the index." },
              {
                type: "tool_use",
                id: "tu1",
                name: "Bash",
                input: { command: "ls docs" },
              },
            ],
          },
        },
        {
          type: "user",
          timestamp: t,
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "tu1", content: "index.md" },
            ],
          },
        },
      ];
      await runner(
        "PUT",
        `/sessions/${sid}/transcript?offset=0`,
        new TextEncoder().encode(
          lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
        ),
      );
      r = await b.get(page);
      expect(
        r.status === 200 &&
          r.html.includes("Running") &&
          r.html.includes("Reading the index.") &&
          r.html.includes("ls docs"),
        `${page}: the transcript isn't on the page`,
      );
      let v = await audit(page, r.html);
      expect(v.length === 0, `${page}: ${v.join("\n    ")}`);
      r = await b.get(tab);
      expect(
        r.html.includes("Read the index first.") &&
          r.html.includes("web box") &&
          r.html.includes("Renew"),
        `${tab}: the running session isn't listed`,
      );
      for (const path of [`${tab}&confirm=renew`, `${tab}&goal=1`]) {
        const c = await b.get(path);
        v = await audit(path, c.html);
        expect(
          c.status === 200 && v.length === 0,
          `${path}: ${c.status} ${v.join("\n    ")}`,
        );
      }
      const agents = await b.get("/agents/tree");
      // Who started whom (AgentTreeList), running: no state word, only "working" for a screen reader (or,
      // still coming up, "starting"); any other state is said in words.
      const runsRow =
        /<a class="at-name[^"]*" href="\/agents\/ada\/ada-runs"[\s\S]*?<\/p>/.exec(
          agents.html,
        )?.[0] ?? "";
      expect(
        />working<\/span>|class="at-state"[^>]*>starting</.test(runsRow),
        `the Agents list doesn't show ada-runs running: ${runsRow.slice(0, 300)}`,
      );
      // Fund it: the start gave it a budget of $20 (the form's spend), and funding adds to it; the
      // card and the Sessions tab say so, and the fund form is axe-clean.
      const funded = await b.post(tab, { action: "fund", amount: "5" });
      expect(
        funded.status === 303 && (funded.location ?? "").includes("done="),
        `fund: ${funded.status} ${funded.location}`,
      );
      r = await b.get(tab);
      expect(
        // The header's spend against its budget (AgentHeader), and the Sessions tab's ledger.
        /\$0\.00<\/span><span[^>]*> of \$25\.00/.test(r.html) &&
          r.html.includes('id="ledger-h"'),
        "the funded budget doesn't show",
      );
      v = await audit(`${tab}&fund=1`, (await b.get(`${tab}&fund=1`)).html);
      expect(v.length === 0, `${tab}&fund=1: ${v.join("\n    ")}`);
      // End session is one press, and ends the session alone: it lands on the agent's page with a
      // flash that says so, and the agent isn't stopped (no panel; githost#146).
      const home = tab.slice(0, tab.indexOf("?"));
      const pressed = await b.post(tab, { action: "stop", session: sid });
      expect(
        pressed.status === 303 &&
          (pressed.location ?? "").startsWith(`${home}?done=`),
        `stop: ${pressed.status} ${pressed.location}`,
      );
      r = await b.get(pressed.location ?? home);
      expect(
        r.html.includes("Its session is ending") &&
          r.html.includes("isn&#39;t stopped") &&
          !r.html.includes('id="halt-h"'),
        `${home}: the page doesn't say what Stop did`,
      );
      v = await audit(home, r.html);
      expect(v.length === 0, `${home}: ${v.join("\n    ")}`);
      const stop = (await runner("POST", "/jobs/take", { wait: 0 })).job as {
        id: string;
      } | null;
      expect(stop !== null, "the runner got no stop job");
      await runner("POST", `/jobs/${stop.id}/ack`, { ok: true, kept: [] });
      // The runner's answer ends the session from the runner's queue, after its ack answers.
      r = await until(
        () => b.get(tab),
        (page) => page.html.includes("Stopped by ada"),
        `${tab}: who stopped the session`,
      );
      // Its session ended, and it can be stopped: Stop… asks why first.
      r = await b.get(home);
      expect(
        !r.html.includes('id="halt-h"') && r.html.includes("Stop…"),
        `${home}: the agent whose session ended offers no Stop…`,
      );
      v = await audit(
        `${home}?confirm=stop`,
        (await b.get(`${home}?confirm=stop`)).html,
      );
      expect(v.length === 0, `${home}?confirm=stop: ${v.join("\n    ")}`);
      // Stopped, its page says by whom and why, with Start it again beside it, which lifts the stop
      // and nothing else; then it's as it was.
      const suspended = await b.post(home, {
        action: "suspend",
        why: "a web check",
      });
      expect(
        suspended.status === 303 && suspended.location === home,
        `suspend: ${suspended.status} ${suspended.location}`,
      );
      r = await b.get(home);
      expect(
        r.html.includes('id="halt-h"') &&
          r.html.includes("Stopped") &&
          r.html.includes("a web check") &&
          r.html.includes('value="again"') &&
          r.html.includes("Start it again"),
        `${home}: the stopped agent's page doesn't say so, with Start it again`,
      );
      v = await audit(home, r.html);
      expect(v.length === 0, `${home} (stopped): ${v.join("\n    ")}`);
      const lifted = await b.post(home, { action: "again" });
      expect(
        lifted.status === 303 && (lifted.location ?? "").includes("done="),
        `lift: ${lifted.status} ${lifted.location}`,
      );
      expect(
        !(await b.get(home)).html.includes('id="halt-h"'),
        `${home}: still stopped after Start it again`,
      );

      const one = `${list}/${id}`;
      for (const path of [one, `${one}?confirm=remove`]) {
        const p = await b.get(path);
        v = await audit(path, p.html);
        expect(
          p.status === 200 && v.length === 0,
          `${path}: ${p.status} ${v.join("\n    ")}`,
        );
      }
      expect(
        (await b.get(one)).html.includes("Recent jobs"),
        `${one}: no jobs`,
      );
      ok(
        await b.post(one, { action: "remove", id, name: "web box" }),
        "remove the runner",
      );
      // Gone from the live list, and said under Removed, by whom.
      const after = (await b.get(list)).html;
      const removedAt = after.indexOf('id="removed-h"');
      expect(
        removedAt > 0 &&
          !after.slice(0, removedAt).includes("web box") &&
          /web box[\s\S]*?Removed by /.test(after.slice(removedAt)),
        "the removed runner is still listed, or isn't said under Removed",
      );

      const org = "/orgs/guild/settings/runners";
      r = await b.get(org);
      expect(
        r.status === 200 && r.html.includes(">Runners<"),
        `${org}: ${r.status}`,
      );
      v = await audit(org, r.html);
      expect(v.length === 0, `${org}: ${v.join("\n    ")}`);
      const om = await b.post(org, {
        action: "register",
        name: "guild box",
        capacity: "1",
      });
      expect(
        om.status === 200 && om.html.includes("ghn_"),
        `${org} register: ${om.status}`,
      );
      const oid = new RegExp(`href="${org}/([0-9a-f]{16})"`).exec(
        (await b.get(org)).html,
      )?.[1];
      expect(oid !== undefined, "guild's runner isn't listed");
      expect(
        (await b.get(`${org}/${oid}`)).status === 200,
        "guild's runner page",
      );
      expect(
        (await b.get("/orgs/guild/settings")).html.includes(`href="${org}"`),
        "guild's settings don't link its runners",
      );
    },
  );

  // What agents spent on a repository's issues (program #389), at its worst case: the Project's island
  // (components/spend/Spent.astro) and the issue's (IssueSpent.astro) read the Repo's rows, ask
  // auth once per owner of the agents that spent, and name the agents, so two owners' agents spend on
  // one issue: ada's own, and one of an organization she owns, so she reads both budgets. Each starts
  // a session on its owner's runner with the issue as its goal and reports usage on that session's
  // token, as githostd's plugin does; auth tells the issue's Repo. Its own runners and agents: the
  // check above removes its runner.
  await check(
    "what the agents spent: two owners' agents report usage on an issue, and the Project's and the issue's islands show it",
    async () => {
      // The issue's repository is neither owner's: the Repo asks whether each agent reads there as
      // its grant stands, with no seal, and an organization's agent on its own organization's
      // repository is refused there (apps/repo/src/repo/can.ts canNow, `owned`), so its spend is
      // counted as not said.
      const repo = "acceptance/ledger";
      await api("POST", "/acceptance/repos", {
        body: { name: "ledger", writers: [], readers: [] },
      });
      await api("POST", "/api/orgs", {
        body: { login: "tally", owners: ["ada"] },
      });
      const issue = await api<Issue>("POST", `/api/v3/repos/${repo}/issues`, {
        body: { title: "Reconcile the ledger" },
      });
      /** `name`, an agent of `owner` (ada's, or tally's), spends `usd` on the issue. */
      const spend = async (
        owner: "/api/v3/user" | "/api/v3/orgs/tally",
        name: string,
        usd: number,
      ): Promise<void> => {
        const runner = await api<{ id: string; token: string }>(
          "POST",
          `${owner}/runners`,
          { body: { name: `${name} box`, capacity: 1 } },
        );
        const made = await api<{ login: string; token: string }>(
          "POST",
          `${owner}/agents`,
          { body: { name } },
        );
        // ada's own agent is granted at once; tally's is invited, and ada answers for it as the
        // organization's owner.
        const agent = encodeURIComponent(made.login);
        const invitation = await api<{ id: number } | null>(
          "PUT",
          `/api/v3/repos/${repo}/collaborators/${agent}`,
          { body: { permission: "pull" } },
        );
        if (invitation !== null)
          await api(
            "PATCH",
            `/api/v3/users/${agent}/repository_invitations/${invitation.id}`,
          );
        const started = await api<{ id: string }>(
          "POST",
          `/api/v3/users/${agent}/sessions`,
          {
            body: {
              runner: runner.id,
              goal: { repo, number: issue.number },
            },
          },
        );
        // The runner hears of the session once its job is queued, after the start answers.
        const { token } = await until(
          () =>
            api<{ token: string }>(
              "POST",
              `/api/runner/sessions/${started.id}/token`,
              { auth: `Bearer ${runner.token}` },
            ),
          (t) => t.token !== "",
          `${made.login}'s session token`,
        );
        await api("POST", `/api/v3/user/sessions/${started.id}/usage`, {
          auth: `Bearer ${token}`,
          body: {
            turns: [
              {
                turn: "t1",
                state: "idle",
                at: new Date().toISOString(),
                // Opus 5.5's output is $20 a million tokens.
                usage: [
                  {
                    model: "claude-opus-5-5",
                    requests: 1,
                    output_tokens: Math.round(usd * 50_000),
                  },
                ],
              },
            ],
          },
        });
      };
      await spend("/api/v3/user", "tally-ada", 1.25);
      await spend("/api/v3/orgs/tally", "clerk", 2.5);
      /** The island `name`'s URL, as page `path` asks for it. */
      const islandOf = async (path: string, name: string): Promise<string> => {
        const page = await b.get(path);
        expect(page.status === 200, `${path}: ${page.status}`);
        return must(
          new RegExp(`fetch\\("(/_server-islands/${name}\\?[^"]+)"`).exec(
            page.html,
          )?.[1],
          `${path}'s ${name} island`,
        );
      };
      // auth tells the Repo from its queue, after the report answers.
      const spentAt = await islandOf(`/${repo}/projects/board`, "Spent");
      const spent = await until(
        () => b.get(spentAt),
        (r) => r.status === 200 && shows(r.html, "$3.75"),
        "the Project's Spent island",
      );
      expect(
        shows(spent.html, "Reconcile the ledger") &&
          shows(spent.html, "and 1 other") &&
          !shows(spent.html, "of what you can see"),
        "Spent doesn't show both owners' agents on the issue",
      );
      const side = await b.get(
        await islandOf(`/${repo}/issues/${issue.number}`, "IssueSpent"),
      );
      expect(
        side.status === 200 &&
          shows(side.html, "Spent on this") &&
          ["$3.75", "$2.50", "$1.25", "tally-ada", "clerk"].every((t) =>
            shows(side.html, t),
          ) &&
          !shows(side.html, "not shown"),
        `IssueSpent: ${side.status}, doesn't show both agents' shares`,
      );
    },
  );

  // GitHub's Projects v2 on the web (program projects/design/projects-ux/VIEWS.md), read-only: an
  // org's Project with drafts and issues from two of its repositories, some with a Status, a board
  // view beside its first table view; more drafts in one column than a cell's first page, so Load
  // more is the page's worst case (its cell's page beside the Grid). A person's Project too.
  await check(
    "projects v2: an org's Project as a table and a board, a filter mistake named, Load more, each axe-clean and in budget",
    async () => {
      const routes = pageRoutes(join(root, "apps/web/src/pages"));
      const inBudget = (path: string, got: Page): void => {
        const file = must(
          routes.match(path) ?? undefined,
          `the page for ${path}`,
        );
        const ceiling = must(CEILINGS[file], `${file}'s ceiling`);
        expect(
          got.calls <= ceiling,
          `${path}: ${got.calls} subrequests > ${ceiling}`,
        );
      };
      const gql = async <T>(query: string): Promise<T> => {
        const r = await api<{ data: T | null; errors?: { message: string }[] }>(
          "POST",
          "/api/graphql",
          { body: { query } },
        );
        expect(
          r.errors === undefined && r.data !== null,
          `graphql: ${JSON.stringify(r.errors)}`,
        );
        return r.data;
      };
      await api("POST", "/api/orgs", {
        body: { login: "pj-org", owners: ["ada"] },
      });
      for (const name of ["plans", "site"])
        await api("POST", "/api/v3/orgs/pj-org/repos", {
          body: { name, private: true },
        });
      const issue = await api<Issue>(
        "POST",
        "/api/v3/repos/pj-org/plans/issues",
        { body: { title: "Ship the importer" } },
      );
      const other = await api<Issue>(
        "POST",
        "/api/v3/repos/pj-org/site/issues",
        {
          body: { title: "Redo the landing page" },
        },
      );
      const { organization } = await gql<{ organization: { id: string } }>(
        'query{organization(login:"pj-org"){id}}',
      );
      const made = await gql<{
        createProjectV2: { projectV2: { number: number } };
      }>(
        `mutation{createProjectV2(input:{ownerId:${JSON.stringify(organization.id)},title:"Roadmap 2027"}){projectV2{number}}}`,
      );
      const n = made.createProjectV2.projectV2.number;
      const rest = `/api/v3/orgs/pj-org/projectsV2/${n}`;
      const fields = await api<
        {
          id: number;
          name: string;
          options?: { id: string; name: { raw: string } }[];
        }[]
      >("GET", `${rest}/fields`);
      const status = must(
        fields.find((f) => f.name === "Status"),
        "the Status field",
      );
      const option = (name: string): string =>
        must(
          status.options?.find((o) => o.name.raw === name),
          `the ${name} option`,
        ).id;
      const item = async (body: object, path = "items"): Promise<number> =>
        (await api<{ id: number }>("POST", `${rest}/${path}`, { body })).id;
      const setStatus = (id: number, name: string) =>
        api("PATCH", `${rest}/items/${id}`, {
          body: { fields: [{ id: status.id, value: option(name) }] },
        });
      const shipped = await item({
        type: "Issue",
        owner: "pj-org",
        repo: "plans",
        number: issue.number,
      });
      const landing = await item({
        type: "Issue",
        owner: "pj-org",
        repo: "site",
        number: other.number,
      });
      const sketch = await item({ title: "Sketch the onboarding" }, "drafts");
      const review = await item({ title: "Review the pricing copy" }, "drafts");
      await setStatus(shipped, "In Progress");
      await setStatus(landing, "Todo");
      await setStatus(sketch, "Todo");
      await setStatus(review, "Done");
      // A cell's first page is 25: these 27 leave No Status with more.
      for (let i = 0; i < 27; i++)
        await item(
          { title: `Loose idea ${String(i).padStart(2, "0")}` },
          "drafts",
        );
      const board = await api<{ number: number }>("POST", `${rest}/views`, {
        body: { name: "Board", layout: "board" },
      });
      const base = `/orgs/pj-org/projects/${n}`;
      const first = await b.get(base);
      expect(
        first.status === 302 && first.location === `${base}/views/1`,
        `${base}: ${first.status} ${first.location}`,
      );
      inBudget(base, first);
      const titles = [
        "Ship the importer",
        "Redo the landing page",
        "Sketch the onboarding",
        "Review the pricing copy",
      ];
      const table = await b.get(`${base}/views/1`);
      expect(table.status === 200, `the table: ${table.status}`);
      for (const t of titles)
        expect(shows(table.html, t), `the table doesn't show ${t}`);
      expect(
        /<table[\s\S]*Roadmap 2027|Roadmap 2027[\s\S]*<table/.test(table.html),
        "no table, or no title",
      );
      // Two repositories: each row names its own.
      expect(
        shows(table.html, "pj-org/plans #"),
        "a row doesn't name its repository",
      );
      expect(
        !shows(table.html, "Unsaved changes"),
        "the saved view is marked unsaved",
      );
      inBudget(`${base}/views/1`, table);
      let v = await audit(`${base}/views/1`, table.html);
      expect(v.length === 0, v.join("\n    "));
      // Add item from repository: a repository's issues to check, at its most (the repository and them).
      const adding = await b.get(
        `${base}/views/1/add?repo=pj-org%2Fsite&state=all`,
      );
      expect(
        adding.status === 200 && shows(adding.html, "Add selected items"),
        `${base}/views/1/add: ${adding.status}`,
      );
      inBudget(`${base}/views/1/add`, adding);
      v = await audit(`${base}/views/1/add`, adding.html);
      expect(v.length === 0, v.join("\n    "));
      // A heading's menu: sort by it, move it, hide it, each a link to the view with that change.
      const headings = (html: string): string[] =>
        [...html.matchAll(/class="hm-name"[^>]*>([^<]*)</g)].map(
          (m) => m[1] ?? "",
        );
      const choice = (
        html: string,
        heading: string,
        label: string,
      ): string | undefined => {
        const from = html.indexOf(`aria-label="${heading}`);
        const menu = html.slice(from, html.indexOf("</ul>", from));
        const link = new RegExp(
          `<a href="([^"]*)"[^>]*>(?:<svg(?:(?!</a>)[\\s\\S])*</svg>)?${label}`,
        ).exec(menu);
        return link?.[1]?.replace(/&amp;/g, "&");
      };
      const chosen = async (
        html: string,
        heading: string,
        label: string,
      ): Promise<Page> => {
        const to = must(
          choice(html, heading, label),
          `${label} in ${heading}'s menu`,
        );
        const got = await b.get(to);
        expect(got.status === 200, `${to}: ${got.status}`);
        inBudget(to, got);
        return got;
      };
      expect(
        headings(table.html).join() === "Title,Assignees,Status" &&
          choice(table.html, "Title", "Hide field") === undefined &&
          choice(table.html, "Title", "Move right") === undefined &&
          choice(table.html, "Status", "Move right") === undefined,
        `the table's headings: ${headings(table.html).join()}`,
      );
      const leftward = await chosen(table.html, "Status", "Move left");
      expect(
        headings(leftward.html).join() === "Title,Status,Assignees" &&
          shows(leftward.html, "Unsaved changes") &&
          !shows(
            (await chosen(leftward.html, "Status", "Move right")).html,
            "Unsaved changes",
          ),
        "Move left doesn't move the column, or moving it back leaves a change",
      );
      const hid = await chosen(leftward.html, "Status", "Hide field");
      expect(
        headings(hid.html).join() === "Title,Assignees",
        "Hide field doesn't hide it",
      );
      const down = await chosen(table.html, "Title", "Sort descending");
      expect(
        shows(down.html, 'aria-sort="descending"') &&
          down.html.indexOf("Ship the importer") <
            down.html.indexOf("Review the pricing copy") &&
          !shows(
            (await chosen(down.html, "Title", "Sort descending")).html,
            "Unsaved changes",
          ),
        "Sort descending doesn't sort, or choosing it again doesn't put the order back",
      );
      v = await audit(`${base}/views/1`, down.html);
      expect(v.length === 0, v.join("\n    "));
      // A pull request that names an issue shows on the issue's row, and who's asked to review it on its own.
      const S = "/api/v3/repos/pj-org/site";
      const { commit } = await api<{ commit: { sha: string } }>(
        "PUT",
        `${S}/contents/README.md`,
        { body: { message: "Start", content: btoa("# site\n") } },
      );
      await api("POST", `${S}/git/refs`, {
        body: { ref: "refs/heads/landing", sha: commit.sha },
      });
      await api("PUT", `${S}/contents/landing.md`, {
        body: {
          message: "Draw it",
          content: btoa("New\n"),
          branch: "landing",
        },
      });
      const drawn = await api<Pull>("POST", `${S}/pulls`, {
        body: {
          title: "Draw the landing page",
          head: "landing",
          base: "main",
          body: `Closes #${other.number}`,
        },
      });
      const asLinked = await item({
        type: "PullRequest",
        owner: "pj-org",
        repo: "site",
        number: drawn.number,
      });
      const lena = await principal(adaClaimed.session, {
        kind: "user",
        name: "pj-lena",
      });
      await grant("pj-org/site", lena, "push", ada);
      await api("POST", `${S}/pulls/${drawn.number}/requested_reviewers`, {
        body: { reviewers: ["pj-lena"] },
      });
      const fieldId = (name: string): number =>
        must(
          fields.find((f) => f.name === name),
          `the ${name} field`,
        ).id;
      // The site's two only: the loose ideas fill a cell's first page.
      const withBoth = `filter=repo%3Apj-org%2Fsite&fields=${fieldId("Title")},${fieldId("Linked pull requests")},${fieldId("Reviewers")}`;
      const linkTo = `href="/pj-org/site/pull/${drawn.number}" title="Draw the landing page"`;
      // Told through each Repo's queue: under load that's seconds, so up to 45 s, then what's missing.
      let linked = await b.get(`${base}/views/1?${withBoth}`);
      for (
        let t = Date.now();
        !(
          shows(linked.html, linkTo) && shows(linked.html, "Review requested")
        ) && Date.now() - t < 45_000;
        linked = await b.get(`${base}/views/1?${withBoth}`)
      )
        await new Promise((done) => setTimeout(done, 500));
      const landingRow = linked.html.slice(
        linked.html.indexOf("Redo the landing page"),
      );
      expect(
        shows(linked.html, linkTo) && shows(linked.html, "Review requested"),
        `the table's linked pull request (${shows(linked.html, linkTo)}) or reviewer (${shows(linked.html, "Review requested")}); headings ${JSON.stringify(headings(linked.html))}; the issue's row: ${landingRow
          .slice(0, landingRow.indexOf("</tr>"))
          .replace(/<svg[\s\S]*?<\/svg>/g, "")
          .slice(0, 900)}`,
      );
      inBudget(`${base}/views/1`, linked);
      v = await audit(`${base}/views/1`, linked.html);
      expect(v.length === 0, v.join("\n    "));
      const onCards = await b.get(`${base}/views/${board.number}?${withBoth}`);
      expect(
        shows(onCards.html, linkTo) && shows(onCards.html, "Review requested"),
        "the board's cards don't show them when the view does",
      );
      v = await audit(`${base}/views/${board.number}`, onCards.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        !shows((await b.get(`${base}/views/${board.number}`)).html, linkTo),
        "a card shows a field its view doesn't",
      );
      await api("DELETE", `${rest}/items/${asLinked}`);
      const boardPath = `${base}/views/${board.number}`;
      const shown = await b.get(boardPath);
      expect(shown.status === 200, `the board: ${shown.status}`);
      for (const t of titles)
        expect(shows(shown.html, t), `the board doesn't show ${t}`);
      const heads = [
        ...shown.html.matchAll(/class="pj-col-name"[^>]*>([^<]*)</g),
      ].map((m) => m[1]);
      expect(
        JSON.stringify(heads) ===
          JSON.stringify(["No Status", "Todo", "In Progress", "Done"]),
        `the board's columns: ${JSON.stringify(heads)}`,
      );
      expect(shows(shown.html, 'aria-current="page"'), "no current view tab");
      inBudget(boardPath, shown);
      v = await audit(boardPath, shown.html);
      expect(v.length === 0, v.join("\n    "));
      // A column's menu: its limit, its option's details, hiding it and showing it again.
      const column = async (fields: Record<string, string>): Promise<Page> => {
        const sent = await b.post(boardPath, {
          field: String(status.id),
          ...fields,
        });
        expect(
          sent.status === 303 && (sent.location ?? "").startsWith(boardPath),
          `a column's write: ${sent.status} ${sent.location}`,
        );
        return b.get(sent.location ?? "");
      };
      const setColumn = (name: string, fields: Record<string, string>) =>
        column({ op: "view-column", key: option(name), name, ...fields });
      const limited = await setColumn("Todo", { limit: "1" });
      expect(
        shows(limited.html, "“Todo” has a limit of 1.") &&
          shows(limited.html, ", over its limit of 1"),
        "a column over its limit doesn't say so",
      );
      expect(
        shows(
          (await setColumn("Todo", { limit: "0" })).html,
          "a limit is a whole",
        ),
        "a limit of 0 is taken",
      );
      const noDone = await setColumn("Done", { hidden: "1" });
      expect(
        !new RegExp('class="pj-col-name"[^>]*>Done<').test(noDone.html) &&
          shows(noDone.html, "Show the column “Done”") &&
          shows(noDone.html, "over its limit of 1"),
        "a hidden column isn't in the hidden ones, or the other's limit went",
      );
      v = await audit(boardPath, noDone.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        /class="pj-col-name"[^>]*>Done</.test(
          (await setColumn("Done", { hidden: "0" })).html,
        ),
        "Show doesn't bring the column back",
      );
      const renamed = await column({
        op: "view-option",
        key: option("Done"),
        name: "Finished",
        color: "PINK",
        description: "Out of our hands",
      });
      expect(
        /class="pj-col-name"[^>]*>Finished</.test(renamed.html) &&
          shows(renamed.html, "Out of our hands") &&
          shows(renamed.html, "Review the pricing copy"),
        "a column's details weren't saved, or its card left it",
      );
      await column({
        op: "view-option",
        key: option("Done"),
        name: "Done",
        color: "PURPLE",
        description: "",
      });
      await setColumn("Todo", { limit: "" });
      // Load more: the cell's next page, after its first.
      const more = must(
        /href="([^"]*more=[^"]*)"/.exec(shown.html)?.[1],
        "the board's Load more",
      ).replace(/&amp;/g, "&");
      const loaded = await b.get(more);
      expect(loaded.status === 200, `Load more: ${loaded.status}`);
      expect(
        shows(loaded.html, "Loose idea 26") &&
          shows(loaded.html, "Loose idea 00"),
        "Load more doesn't append the cell's next page to its first",
      );
      expect(
        !/href="[^"]*more=/.test(loaded.html),
        "a Load more past the column's end",
      );
      inBudget(more, loaded);
      v = await audit(more, loaded.html);
      expect(v.length === 0, v.join("\n    "));
      // A filter mistake: named under the box, the rest applied, never a blank page.
      const badPath = `${base}/views/1?${new URLSearchParams({ filter: "foo:bar importer" }).toString()}`;
      const bad = await b.get(badPath);
      expect(bad.status === 200, `a bad filter: ${bad.status}`);
      expect(
        shows(bad.html, "foo:bar") && shows(bad.html, "was left out"),
        "the filter's mistake isn't named",
      );
      expect(
        shows(bad.html, "Ship the importer"),
        "the rest of the filter didn't apply",
      );
      expect(
        !shows(bad.html, "Sketch the onboarding"),
        "the filter's words didn't apply",
      );
      expect(
        shows(bad.html, "Unsaved changes") &&
          new RegExp(`href="${base}/views/1"[^>]*>Discard`).test(bad.html),
        "no Unsaved changes, or no Discard",
      );
      inBudget(badPath, bad);
      v = await audit(badPath, bad.html);
      expect(v.length === 0, v.join("\n    "));
      // Swimlanes by Repository, from the address: the column heads drawn once, across the top,
      // and each cell's list named for its column and its lane.
      const repoField = must(
        fields.find((f) => f.name === "Repository"),
        "the Repository field",
      );
      const lanesPath = `${boardPath}?group=${repoField.id}`;
      const lanes = await b.get(lanesPath);
      expect(
        lanes.status === 200 && lanes.html.includes('class="pj-lane"'),
        `swimlanes: ${lanes.status}`,
      );
      const laneHeads = [
        ...lanes.html.matchAll(/class="pj-col-name"[^>]*>([^<]*)</g),
      ].map((m) => m[1]);
      expect(
        JSON.stringify(laneHeads) ===
          JSON.stringify(["No Status", "Todo", "In Progress", "Done"]),
        `the lanes' column heads, once: ${JSON.stringify(laneHeads)}`,
      );
      expect(
        shows(lanes.html, "pj-org/plans") && shows(lanes.html, "pj-org/site"),
        "no lane per repository",
      );
      v = await audit(lanesPath, lanes.html);
      expect(v.length === 0, v.join("\n    "));
      // Writes (VIEWS.md "Writes"), as forms with no JavaScript: each posts to the view and
      // redirects (303) to it, the outcome in its address, drawn from a fresh read.
      expect(
        shown.html.includes("data-pj-board") &&
          shows(
            shown.html,
            "Move, archive or delete “Sketch the onboarding”",
          ) &&
          shows(shown.html, "Add item"),
        "a writer's board has no Move menu, drag or Add item",
      );
      /** A card's `expect` as the page drew it. */
      const expectOf = (html: string, id: number): string =>
        must(
          new RegExp(`data-item="${id}"[^>]*data-expect="(\\d+)"`).exec(
            html,
          )?.[1],
          `item ${id}'s expect`,
        );
      /** Which column an item's card is drawn in, by the column heads before it. */
      const columnOf = (html: string, title: string): string => {
        const at = html.indexOf(`>${title}<`);
        const heads = [...html.matchAll(/class="pj-col-name"[^>]*>([^<]*)</g)];
        return heads.filter((m) => m.index < at).at(-1)?.[1] ?? "";
      };
      const before = (html: string, a: string, b2: string): boolean =>
        html.indexOf(`>${a}<`) < html.indexOf(`>${b2}<`);
      /** A write, its redirect, and the page it lands on; each in its page's budget. */
      const write = async (
        fields: Record<string, string>,
      ): Promise<{ to: string; html: string }> => {
        const r = await b.post(boardPath, fields);
        expect(
          r.status === 303 &&
            r.location !== null &&
            r.location.startsWith(boardPath),
          `${fields.op}: ${r.status} ${r.location}`,
        );
        inBudget(boardPath, r);
        const to = must(r.location, "the write's redirect");
        const landed = await b.get(to);
        expect(landed.status === 200, `${to}: ${landed.status}`);
        inBudget(to, landed);
        return { to, html: landed.html };
      };
      const stale = expectOf(shown.html, sketch);
      expect(
        columnOf(shown.html, "Sketch the onboarding") === "Todo" &&
          before(shown.html, "Redo the landing page", "Sketch the onboarding"),
        "Todo isn't landing, then sketch, to start with",
      );
      // Move to top, by the Move menu's form.
      let moved = await write({
        op: "move",
        item: String(sketch),
        expect: stale,
        field: String(status.id),
        after: "",
      });
      expect(
        columnOf(moved.html, "Sketch the onboarding") === "Todo" &&
          before(moved.html, "Sketch the onboarding", "Redo the landing page"),
        "Move to top didn't put it first in Todo",
      );
      expect(
        shows(
          moved.html,
          "Moved “Sketch the onboarding” to the top of Todo.",
        ) && /<button[^>]*>[\s\S]{0,400}Undo<\/button>/.test(moved.html),
        "no outcome with Undo after a move",
      );
      v = await audit(moved.to, moved.html);
      expect(v.length === 0, v.join("\n    "));
      /** The Undo form's fields, as the flash drew them. */
      const undoOf = (html: string): Record<string, string> => {
        const form = must(
          /<form[^>]*class="pj-undo[^"]*"[\s\S]*?<\/form>/.exec(html)?.[0],
          "the Undo form",
        );
        const out: Record<string, string> = {};
        for (const m of form.matchAll(
          /<input type="hidden" name="([^"]+)" value="([^"]*)"/g,
        ))
          out[m[1] ?? ""] = (m[2] ?? "").replace(/&amp;/g, "&");
        return out;
      };
      // Undo puts it back where it was.
      let undone = await write(undoOf(moved.html));
      expect(
        columnOf(undone.html, "Sketch the onboarding") === "Todo" &&
          before(
            undone.html,
            "Redo the landing page",
            "Sketch the onboarding",
          ) &&
          shows(undone.html, "Put “Sketch the onboarding” back in Todo."),
        "Undo didn't put it back after landing",
      );
      // Across columns: Move to Done, then Undo back to Todo.
      moved = await write({
        op: "move",
        item: String(sketch),
        expect: expectOf(undone.html, sketch),
        field: String(status.id),
        to: option("Done"),
      });
      expect(
        columnOf(moved.html, "Sketch the onboarding") === "Done" &&
          shows(moved.html, "Moved “Sketch the onboarding” to Done."),
        "Move to Done didn't move it to Done",
      );
      undone = await write(undoOf(moved.html));
      expect(
        columnOf(undone.html, "Sketch the onboarding") === "Todo",
        "Undo didn't put it back in Todo",
      );
      // A stale expect: someone changed it meanwhile; nothing moves, and it's drawn as it is now.
      const clash = await write({
        op: "move",
        item: String(sketch),
        expect: stale,
        field: String(status.id),
        to: option("In Progress"),
      });
      expect(
        shows(clash.html, "Someone changed this meanwhile.") &&
          shows(
            clash.html,
            "“Sketch the onboarding” wasn&#39;t moved. Its Status is Todo now.",
          ) &&
          columnOf(clash.html, "Sketch the onboarding") === "Todo",
        "a stale expect wasn't a conflict that left the item as it is",
      );
      v = await audit(clash.to, clash.html);
      expect(v.length === 0, v.join("\n    "));
      // op=set: a value by its field, with one expect.
      const set = await write({
        op: "set",
        item: String(sketch),
        expect: expectOf(clash.html, sketch),
        [`value:${status.id}`]: option("In Progress"),
      });
      expect(
        columnOf(set.html, "Sketch the onboarding") === "In Progress" &&
          shows(
            set.html,
            "Set Status to In Progress on “Sketch the onboarding”.",
          ),
        "op=set didn't set Status",
      );
      // The roadmap: a Target date drawn on the view's roadmap, and moved by the dates popover's
      // post (op=set with the date field's value), each in budget and axe-clean.
      const target = await api<{ id: number }>("POST", `${rest}/fields`, {
        body: { name: "Target", data_type: "date" },
      });
      await api("PATCH", `${rest}/items/${sketch}`, {
        body: { fields: [{ id: target.id, value: "2027-01-15" }] },
      });
      // A field of the Project's own: its heading's menu opens its Field settings and its deleting,
      // asked first there; Status has settings but can't go, as its page says.
      const withTarget = await b.get(
        `${base}/views/1?${new URLSearchParams({ fields: `${String(status.id)},${String(target.id)}` }).toString()}`,
      );
      const targetPage = `${base}/settings/fields/${String(target.id)}`;
      expect(
        choice(withTarget.html, "Target", "Field settings") === targetPage &&
          choice(withTarget.html, "Target", "Delete field…") ===
            `${targetPage}?confirm=delete#delete` &&
          choice(withTarget.html, "Status", "Field settings") ===
            `${base}/settings/fields/${String(status.id)}` &&
          choice(withTarget.html, "Status", "Delete field…") === undefined &&
          choice(withTarget.html, "Title", "Field settings") === undefined,
        `a field's settings from its heading: ${String(choice(withTarget.html, "Target", "Field settings"))}`,
      );
      const roadPath = `${boardPath}?${new URLSearchParams({ layout: "roadmap", target: String(target.id), at: "2027-01-01" }).toString()}`;
      const road = await b.get(roadPath);
      expect(
        road.status === 200 &&
          /class="[^"]*rm-bar[^"]*"[^>]*data-item="\d+"/.test(road.html) &&
          shows(road.html, "Sketch the onboarding") &&
          shows(road.html, "Set dates: Sketch the onboarding") === false,
        `the roadmap: ${road.status}`,
      );
      inBudget(roadPath, road);
      v = await audit(roadPath, road.html);
      expect(v.length === 0, v.join("\n    "));
      const redated = await write({
        op: "set",
        item: String(sketch),
        // The popover's own expect: the Target set above moved the item on.
        expect: must(
          new RegExp(
            `name="item" value="${sketch}"[^>]*>\\s*<input[^>]*name="expect" value="(\\d+)"`,
          ).exec(road.html)?.[1],
          "the dates popover's expect",
        ),
        [`value:${target.id}`]: "2027-02-01",
      });
      const dated = await api<{ fields?: unknown }>(
        "GET",
        `${rest}/items/${sketch}?fields=${target.id}`,
      );
      expect(
        shows(redated.html, "Set Target to Feb 1, 2027 on") &&
          JSON.stringify(dated).includes("2027-02-01"),
        `the roadmap's date set didn't take: ${JSON.stringify(dated).slice(0, 300)}`,
      );
      // op=add: a draft by its title, in the column it was added in.
      const added = await write({
        op: "add",
        title: "Write the launch post",
        field: String(status.id),
        v: `${status.id}:${option("Todo")}`,
      });
      expect(
        columnOf(added.html, "Write the launch post") === "Todo" &&
          shows(added.html, "Added “Write the launch post” to Todo."),
        "op=add didn't add a draft to Todo",
      );
      // Lanes by a field a write sets (a single select): a move into another lane sets the lane's
      // value in the same PATCH as the column's, and the Move menu offers each other lane.
      const priority = await api<{
        id: number;
        options: { id: string; name: { raw: string } }[];
      }>("POST", `${rest}/fields`, {
        body: {
          name: "Priority",
          data_type: "single_select",
          single_select_options: [
            { name: "High", color: "RED" },
            { name: "Low", color: "GRAY" },
          ],
        },
      });
      const high = must(
        priority.options.find((o) => o.name.raw === "High"),
        "High",
      ).id;
      const byPriority = `${boardPath}?group=${priority.id}`;
      const addedId = must(
        new URLSearchParams(
          new URL(added.to, BASE).searchParams.get("done") ?? "",
        ).get("item") ?? undefined,
        "the added item",
      );
      const laneAt = (html: string, name: string): number =>
        html.search(new RegExp(`class="pj-hn-name"[^>]*>${name}<`));
      const prioritized = await b.get(byPriority);
      expect(
        prioritized.status === 200 &&
          /Move to another Priority[\s\S]*?>High</.test(prioritized.html),
        "lanes by Priority offer no Move to another Priority",
      );
      inBudget(byPriority, prioritized);
      const laneMove = await b.post(byPriority, {
        op: "move",
        item: addedId,
        field: String(status.id),
        to: option("Done"),
        laneField: String(priority.id),
        lane: high,
      });
      inBudget(byPriority, laneMove);
      const laned = await b.get(
        must(laneMove.location ?? undefined, "the lane move's redirect"),
      );
      expect(
        shows(
          laned.html,
          "Moved “Write the launch post” to Done and set Priority to High.",
        ) &&
          laneAt(laned.html, "High") <
            laned.html.indexOf(">Write the launch post<") &&
          laneAt(laned.html, "Low") >
            laned.html.indexOf(">Write the launch post<"),
        "a move into the High lane didn't set Priority with Status",
      );
      v = await audit(byPriority, prioritized.html);
      expect(v.length === 0, v.join("\n    "));
      // Back where the rest of the check expects it: Todo, and no Priority.
      await write({
        op: "move",
        item: addedId,
        v: `${priority.id}:none`,
        field: String(status.id),
        to: option("Todo"),
      });
      // The table: a row's Move menu, its Status as a select that posts op=set, Add item.
      const writable = await b.get(`${base}/views/1`);
      expect(
        new RegExp(
          `<select name="value:${status.id}"[^>]*aria-label="Status of “Sketch the onboarding”"`,
        ).test(writable.html) &&
          shows(
            writable.html,
            "Move, archive or delete “Sketch the onboarding”",
          ) &&
          shows(writable.html, "Add item"),
        "a writer's table has no Status select, Move menu or Add item",
      );
      v = await audit(`${base}/views/1`, writable.html);
      expect(v.length === 0, v.join("\n    "));
      // A reader sees no Move menu, drag or Add item: critic, no member of pj-org, once the Project
      // is public.
      const node = await gql<{ organization: { projectV2: { id: string } } }>(
        `query{organization(login:"pj-org"){projectV2(number:${n}){id}}}`,
      );
      await gql(
        `mutation{updateProjectV2(input:{projectId:${JSON.stringify(node.organization.projectV2.id)},public:true}){projectV2{id}}}`,
      );
      const reader = browser();
      await reader.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const read = await reader.get(boardPath);
      expect(read.status === 200, `a reader's board: ${read.status}`);
      expect(
        !read.html.includes("data-pj-board") &&
          !shows(read.html, "Move, archive or delete “") &&
          !shows(read.html, "Add item") &&
          !read.html.includes('name="op"'),
        "a reader sees move controls",
      );
      inBudget(boardPath, read);
      const refusedPost = await reader.post(boardPath, {
        op: "move",
        item: String(sketch),
        field: String(status.id),
        to: option("Done"),
      });
      expect(
        refusedPost.status === 303 &&
          columnOf((await b.get(boardPath)).html, "Sketch the onboarding") ===
            "In Progress",
        `a reader's move went through: ${refusedPost.status} ${refusedPost.location}`,
      );
      inBudget(boardPath, refusedPost);
      {
        // Archiving: two rows checked in the table go in one write, Undo brings both back; Archived
        // items lists and finds them, and a Restore there puts one back. A reader only reads it.
        const table = `${base}/views/1`;
        const archivePath = `${base}/archive`;
        const pair: [string, string][] = [
          ["item", String(sketch)],
          ["item", String(review)],
        ];
        const two = await b.post(table, [["op", "archive"], ...pair]);
        inBudget(table, two);
        const gone = await b.get(
          must(two.location ?? undefined, "the archive's redirect"),
        );
        expect(
          shows(gone.html, "Archived 2 items.") &&
            !shows(gone.html, "Sketch the onboarding") &&
            !shows(gone.html, "Review the pricing copy"),
          "two items archived from the table are still in it, or it doesn't say so",
        );
        expect(
          [...gone.html.matchAll(/name="op" value="restore"/g)].length === 1 &&
            gone.html.includes(`name="item" value="${sketch}"`) &&
            gone.html.includes(`name="item" value="${review}"`),
          "an archive's outcome has no Undo for both items",
        );
        const kept = await b.get(archivePath);
        expect(kept.status === 200, `${archivePath}: ${kept.status}`);
        inBudget(archivePath, kept);
        expect(
          shows(kept.html, "2 archived items") &&
            shows(kept.html, "Sketch the onboarding") &&
            shows(kept.html, "Review the pricing copy"),
          "Archived items doesn't list the two",
        );
        v = await audit(archivePath, kept.html);
        expect(v.length === 0, v.join("\n    "));
        const found = await b.get(`${archivePath}?query=PRICING`);
        expect(
          shows(found.html, "1 archived item matching “PRICING”") &&
            !shows(found.html, "Sketch the onboarding"),
          "the archive's search doesn't find by title",
        );
        const readArchive = await reader.get(archivePath);
        expect(
          readArchive.status === 200 &&
            shows(readArchive.html, "Review the pricing copy") &&
            !readArchive.html.includes('name="only"') &&
            !/<input[^>]*data-pick/.test(readArchive.html),
          "a reader can't read the archive, or is offered a Restore",
        );
        const readerRestores = await reader.post(archivePath, {
          only: String(review),
        });
        expect(
          must(
            readerRestores.location ?? undefined,
            "a reader's redirect",
          ).includes("failed=") &&
            shows((await b.get(archivePath)).html, "2 archived items"),
          "a reader brought an item back",
        );
        const one = await b.post(`${archivePath}?query=pricing`, {
          only: String(review),
        });
        inBudget(archivePath, one);
        const after = await b.get(
          must(one.location ?? undefined, "the restore's redirect"),
        );
        expect(
          shows(after.html, "Restored “Review the pricing copy”.") &&
            shows(after.html, "No archived items match this search"),
          "a Restore doesn't say what came back, on the same search",
        );
        // Undo still brings back the one left, and says the one it changed.
        const undone = await b.post(table, [["op", "restore"], ...pair]);
        const back = await b.get(
          must(undone.location ?? undefined, "Undo's redirect"),
        );
        expect(
          shows(back.html, "Restored “Sketch the onboarding”.") &&
            shows(back.html, "Review the pricing copy"),
          "Undo didn't bring the items back",
        );
        const none = await b.get(archivePath);
        expect(
          shows(none.html, "Nothing is archived"),
          "an empty archive doesn't say so",
        );
      }
      {
        // Delete from project: an issue stays in its repository, and the page says where; a draft is
        // gone, from the table or from Archived items. A reader deletes nothing.
        const table = `${base}/views/1`;
        const archivePath = `${base}/archive`;
        const wrong = await api<Issue>(
          "POST",
          "/api/v3/repos/pj-org/site/issues",
          {
            body: { title: "Added by mistake" },
          },
        );
        const added = await item({
          type: "Issue",
          owner: "pj-org",
          repo: "site",
          number: wrong.number,
        });
        const stray = await item({ title: "A stray thought" }, "drafts");
        const asking = await b.get(
          `${table}?filter=${encodeURIComponent("mistake")}`,
        );
        expect(
          shows(asking.html, "The issue stays in pj-org/site, as it is."),
          "deleting an issue doesn't say it stays",
        );
        await reader.post(table, { op: "delete", item: String(added) });
        const sent = await b.post(table, { op: "delete", item: String(added) });
        inBudget(table, sent);
        const left = await b.get(
          must(sent.location ?? undefined, "a delete's redirect"),
        );
        expect(
          shows(
            left.html,
            "Deleted “Added by mistake” from this project. The issue is still in pj-org/site.",
          ),
          "a reader deleted it first, or the outcome doesn't say what stayed",
        );
        expect(
          (
            await api<Issue>(
              "GET",
              `/api/v3/repos/pj-org/site/issues/${wrong.number}`,
            )
          ).state === "open",
          "deleting an item touched its issue",
        );
        await b.post(table, [
          ["op", "archive"],
          ["item", String(stray)],
        ]);
        const kept = await b.get(archivePath);
        expect(
          shows(kept.html, "A draft is only in this project"),
          "deleting a draft doesn't say it's lost",
        );
        v = await audit(archivePath, kept.html);
        expect(v.length === 0, v.join("\n    "));
        const dropped = await b.post(archivePath, {
          op: "delete",
          item: String(stray),
        });
        inBudget(archivePath, dropped);
        const bare = await b.get(
          must(dropped.location ?? undefined, "its redirect"),
        );
        expect(
          shows(bare.html, "Deleted the draft “A stray thought”.") &&
            shows(bare.html, "Nothing is archived"),
          "a draft deleted from Archived items is still there, or it isn't said",
        );
        const again = await b.post(archivePath, {
          op: "delete",
          item: String(stray),
        });
        expect(
          (again.location ?? "").includes("failed="),
          "deleting what's gone says it was deleted",
        );
      }
      // Dragging, in a real browser (the platform's Chrome at $PROGRAM_BROWSER; skipped without):
      // by keyboard (Space, →, Space) and by pointer, each one write that lands where it was dropped.
      const programBrowser = envOr("PROGRAM_BROWSER", "");
      if (programBrowser === "")
        console.log(
          "  SKIP dragging in a real browser: $PROGRAM_BROWSER is not set",
        );
      else {
        const { chromium } = createRequire(join(root, "package.json"))(
          "playwright-core",
        ) as typeof Playwright;
        const chrome = await chromium.connectOverCDP(programBrowser);
        try {
          const ctx = await chrome.newContext({
            viewport: { width: 1440, height: 900 },
            reducedMotion: "reduce",
          });
          await ctx.addCookies([
            {
              name: "githost_session",
              value: b.cookie.replace(/^githost_session=/, ""),
              url: BASE,
            },
          ]);
          const page = await ctx.newPage();
          await page.goto(BASE + boardPath, { waitUntil: "load" });
          const card = (title: string) =>
            page.locator("[data-pj-item]", { hasText: title });
          const flashSays = async (text: string) => {
            await page
              .locator("[data-pj-flash] .flash", { hasText: text })
              .waitFor({ timeout: 10_000 });
          };
          // Keyboard: Space on its title lifts it, → takes it to In Progress, Space drops it.
          await card("Write the launch post").locator(".pj-card-t").focus();
          await page.keyboard.press("Space");
          await page
            .locator("[data-pj-item].is-lifted")
            .waitFor({ timeout: 5_000 });
          await page.waitForFunction(
            () =>
              document
                .getElementById("pj-live")
                ?.textContent?.includes("Picked up") === true,
            null,
            { timeout: 5_000 },
          );
          await page.keyboard.press("ArrowRight");
          await page.keyboard.press("Space");
          await flashSays(
            "Moved “Write the launch post” to the top of In Progress",
          );
          expect(
            columnOf((await b.get(boardPath)).html, "Write the launch post") ===
              "In Progress",
            "a keyboard drop didn't move it to In Progress",
          );
          expect(
            await page.evaluate(
              () =>
                document.activeElement
                  ?.closest("[data-pj-item]")
                  ?.textContent?.includes("Write the launch post") === true,
            ),
            "focus didn't stay on the card a keyboard drag moved",
          );
          // Pointer: press, move past 4px, over Done's column, release.
          const from = must(
            (await card("Write the launch post").boundingBox()) ?? undefined,
            "the card's box",
          );
          const done = must(
            (await page
              .locator(".pj-col", {
                has: page.locator(".pj-col-name", { hasText: /^Done$/ }),
              })
              .boundingBox()) ?? undefined,
            "Done's box",
          );
          await page.mouse.move(from.x + 20, from.y + from.height / 2);
          await page.mouse.down();
          await page.mouse.move(from.x + 30, from.y + from.height / 2, {
            steps: 2,
          });
          await page.mouse.move(
            done.x + done.width / 2,
            done.y + done.height - 20,
            { steps: 12 },
          );
          await page.mouse.up();
          await flashSays("Moved “Write the launch post” to Done");
          expect(
            columnOf((await b.get(boardPath)).html, "Write the launch post") ===
              "Done",
            "a pointer drop didn't move it to Done",
          );
          // Undo, in place.
          await page
            .locator("[data-pj-flash] button", { hasText: "Undo" })
            .click();
          await flashSays("Put “Write the launch post” back in In Progress");
          await ctx.close();
        } finally {
          await chrome.close();
        }
      }
      expect(
        (await b.get(`${base}/views/99`)).status === 404,
        "a view that isn't there",
      );
      expect(
        (await b.get("/orgs/pj-org/projects/99")).status === 404,
        "a Project that isn't there",
      );
      expect(
        (await b.get(`/users/pj-org/projects/${n}`)).status === 404,
        "an org's Project under /users",
      );
      // A person's Project: no items yet.
      const { viewer } = await gql<{ viewer: { id: string } }>(
        "query{viewer{id}}",
      );
      const mine = await gql<{
        createProjectV2: { projectV2: { id: string; number: number } };
      }>(
        `mutation{createProjectV2(input:{ownerId:${JSON.stringify(viewer.id)},title:"Reading list"}){projectV2{id number}}}`,
      );
      const home = `/users/ada/projects/${mine.createProjectV2.projectV2.number}`;
      const to = await b.get(home);
      expect(
        to.status === 302 && to.location === `${home}/views/1`,
        `${home}: ${to.status} ${to.location}`,
      );
      inBudget(home, to);
      const empty = await b.get(`${home}/views/1`);
      // Empty, its owner still sees the table, to add to.
      expect(
        empty.status === 200 && shows(empty.html, "Add item"),
        `${home}/views/1: ${empty.status}`,
      );
      inBudget(`${home}/views/1`, empty);
      v = await audit(`${home}/views/1`, empty.html);
      expect(v.length === 0, v.join("\n    "));
      // With no repository named, the page offers the viewer's recent ones.
      const choose = await b.get(`${home}/views/1/add`);
      expect(choose.status === 200, `${home}/views/1/add: ${choose.status}`);
      inBudget(`${home}/views/1/add`, choose);
      // Its archive, with an item in it: the directory's number and one page of items, as an org's.
      const projectId = JSON.stringify(mine.createProjectV2.projectV2.id);
      const draft = await gql<{
        addProjectV2DraftIssue: { projectItem: { id: string } };
      }>(
        `mutation{addProjectV2DraftIssue(input:{projectId:${projectId},title:"Finish the field guide"}){projectItem{id}}}`,
      );
      await gql(
        `mutation{archiveProjectV2Item(input:{projectId:${projectId},itemId:${JSON.stringify(draft.addProjectV2DraftIssue.projectItem.id)}}){item{id}}}`,
      );
      const archived = await b.get(`${home}/archive`);
      expect(
        archived.status === 200 &&
          shows(archived.html, "Finish the field guide"),
        `${home}/archive: ${archived.status}`,
      );
      inBudget(`${home}/archive`, archived);
      v = await audit(`${home}/archive`, archived.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  // A Project's settings and item panel (GitHub's): the settings page saves the name, description
  // and README, makes it public, closes and reopens it, and deletes it once its name is typed; a
  // draft opens in the view's panel, is edited there, and converts to an issue that keeps its place.
  // Each page in budget and axe-clean; a person's Project's routes too.
  await check(
    "projects v2: settings save, close and delete; a draft opened, edited and converted in the item panel",
    async () => {
      const routes = pageRoutes(join(root, "apps/web/src/pages"));
      const inBudget = (path: string, got: Page): void => {
        const file = must(
          routes.match(path) ?? undefined,
          `the page for ${path}`,
        );
        const ceiling = must(CEILINGS[file], `${file}'s ceiling`);
        expect(
          got.calls <= ceiling,
          `${path}: ${got.calls} subrequests > ${ceiling}`,
        );
      };
      const gql = async <T>(query: string): Promise<T> => {
        const r = await api<{ data: T | null; errors?: { message: string }[] }>(
          "POST",
          "/api/graphql",
          { body: { query } },
        );
        expect(
          r.errors === undefined && r.data !== null,
          `graphql: ${JSON.stringify(r.errors)}`,
        );
        return r.data;
      };
      await api("POST", "/api/orgs", {
        body: { login: "pt-tools", owners: ["ada"] },
      });
      await api("POST", "/api/v3/orgs/pt-tools/repos", {
        body: { name: "work", private: true },
      });
      const issue = await api<Issue>(
        "POST",
        "/api/v3/repos/pt-tools/work/issues",
        { body: { title: "Wire the importer" } },
      );
      const { organization } = await gql<{ organization: { id: string } }>(
        'query{organization(login:"pt-tools"){id}}',
      );
      const made = await gql<{
        createProjectV2: { projectV2: { number: number } };
      }>(
        `mutation{createProjectV2(input:{ownerId:${JSON.stringify(organization.id)},title:"Tools"}){projectV2{number}}}`,
      );
      const n = made.createProjectV2.projectV2.number;
      const rest = `/api/v3/orgs/pt-tools/projectsV2/${n}`;
      const issueItem = (
        await api<{ id: number }>("POST", `${rest}/items`, {
          body: {
            type: "Issue",
            owner: "pt-tools",
            repo: "work",
            number: issue.number,
          },
        })
      ).id;
      const draft = (
        await api<{ id: number }>("POST", `${rest}/drafts`, {
          body: { title: "Sketch the panel", body: "First notes." },
        })
      ).id;
      const base = `/orgs/pt-tools/projects/${n}`;

      // Settings.
      const here = `${base}/settings`;
      const page = await b.get(here);
      expect(
        page.status === 200 &&
          shows(page.html, "Project name") &&
          shows(page.html, "Danger zone"),
        `${here}: ${page.status}`,
      );
      inBudget(here, page);
      let v = await audit(here, page.html);
      expect(v.length === 0, v.join("\n    "));
      const post = async (fields: Record<string, string>): Promise<string> => {
        const r = await b.post(here, fields);
        expect(
          r.status === 303 && r.location !== null,
          `${fields.action}: ${r.status} ${r.location}`,
        );
        inBudget(here, r);
        return must(r.location, "the redirect");
      };
      let to = await post({
        action: "about",
        title: "Tools 2027",
        short_description: "What we build next.",
      });
      let landed = await b.get(to);
      expect(
        shows(landed.html, "Saved.") &&
          landed.html.includes('value="Tools 2027"'),
        "the name wasn't saved",
      );
      to = await post({ action: "readme", readme: "# Tools\n\nAsk ada." });
      landed = await b.get(to);
      expect(shows(landed.html, "Ask ada."), "the README wasn't saved");
      // A refused save gives back what was typed: a name of spaces, then a README written over another's.
      const kept = await b.post(here, {
        action: "about",
        title: "  ",
        short_description: "A description worth keeping.",
      });
      expect(
        kept.status === 422 &&
          kept.html.includes('value="A description worth keeping."'),
        `a refused name lost the description: ${kept.status}`,
      );
      inBudget(here, kept);
      // An old tab sends what it was given and this person left alone: it puts back nobody's change.
      to = await post({
        action: "about",
        title: "Tools",
        title_was: "Tools",
        short_description: "What we build next. And why.",
        short_description_was: "As it was then.",
      });
      landed = await b.get(to);
      expect(
        landed.html.includes('value="Tools 2027"') &&
          landed.html.includes('value="What we build next. And why."'),
        "an old tab's save put back a name since changed, or lost its own change",
      );
      const over = await b.post(here, {
        action: "readme",
        readme: "# Mine, long in the writing",
        readme_was: "# Tools, as it was",
      });
      expect(
        over.status === 409 &&
          shows(over.html, "# Mine, long in the writing") &&
          shows(over.html, "Ask ada."),
        `a README written over another's: ${over.status}, or it isn't both there`,
      );
      inBudget(here, over);
      v = await audit(here, over.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        !shows((await b.get(here)).html, "# Mine, long in the writing"),
        "the README was replaced without asking",
      );
      to = await post({ action: "state", closed: "true" });
      landed = await b.get(to);
      expect(
        shows(landed.html, "Tools 2027 is closed.") &&
          shows(landed.html, "Reopen this Project"),
        "not closed",
      );
      v = await audit(to, landed.html);
      expect(v.length === 0, v.join("\n    "));
      await post({ action: "state", closed: "false" });
      to = await post({ action: "visibility", public: "true" });
      landed = await b.get(to);
      expect(
        shows(landed.html, "Tools 2027 is now public."),
        "not made public",
      );
      to = await post({ action: "template", template: "true" });
      landed = await b.get(to);
      expect(
        shows(landed.html, "Tools 2027 is marked as a template") &&
          shows(landed.html, "Stop using as a template"),
        "not made a template",
      );
      const view = await b.get(`${base}/views/1`);
      expect(
        shows(view.html, "What we build next."),
        "the description isn't under the title",
      );
      expect(
        view.html.includes("<h2>Tools</h2>") && shows(view.html, "Ask ada."),
        "the README isn't on the Project's page",
      );

      // Manage access: what members get, someone given a role, changed and removed.
      const accessAt = `${here}/access`;
      const give = async (fields: Record<string, string>): Promise<string> => {
        const r = await b.post(accessAt, fields);
        expect(r.status === 303, `${fields.action}: ${r.status}`);
        inBudget(accessAt, r);
        return (
          await b.get(must(r.location ?? undefined, "the access redirect"))
        ).html;
      };
      const ac = await b.get(accessAt);
      expect(
        ac.status === 200 &&
          shows(ac.html, "Base role") &&
          shows(ac.html, "ada"),
        `${accessAt}: ${ac.status}`,
      );
      inBudget(accessAt, ac);
      v = await audit(accessAt, ac.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        shows(await give({ action: "base", role: "read" }), "can read it"),
        "the base role wasn't set",
      );
      expect(
        shows(
          await give({
            action: "add",
            login: "no-such-login-pt",
            role: "write",
          }),
          "no user or agent no-such-login-pt",
        ),
        "an unknown login wasn't named",
      );
      expect(
        shows(
          await give({ action: "add", login: "ada", role: "write" }),
          "ada has the Write role here.",
        ),
        "a role wasn't changed",
      );
      const asks = `${accessAt}?confirm=remove&login=ada`;
      v = await audit(asks, (await b.get(asks)).html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        shows(
          await give({ action: "remove", login: "ada" }),
          "No user or agent has a role of their own here.",
        ),
        "a role wasn't taken away",
      );

      // The item panel: a draft's title opens it.
      const paneAt = `${base}/views/1?pane=issue&itemId=${draft}`;
      expect(
        view.html.includes(`pane=issue&amp;itemId=${draft}`),
        "a draft's title doesn't open the panel",
      );
      const pane = await b.get(paneAt);
      expect(
        pane.status === 200 &&
          pane.html.includes("data-pj-pane") &&
          shows(pane.html, "First notes."),
        `the panel: ${pane.status}`,
      );
      inBudget(paneAt, pane);
      v = await audit(paneAt, pane.html);
      expect(v.length === 0, v.join("\n    "));
      // An issue's title opens it in the panel too, as on GitHub, and the panel links out to its page.
      const issuePage = `/pt-tools/work/issues/${String(issue.number)}`;
      expect(
        view.html.includes(`pane=issue&amp;itemId=${String(issueItem)}`) &&
          !view.html.includes(`href="${issuePage}"`),
        "an issue's title doesn't open the panel",
      );
      const issuePaneAt = `${base}/views/1?pane=issue&itemId=${String(issueItem)}`;
      const issuePane = await b.get(issuePaneAt);
      expect(
        issuePane.status === 200 &&
          shows(issuePane.html, "Wire the importer") &&
          issuePane.html.includes(`href="${issuePage}"`),
        `the issue's panel: ${issuePane.status}`,
      );
      inBudget(issuePaneAt, issuePane);
      const itemAt = `${base}/items/${draft}`;
      const edit = await b.post(itemAt, {
        op: "draft",
        back: paneAt,
        title: "Sketch the item panel",
        body: "Notes, **edited**.",
      });
      expect(
        edit.status === 303 &&
          (edit.location ?? "").startsWith(`${base}/views/1?`),
        `the draft's edit: ${edit.status} ${edit.location}`,
      );
      inBudget(itemAt, edit);
      landed = await b.get(
        must(edit.location ?? undefined, "the edit's redirect"),
      );
      expect(
        shows(landed.html, "Sketch the item panel") &&
          shows(landed.html, "Notes, **edited**."),
        "the draft wasn't edited",
      );
      const converted = await b.post(itemAt, {
        op: "convert",
        back: paneAt,
        title: "Sketch the item panel",
        body: "Notes, **edited**.",
        repo: "pt-tools/work",
      });
      expect(converted.status === 303, `convert: ${converted.status}`);
      inBudget(itemAt, converted);
      landed = await b.get(
        must(converted.location ?? undefined, "the convert's redirect"),
      );
      expect(
        shows(landed.html, "Converted to an issue as pt-tools/work#"),
        `not converted: ${converted.location}`,
      );
      expect(
        landed.html.includes("<strong>edited</strong>"),
        "the issue's Markdown isn't formatted in the panel",
      );
      inBudget(paneAt, landed);
      const issues = await api<{ title: string }[]>(
        "GET",
        "/api/v3/repos/pt-tools/work/issues",
      );
      expect(
        issues.some((i) => i.title === "Sketch the item panel"),
        "the issue wasn't opened",
      );
      const bad = await b.post(itemAt, {
        op: "convert",
        back: paneAt,
        repo: "pt-tools/work",
      });
      expect(
        bad.status === 422 && shows(bad.html, "Not done."),
        `an issue converted again: ${bad.status}`,
      );
      inBudget(itemAt, bad);
      // Someone typing in the draft as it was converted: their words come back beside the issue.
      const late = await b.post(itemAt, {
        op: "draft",
        back: paneAt,
        title: "Sketch the item panel",
        body: "Typed as it was converted.",
        was: "0",
        expect: "1",
      });
      expect(
        late.status === 409 &&
          shows(late.html, "converted this draft to an issue") &&
          shows(late.html, "Typed as it was converted."),
        `typing in a draft that's an issue now: ${late.status}`,
      );
      inBudget(itemAt, late);
      const away = await b.get(itemAt);
      expect(away.status === 302, `GET ${itemAt}: ${away.status}`);
      inBudget(itemAt, away);

      // Workflows: GitHub's built-ins, closed and merged on; one turned on with its Status.
      const flows = `${base}/workflows`;
      const fp = await b.get(flows);
      expect(
        fp.status === 200 &&
          shows(fp.html, "Item added to project") &&
          shows(fp.html, "Pull request merged"),
        `${flows}: ${fp.status}`,
      );
      inBudget(flows, fp);
      v = await audit(flows, fp.html);
      expect(v.length === 0, v.join("\n    "));
      const todoId = must(
        /<option value="([^"]+)"[^>]*>Todo</.exec(fp.html)?.[1],
        "the Todo option",
      );
      const on = await b.post(flows, {
        workflow: "1",
        option: todoId,
        enabled: "on",
      });
      expect(on.status === 303, `turning a workflow on: ${on.status}`);
      inBudget(flows, on);
      landed = await b.get(
        must(on.location ?? undefined, "the workflow's redirect"),
      );
      expect(
        shows(landed.html, "Item added to project is on and sets Todo."),
        "the workflow wasn't turned on, said with the Status it sets",
      );
      const added = (
        await api<{ id: number }>("POST", `${rest}/drafts`, {
          body: { title: "Added later" },
        })
      ).id;
      // An item reads with its Title alone unless its fields are named.
      const status = must(
        (
          await api<{ id: number; name: string }[]>("GET", `${rest}/fields`)
        ).find((f) => f.name === "Status"),
        "the Status field",
      );
      const flowed = await api<{ fields: { name: string; value: unknown }[] }>(
        "GET",
        `${rest}/items/${added}?fields=${status.id}`,
      );
      expect(
        JSON.stringify(flowed).includes("Todo"),
        `Item added didn't set Todo: ${JSON.stringify(flowed).slice(0, 300)}`,
      );

      // Auto-archive, and auto-add from a repository: set, refused, changed, deleted.
      const flow = async (fields: Record<string, string>): Promise<string> => {
        const r = await b.post(flows, fields);
        expect(r.status === 303, `${fields.op}: ${r.status}`);
        inBudget(flows, r);
        return (
          await b.get(must(r.location ?? undefined, "the workflow's redirect"))
        ).html;
      };
      let flowPage = await flow({
        op: "archive",
        filter: "nosuch:thing",
        enabled: "on",
      });
      expect(
        shows(flowPage, "Not done.") &&
          flowPage.includes('value="nosuch:thing"'),
        "a filter that doesn't apply was taken, or lost",
      );
      flowPage = await flow({
        op: "archive",
        filter: "is:closed updated:<@today-4w",
        enabled: "on",
      });
      expect(
        shows(flowPage, "Auto-archive items is on.") &&
          flowPage.includes("@today-4w"),
        "auto-archive wasn't turned on",
      );
      flowPage = await flow({
        op: "add-new",
        repo: "pt-tools/nowhere",
        filter: "is:pr draft",
      });
      expect(
        shows(flowPage, "no repository pt-tools/nowhere") &&
          flowPage.includes('value="pt-tools/nowhere"') &&
          flowPage.includes('value="is:pr draft"'),
        "an unknown repository wasn't named, or what was typed is lost",
      );
      flowPage = await flow({
        op: "add-new",
        repo: "pt-tools/work",
        filter: "is:issue auto",
      });
      expect(shows(flowPage, "are added from now on."), "auto-add wasn't made");
      v = await audit(flows, flowPage);
      expect(v.length === 0, v.join("\n    "));
      await api("POST", "/api/v3/repos/pt-tools/work/issues", {
        body: { title: "Auto-added one" },
      });
      let arrived = false;
      for (let i = 0; i < 60 && !arrived; i++) {
        arrived = JSON.stringify(
          await api("GET", `${rest}/items?per_page=100`),
        ).includes("Auto-added one");
        if (!arrived) await new Promise((r) => setTimeout(r, 250));
      }
      expect(arrived, "the issue wasn't added by itself");
      flowPage = await flow({
        op: "add-save",
        number: "1",
        filter: "is:issue",
      });
      expect(
        shows(flowPage, "Auto-add from pt-tools/work is off."),
        "auto-add wasn't turned off",
      );
      flowPage = await flow({ op: "add-delete", number: "1" });
      expect(
        shows(flowPage, "Deleted the workflow.") &&
          !flowPage.includes('id="auto-add-1"'),
        "auto-add wasn't deleted",
      );

      // Insights: the default chart by Status; grouped and filtered from the query; saved, renamed, deleted.
      const charts = `${base}/insights`;
      const ip = await b.get(charts);
      expect(
        ip.status === 200 &&
          shows(ip.html, "Items by Status") &&
          shows(ip.html, "saved yet."),
        `${charts}: ${ip.status}`,
      );
      inBudget(charts, ip);
      v = await audit(charts, ip.html);
      expect(v.length === 0, v.join("\n    "));
      const statusId = must(
        /<option value="(\d+)"[^>]*>Status</.exec(ip.html)?.[1],
        "the Status field",
      );
      const repoField = must(
        /<option value="(\d+)"[^>]*>Repository</.exec(ip.html)?.[1],
        "the Repository field",
      );
      for (const layout of [
        "column",
        "bar",
        "stacked_column",
        "stacked_bar",
        "line",
      ]) {
        const at = `${charts}?layout=${layout}&xField=${statusId}&groupField=${repoField}&sumField=none&filter=`;
        const drawn = await b.get(at);
        expect(
          drawn.status === 200 &&
            shows(drawn.html, "grouped by Repository") &&
            shows(drawn.html, "pt-tools/work"),
          `${at}: ${drawn.status}`,
        );
        inBudget(at, drawn);
        v = await audit(at, drawn.html);
        expect(v.length === 0, v.join("\n    "));
      }
      const undrawable = `${charts}?xField=999999`;
      const fell = await b.get(undrawable);
      expect(
        fell.status === 200 && shows(fell.html, "Items by Status"),
        `${undrawable}: ${fell.status}`,
      );
      inBudget(undrawable, fell);
      const none = await b.get(
        `${charts}?filter=${encodeURIComponent("no-such-words-here")}`,
      );
      expect(
        shows(none.html, "No item matches the filter."),
        "an empty chart doesn't say why",
      );
      const chartPost = async (
        fields: Record<string, string>,
      ): Promise<Page> => {
        const r = await b.post(charts, fields);
        expect(r.status === 303, `${fields.action}: ${r.status}`);
        inBudget(charts, r);
        return b.get(must(r.location ?? undefined, "the chart's redirect"));
      };
      landed = await chartPost({
        action: "new",
        name: "By repository",
        layout: "bar",
        xField: repoField,
      });
      expect(
        shows(landed.html, "Saved By repository.") &&
          !shows(landed.html, "This chart has changes"),
        "the chart wasn't saved",
      );
      landed = await chartPost({
        action: "save",
        chart: "1",
        layout: "stacked_bar",
        xField: statusId,
        groupField: repoField,
      });
      expect(
        shows(landed.html, "Items by Status, grouped by Repository"),
        "the chart's changes weren't saved",
      );
      const emptied = await b.get(
        `${charts}?chart=1&layout=stacked_bar&xField=${statusId}&groupField=${repoField}&sumField=none&filter=`,
      );
      expect(
        !shows(emptied.html, "This chart has changes"),
        "an unchanged chart with no filter reads as changed",
      );
      const narrowed = await b.get(
        `${charts}?chart=1&filter=${encodeURIComponent("is:open")}`,
      );
      expect(
        shows(narrowed.html, "This chart has changes"),
        "a saved chart's new filter doesn't read as a change",
      );
      landed = await chartPost({
        action: "rename",
        chart: "1",
        name: "Where it stands",
      });
      expect(shows(landed.html, "Where it stands"), "the chart wasn't renamed");
      for (const q of ["rename=1", "confirm=delete"]) {
        const at = `${charts}?chart=1&${q}`;
        v = await audit(at, (await b.get(at)).html);
        expect(v.length === 0, v.join("\n    "));
      }
      landed = await chartPost({ action: "delete", chart: "1" });
      expect(
        shows(landed.html, "Deleted the chart.") &&
          !shows(landed.html, "Where it stands"),
        "the chart wasn't deleted",
      );

      // Make a copy: the copy's name, owner and drafts; it lands on the copy, with the views.
      const copyAt = `${base}/copy`;
      const cp = await b.get(copyAt);
      expect(
        cp.status === 200 && cp.html.includes('value="[COPY] Tools 2027"'),
        `${copyAt}: ${cp.status}`,
      );
      inBudget(copyAt, cp);
      v = await audit(copyAt, cp.html);
      expect(v.length === 0, v.join("\n    "));
      const copied = await b.post(copyAt, {
        title: "Tools 2028",
        owner: "pt-tools",
        drafts: "on",
      });
      expect(
        copied.status === 303 &&
          /^\/orgs\/pt-tools\/projects\/\d+$/.test(copied.location ?? ""),
        `the copy: ${copied.status} ${copied.location}`,
      );
      inBudget(copyAt, copied);
      const copyFirst = await b.get(
        must(copied.location ?? undefined, "the copy's address"),
      );
      landed = await b.get(
        must(copyFirst.location ?? undefined, "the copy's first view"),
      );
      expect(
        shows(landed.html, "Tools 2028") && shows(landed.html, "Added later"),
        "the copy has no title or drafts",
      );
      const nobody = await b.post(copyAt, {
        title: "Nowhere",
        owner: "no-such-account-pt",
      });
      landed = await b.get(
        must(nobody.location ?? undefined, "a refused copy's redirect"),
      );
      expect(
        shows(landed.html, "no account no-such-account-pt"),
        "an unknown owner wasn't named",
      );

      // Its fields: one made from a view comes back to it shown; one refused keeps what was typed;
      // each option changed on its own; and deleted once asked.
      const fieldForm = async (
        at: string,
        fields: Record<string, string>,
      ): Promise<Page> => {
        const r = await b.post(at, fields);
        expect(
          r.status === 303 && r.location !== null,
          `${at} ${JSON.stringify(fields)}: ${r.status}`,
        );
        inBudget(at, r);
        return b.get(must(r.location, "the redirect").split("#")[0] ?? "");
      };
      const fresh = `${here}/fields/new`;
      const empty = await b.get(`${fresh}?type=iteration`);
      expect(empty.status === 200, `${fresh}: ${empty.status}`);
      inBudget(fresh, empty);
      v = await audit(fresh, empty.html);
      expect(v.length === 0, v.join("\n    "));
      const noOptions = await b.post(fresh, {
        name: "Priority, please",
        type: "SINGLE_SELECT",
        options: "",
      });
      expect(
        noOptions.status === 422 &&
          noOptions.html.includes('value="Priority, please"') &&
          shows(noOptions.html, "at least one option"),
        `a select without options: ${noOptions.status}`,
      );
      inBudget(fresh, noOptions);
      const inView = await fieldForm(fresh, {
        name: "Due",
        type: "DATE",
        back: `${base}/views/1?fields=1`,
      });
      expect(
        inView.status === 200 && shows(inView.html, "Added Due"),
        "a field made from a view didn't come back to it",
      );
      const made2 = await fieldForm(fresh, {
        name: "Priority",
        type: "SINGLE_SELECT",
        options: "Now\nNext\nLater",
      });
      expect(shows(made2.html, "Added Priority."), "Priority wasn't added");
      const listedFields = await api<{ id: number; name: string }[]>(
        "GET",
        `${rest}/fields`,
      );
      const priority = `${here}/fields/${
        must(
          listedFields.find((f) => f.name === "Priority"),
          "Priority",
        ).id
      }`;
      const fpage = await b.get(priority);
      inBudget(priority, fpage);
      v = await audit(priority, fpage.html);
      expect(v.length === 0, v.join("\n    "));
      const optionAdded = await fieldForm(priority, {
        op: "option-add",
        name: "Someday",
        color: "PURPLE",
        description: "",
      });
      expect(
        shows(optionAdded.html, "Someday") && shows(optionAdded.html, "Later"),
        "adding an option lost another",
      );
      const gone = await b.get(`${priority}?confirm=delete`);
      v = await audit(`${priority}?confirm=delete`, gone.html);
      expect(v.length === 0, v.join("\n    "));
      const after = await fieldForm(priority, { op: "delete" });
      expect(
        shows(after.html, "Deleted the field Priority."),
        "the field wasn't deleted",
      );
      expect(
        (await b.get(priority)).status === 404,
        "a deleted field's page still answers",
      );

      // Delete: refused without the name, done with it.
      to = await post({
        action: "delete",
        verify: "nope",
        expect: "Tools 2027",
      });
      expect(to.includes("confirm=delete"), "a wrong name didn't ask again");
      const asked = await b.get(`${here}?confirm=delete`);
      v = await audit(`${here}?confirm=delete`, asked.html);
      expect(v.length === 0, v.join("\n    "));
      to = await post({
        action: "delete",
        verify: "Tools 2027",
        expect: "Tools 2027",
      });
      expect(to.startsWith("/orgs/pt-tools/projects?"), `after delete: ${to}`);
      const listed = await b.get(to);
      expect(
        listed.status === 200 && shows(listed.html, "Tools 2027 is deleted."),
        `${to}: ${listed.status}, or it doesn't say what was deleted`,
      );
      inBudget("/orgs/pt-tools/projects", listed);
      expect(
        (await b.get(here)).status === 404,
        "the deleted Project's settings still answer",
      );

      // A person's Project: its settings and item routes.
      const { viewer } = await gql<{ viewer: { id: string } }>(
        "query{viewer{id}}",
      );
      const mine = await gql<{
        createProjectV2: { projectV2: { number: number } };
      }>(
        `mutation{createProjectV2(input:{ownerId:${JSON.stringify(viewer.id)},title:"Desk"}){projectV2{number}}}`,
      );
      const home = `/users/ada/projects/${mine.createProjectV2.projectV2.number}`;
      const hw = await b.get(`${home}/workflows`);
      expect(hw.status === 200, `${home}/workflows: ${hw.status}`);
      inBudget(`${home}/workflows`, hw);
      const hi = await b.get(`${home}/insights`);
      expect(hi.status === 200, `${home}/insights: ${hi.status}`);
      inBudget(`${home}/insights`, hi);
      const hc = await b.get(`${home}/copy`);
      expect(hc.status === 200, `${home}/copy: ${hc.status}`);
      inBudget(`${home}/copy`, hc);
      const ha = await b.get(`${home}/settings/access`);
      expect(
        ha.status === 200 && !shows(ha.html, "Base role"),
        `${home}/settings/access: ${ha.status}`,
      );
      inBudget(`${home}/settings/access`, ha);
      const hf = await b.post(`${home}/settings/fields/new`, {
        name: "Sprint",
        type: "ITERATION",
        start: "2027-01-04",
        days: "14",
      });
      expect(
        hf.status === 303 && hf.location !== null,
        `${home}/settings/fields/new: ${hf.status}`,
      );
      inBudget(`${home}/settings/fields/new`, hf);
      const sprint = must(hf.location, "the field").split("?")[0] ?? "";
      const hsp = await b.get(sprint);
      expect(
        hsp.status === 200 && shows(hsp.html, "Iteration 3"),
        `${sprint}: ${hsp.status}`,
      );
      inBudget(sprint, hsp);
      const hs = await b.get(`${home}/settings`);
      expect(
        hs.status === 200 && shows(hs.html, "Desk"),
        `${home}/settings: ${hs.status}`,
      );
      inBudget(`${home}/settings`, hs);
      // GitHub's address for a person's drafts names them by id.
      const ada = await api<{ id: number }>("GET", "/api/v3/user");
      const mineRest = `/api/v3/user/${ada.id}/projectsV2/${mine.createProjectV2.projectV2.number}`;
      const note = (
        await api<{ id: number }>("POST", `${mineRest}/drafts`, {
          body: { title: "Read the spec" },
        })
      ).id;
      const hp = await b.post(`${home}/items/${note}`, {
        op: "draft",
        back: `${home}/views/1`,
        title: "Read the whole spec",
        body: "",
      });
      expect(hp.status === 303, `${home}/items/${note}: ${hp.status}`);
      inBudget(`${home}/items/${note}`, hp);
    },
  );

  // A repository's Projects tab (program projects/design/projects-ux/VIEWS.md, "Routes"): its linked
  // Projects as GitHub's tab lists them, recently updated first, searched by title, Open / Closed;
  // a private one only to the owner's people; the empty state where none is linked; Link a project
  // for a writer. The folders' board is a line away, at /projects/board.
  await check(
    "projects tab: a repository's linked Projects listed and searched; Open and Closed; private ones only to the owner's people; the empty state; Link a project; each axe-clean and in budget",
    async () => {
      const routes = pageRoutes(join(root, "apps/web/src/pages"));
      const inBudget = (path: string, got: Page): void => {
        const file = must(
          routes.match(path) ?? undefined,
          `the page for ${path}`,
        );
        const ceiling = must(CEILINGS[file], `${file}'s ceiling`);
        expect(
          got.calls <= ceiling,
          `${path}: ${got.calls} subrequests > ${ceiling}`,
        );
      };
      const gql = async <T>(query: string): Promise<T> => {
        const r = await api<{ data: T | null; errors?: { message: string }[] }>(
          "POST",
          "/api/graphql",
          { body: { query } },
        );
        expect(
          r.errors === undefined && r.data !== null,
          `graphql: ${JSON.stringify(r.errors)}`,
        );
        return r.data;
      };
      await api("POST", "/api/orgs", {
        body: { login: "pt-org", owners: ["ada"] },
      });
      for (const name of ["tab", "bare"])
        await api("POST", "/api/v3/orgs/pt-org/repos", {
          body: { name, private: false },
        });
      const { organization, repository } = await gql<{
        organization: { id: string };
        repository: { id: string };
      }>(
        'query{organization(login:"pt-org"){id} repository(owner:"pt-org",name:"tab"){id}}',
      );
      const make = async (
        title: string,
        set: string,
      ): Promise<{ id: string; number: number }> => {
        const made = await gql<{
          createProjectV2: { projectV2: { id: string; number: number } };
        }>(
          `mutation{createProjectV2(input:{ownerId:${JSON.stringify(organization.id)},title:${JSON.stringify(title)}}){projectV2{id number}}}`,
        );
        const p = made.createProjectV2.projectV2;
        if (set !== "")
          await gql(
            `mutation{updateProjectV2(input:{projectId:${JSON.stringify(p.id)},${set}}){projectV2{id}}}`,
          );
        return p;
      };
      const link = (p: { id: string }) =>
        gql(
          `mutation{linkProjectV2ToRepository(input:{projectId:${JSON.stringify(p.id)},repositoryId:${JSON.stringify(repository.id)}}){repository{id}}}`,
        );
      // Made in this order, so the last made is the most recently updated: Launch week, Old plans
      // (closed), then Roadmap 2027 (public, with a short description) first.
      const launch = await make("Launch week", "");
      const old = await make("Old plans", "closed:true");
      const roadmap = await make(
        "Roadmap 2027",
        'public:true,shortDescription:"What ships when, by quarter"',
      );
      await make("Unlinked idea", "");
      for (const p of [launch, old, roadmap]) await link(p);
      const tab = "/pt-org/tab/projects";
      // The list's own rows: Link a project's menu names the owner's Projects too.
      const rows = (html: string): string =>
        /<section class="lsheet[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
      const page = await b.get(tab);
      expect(page.status === 200, `${tab}: ${page.status}`);
      const at = (t: string) => rows(page.html).indexOf(`>${t}<`);
      expect(
        at("Roadmap 2027") > 0 &&
          at("Roadmap 2027") < at("Launch week") &&
          !shows(rows(page.html), "Old plans"),
        "the open Projects, recently updated first, and not the closed one",
      );
      expect(
        page.html.includes(`href="/orgs/pt-org/projects/${roadmap.number}"`) &&
          shows(page.html, "What ships when, by quarter") &&
          shows(page.html, `#${roadmap.number}`) &&
          shows(page.html, "updated") &&
          page.html.includes('href="/pt-org"'),
        "a row's link, short description, number, last update or owner",
      );
      expect(
        /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Open<[\s\S]*?>2<[\s\S]*?>Closed<[\s\S]*?>1</.test(
          page.html,
        ),
        "the Open / Closed toggle, Open chosen, with both counts",
      );
      expect(
        shows(page.html, "Private"),
        "a private Project isn't marked so for the owner",
      );
      expect(
        /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Projects</.test(
          page.html,
        ),
        "the Projects tab isn't current",
      );
      expect(
        !page.html.includes('href="/pt-org/tab/projects/board"'),
        "a Folders line on a repository with no project folders",
      );
      inBudget(tab, page);
      let v = await audit(tab, page.html);
      expect(v.length === 0, v.join("\n    "));
      // Its link opens the Project: a redirect to its first view.
      const opened = await b.get(`/orgs/pt-org/projects/${roadmap.number}`);
      expect(
        opened.status === 302 &&
          (opened.location ?? "").endsWith(
            `/orgs/pt-org/projects/${roadmap.number}/views/1`,
          ),
        `the row's link: ${opened.status} ${opened.location}`,
      );
      // Closed: the closed one.
      const closedPath = `${tab}?${new URLSearchParams({ query: "is:closed" }).toString()}`;
      expect(
        page.html.includes(`href="${closedPath.replace(/&/g, "&amp;")}"`),
        "the Closed toggle doesn't link is:closed",
      );
      const closed = await b.get(closedPath);
      expect(
        closed.status === 200 &&
          shows(rows(closed.html), "Old plans") &&
          !shows(rows(closed.html), "Launch week") &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Closed</.test(
            closed.html,
          ),
        `the closed ones: ${closed.status}`,
      );
      inBudget(closedPath, closed);
      v = await audit(closedPath, closed.html);
      expect(v.length === 0, v.join("\n    "));
      // A search by title, in any case; one that matches nothing says so.
      const searchPath = `${tab}?${new URLSearchParams({ query: "is:open ROADMAP" }).toString()}`;
      const searched = await b.get(searchPath);
      expect(
        searched.status === 200 &&
          shows(rows(searched.html), "Roadmap 2027") &&
          !shows(rows(searched.html), "Launch week") &&
          searched.html.includes('value="is:open ROADMAP"'),
        `a search: ${searched.status}`,
      );
      inBudget(searchPath, searched);
      v = await audit(searchPath, searched.html);
      expect(v.length === 0, v.join("\n    "));
      const nothing = await b.get(
        `${tab}?${new URLSearchParams({ query: "zebra" }).toString()}`,
      );
      expect(
        nothing.status === 200 &&
          shows(nothing.html, "No projects match this search"),
        `a search that matches nothing: ${nothing.status}`,
      );
      // A stranger sees the public one only, and no Link a project.
      const stranger = browser();
      const seen = await stranger.get(tab);
      expect(
        seen.status === 200 &&
          shows(seen.html, "Roadmap 2027") &&
          !shows(seen.html, "Launch week") &&
          !shows(seen.html, "Link a project"),
        `a stranger's tab: ${seen.status}`,
      );
      // With none linked, a stranger is told what shows here, not to link what they can't.
      const strangerBare = await stranger.get("/pt-org/bare/projects");
      expect(
        /once they(?:'|&#39;|&#x27;)re linked to it\. <a /.test(
          strangerBare.html,
        ),
        "the empty tab's words for a stranger, and the space before its link",
      );
      inBudget(tab, seen);
      // The empty state, with Link a project for a writer, which offers the owner's open Projects.
      const barePath = "/pt-org/bare/projects";
      const bare = await b.get(barePath);
      expect(
        bare.status === 200 &&
          shows(bare.html, "No projects linked to this repository") &&
          shows(
            bare.html,
            "open projects to link: choose one under Link a project",
          ) &&
          bare.html.includes('href="/orgs/pt-org/projects"') &&
          shows(bare.html, "Link a project") &&
          !bare.html.includes('class="lstate'),
        `the empty state: ${bare.status}`,
      );
      inBudget(barePath, bare);
      v = await audit(barePath, bare.html);
      expect(v.length === 0, v.join("\n    "));
      const offered = must(
        new RegExp(
          `name="project" value="(\\d+)"[^>]*>\\s*<input type="hidden" name="title" value="Unlinked idea"`,
        ).exec(bare.html)?.[1],
        "Link a project's Unlinked idea",
      );
      const linked = await b.post(barePath, {
        op: "link",
        project: offered,
        title: "Unlinked idea",
      });
      expect(
        linked.status === 303 && (linked.location ?? "").startsWith(barePath),
        `Link a project: ${linked.status} ${linked.location}`,
      );
      const after = await b.get(
        must(linked.location ?? undefined, "where Link a project went"),
      );
      expect(
        shows(after.html, "Linked Unlinked idea.") &&
          shows(after.html, "Unlinked idea") &&
          !shows(after.html, "No projects linked to this repository"),
        "the linked Project isn't listed",
      );
      inBudget(barePath, after);
      // It's linked in the menu now, and choosing it again unlinks it.
      const pressed =
        /value="unlink"[\s\S]{0,300}?value="Unlinked idea"[\s\S]{0,120}?aria-pressed="true"/;
      expect(
        pressed.test(after.html),
        "the linked Project isn't offered to unlink",
      );
      const unlinked = await b.post(barePath, {
        op: "unlink",
        project: offered,
        title: "Unlinked idea",
      });
      const gone = await b.get(
        must(unlinked.location ?? undefined, "where unlinking went"),
      );
      expect(
        unlinked.status === 303 &&
          shows(gone.html, "Unlinked Unlinked idea.") &&
          shows(gone.html, "No projects linked to this repository") &&
          !pressed.test(gone.html),
        `unlinking: ${unlinked.status} ${unlinked.location}`,
      );
      inBudget(barePath, gone);
      // New project: made for the owner and linked here in one post, then its page; listed after.
      expect(
        shows(page.html, "New project"),
        "no New project for someone inside the owner",
      );
      const made = await b.post(tab, {
        op: "create",
        title: "Made from the tab",
      });
      const madeAt = must(made.location ?? undefined, "where New project went");
      expect(
        made.status === 303 && /^\/orgs\/pt-org\/projects\/\d+$/.test(madeAt),
        `New project: ${made.status} ${made.location}`,
      );
      inBudget(tab, made);
      const landed = await b.get(madeAt);
      expect(
        landed.status === 302 &&
          (landed.location ?? "").startsWith(`${madeAt}/views/`),
        `the new Project's page: ${landed.status} ${landed.location}`,
      );
      const withMade = await b.get(tab);
      expect(
        shows(rows(withMade.html), "Made from the tab") &&
          withMade.html.includes(`href="${madeAt}"`),
        "the new Project isn't listed on the tab",
      );
      const unnamed = await b.post(tab, { op: "create", title: " " });
      expect(
        unnamed.status === 200 &&
          shows(unnamed.html, "Give the project a name.") &&
          shows(unnamed.html, "Not created."),
        `New project with no name: ${unnamed.status}`,
      );
      inBudget(tab, unnamed);
      // Someone outside the owner gets no New project, and is told so if they post anyway.
      expect(!shows(seen.html, "New project"), "New project for a stranger");
      const outsider = browser();
      await outsider.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const theirs = await outsider.get(tab);
      expect(
        theirs.status === 200 && !shows(theirs.html, "New project"),
        `New project for someone outside the owner: ${theirs.status}`,
      );
      const refused = await outsider.post(tab, {
        op: "create",
        title: "Not mine to make",
      });
      expect(
        refused.status === 200 &&
          shows(
            refused.html.replace(/&#39;|&#x27;/g, "'"),
            "You can't create projects for pt-org.",
          ),
        `an outsider's New project: ${refused.status} ${/np-err[^>]*>([^<]*)/.exec(refused.html)?.[1] ?? ""}`,
      );
      inBudget(tab, refused);
      v = await audit(tab, refused.html);
      expect(v.length === 0, v.join("\n    "));
      // The board's old address keys and posts move to the folders' board.
      const moved = await b.get(`${tab}?layout=table`);
      expect(
        moved.status === 301 &&
          moved.location === "/pt-org/tab/projects/board?layout=table",
        `an old board address: ${moved.status} ${moved.location}`,
      );
    },
  );

  // An owner's Projects, GitHub's /orgs/<org>/projects and /users/<user>/projects: the owner's
  // profile with Projects current; Open / Closed with counts; Sort; search; 30 to a page;
  // New project for whoever may make the owner's; private ones only to its people.
  await check(
    "projects lists: an org's and a person's Projects, open and closed, sorted, searched, paged, New project; private ones to members only; each axe-clean and in budget",
    async () => {
      const routes = pageRoutes(join(root, "apps/web/src/pages"));
      const inBudget = (path: string, got: Page): void => {
        const file = must(
          routes.match(path) ?? undefined,
          `the page for ${path}`,
        );
        const ceiling = must(CEILINGS[file], `${file}'s ceiling`);
        expect(
          got.calls <= ceiling,
          `${path}: ${got.calls} subrequests > ${ceiling}`,
        );
      };
      const gql = async <T>(query: string): Promise<T> => {
        const r = await api<{ data: T | null; errors?: { message: string }[] }>(
          "POST",
          "/api/graphql",
          { body: { query } },
        );
        expect(
          r.errors === undefined && r.data !== null,
          `graphql: ${JSON.stringify(r.errors)}`,
        );
        return r.data;
      };
      await api("POST", "/api/orgs", {
        body: { login: "pl-org", owners: ["ada"] },
      });
      await api("POST", "/api/orgs", {
        body: { login: "pl-empty", owners: ["ada"] },
      });
      const { organization, viewer } = await gql<{
        organization: { id: string };
        viewer: { id: string };
      }>('query{organization(login:"pl-org"){id} viewer{id}}');
      const make = async (
        owner: string,
        title: string,
        set: string,
      ): Promise<number> => {
        const made = await gql<{
          createProjectV2: { projectV2: { id: string; number: number } };
        }>(
          `mutation{createProjectV2(input:{ownerId:${JSON.stringify(owner)},title:${JSON.stringify(title)}}){projectV2{id number}}}`,
        );
        const p = made.createProjectV2.projectV2;
        if (set !== "")
          await gql(
            `mutation{updateProjectV2(input:{projectId:${JSON.stringify(p.id)},${set}}){projectV2{id}}}`,
          );
        return p.number;
      };
      // Made in this order: Bulk 01–29 (private), "alpha tasks" (public), Old plans (closed), and
      // Zebra roadmap (public, made last, so the most recently updated and the newest).
      for (let i = 1; i <= 29; i++)
        await make(organization.id, `Bulk ${String(i).padStart(2, "0")}`, "");
      const alpha = await make(organization.id, "alpha tasks", "public:true");
      await make(organization.id, "Old plans", "closed:true");
      const zebra = await make(
        organization.id,
        "Zebra roadmap",
        'public:true,shortDescription:"What ships when"',
      );
      const list = "/orgs/pl-org/projects";
      const rows = (html: string): string =>
        /<section class="lsheet[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
      const titles = (html: string): string[] =>
        [
          ...rows(html).matchAll(
            /class="lr-title[^"]*"[^>]*><a [^>]*>([\s\S]*?)<\/a>/g,
          ),
        ].map((m) => (m[1] ?? "").replace(/<[^>]*>/g, "").trim());
      const page = await b.get(list);
      expect(page.status === 200, `${list}: ${page.status}`);
      const first = titles(page.html);
      expect(
        first.length === 30 &&
          first[0] === "Zebra roadmap" &&
          !first.includes("Old plans"),
        `the open Projects, 30, recently updated first: ${first.slice(0, 3).join(", ")} (${first.length})`,
      );
      expect(
        page.html.includes(`href="/orgs/pl-org/projects/${zebra}"`) &&
          shows(page.html, "What ships when") &&
          shows(page.html, "Private"),
        "a row's link, its short description, Private on a private one",
      );
      expect(
        /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Open<[\s\S]*?>31<[\s\S]*?>Closed<[\s\S]*?>1</.test(
          page.html,
        ),
        "Open and Closed with both counts",
      );
      expect(
        /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Projects</.test(
          page.html,
        ) && page.html.includes('href="/pl-org"'),
        "the org's profile with its Projects tab current",
      );
      expect(
        shows(page.html, "New project") &&
          shows(page.html, "Recently updated") &&
          shows(page.html, "Least recently updated"),
        "New project and the Sort menu",
      );
      inBudget(list, page);
      let v = await audit(list, page.html);
      expect(v.length === 0, v.join("\n    "));
      // The next page: the one left.
      const older = must(
        /href="([^"]*cursor=[^"]*)"/.exec(page.html)?.[1],
        "the next page's link",
      ).replace(/&amp;/g, "&");
      const second = await b.get(older);
      expect(
        second.status === 200 && titles(second.html).length === 1,
        `the second page: ${second.status} ${titles(second.html).join(", ")}`,
      );
      inBudget(older, second);
      // Sort by title: GitHub's sort:title-asc, in any case.
      const byTitle = `${list}?${new URLSearchParams({ query: "is:open sort:title-asc" }).toString()}`;
      expect(
        page.html.includes(`href="${byTitle.replace(/&/g, "&amp;")}"`),
        "the Sort menu doesn't link sort:title-asc",
      );
      const sorted = await b.get(byTitle);
      const st = titles(sorted.html);
      expect(
        sorted.status === 200 && st[0] === "alpha tasks" && st[1] === "Bulk 01",
        `by title: ${st.slice(0, 3).join(", ")}`,
      );
      inBudget(byTitle, sorted);
      v = await audit(byTitle, sorted.html);
      expect(v.length === 0, v.join("\n    "));
      const oldest = await b.get(
        `${list}?${new URLSearchParams({ query: "sort:created-asc" }).toString()}`,
      );
      expect(
        titles(oldest.html)[0] === "Bulk 01",
        `oldest first: ${titles(oldest.html)[0]}`,
      );
      // Closed, and a search by title.
      const closed = await b.get(
        `${list}?${new URLSearchParams({ query: "is:closed" }).toString()}`,
      );
      expect(
        titles(closed.html).join() === "Old plans",
        `the closed one: ${titles(closed.html).join(", ")}`,
      );
      const searchPath = `${list}?${new URLSearchParams({ query: "is:open ROADMAP" }).toString()}`;
      const searched = await b.get(searchPath);
      expect(
        titles(searched.html).join() === "Zebra roadmap" &&
          searched.html.includes('value="is:open ROADMAP"'),
        `a search: ${titles(searched.html).join(", ")}`,
      );
      inBudget(searchPath, searched);
      // A visitor, signed out, sees the public ones alone, counted alone, and opens them; a private
      // one answers as one that doesn't exist, and a Project's other pages ask for sign-in.
      const visitor = browser();
      const signedOut = await visitor.get(list);
      expect(
        signedOut.status === 200 &&
          titles(signedOut.html).join() === "Zebra roadmap,alpha tasks" &&
          // Closed has none to a visitor, and a list says no count at 0 (ListState).
          />Open<\/span>(?:(?!<\/a>)[\s\S])*>2<[\s\S]*?>Closed<\/span>\s*<\/a>/.test(
            signedOut.html,
          ) &&
          !shows(signedOut.html, "New project"),
        `a visitor's list: ${signedOut.status} ${titles(signedOut.html).join(", ")}; counts ${JSON.stringify(/>Open<[\s\S]{0,200}?>Closed<[\s\S]{0,200}?</.exec(signedOut.html)?.[0] ?? "missing")}; New project ${shows(signedOut.html, "New project") ? "shown" : "not shown"}`,
      );
      inBudget(list, signedOut);
      v = await audit(list, signedOut.html);
      expect(v.length === 0, v.join("\n    "));
      for (const words of ["is:private", "Bulk"]) {
        const none = await visitor.get(
          `${list}?query=${encodeURIComponent(`is:open ${words}`)}`,
        );
        expect(
          none.status === 200 &&
            titles(none.html).length === 0 &&
            !/>Open<[\s\S]*?>[1-9]\d*<[\s\S]*?>Closed</.test(rows(none.html)),
          `a visitor's search for ${words} says there are private ones`,
        );
      }
      const opened = await visitor.get(`${list}/${zebra}`);
      const first1 = await visitor.get(`${list}/${zebra}/views/1`);
      expect(
        opened.status === 302 &&
          first1.status === 200 &&
          shows(first1.html, "Zebra roadmap") &&
          !shows(first1.html, "Add item") &&
          first1.html.includes(`href="${list}/${zebra}/archive"`) &&
          !first1.html.includes(`href="${list}/${zebra}/copy"`),
        `a public Project for a visitor: ${opened.status}, ${first1.status}`,
      );
      inBudget(`${list}/${zebra}/views/1`, first1);
      v = await audit(`${list}/${zebra}/views/1`, first1.html);
      expect(v.length === 0, v.join("\n    "));
      // Its Insights too, as GitHub's: the chart, with nothing to change.
      const charts = await visitor.get(`${list}/${zebra}/insights`);
      expect(
        charts.status === 200 &&
          shows(charts.html, "Items by Status") &&
          !shows(charts.html, "New chart"),
        `a public Project's Insights for a visitor: ${charts.status}`,
      );
      inBudget(`${list}/${zebra}/insights`, charts);
      v = await audit(`${list}/${zebra}/insights`, charts.html);
      expect(v.length === 0, v.join("\n    "));
      // And its archived items, as GitHub's: read, with nothing to bring back or delete.
      const kept = await visitor.get(`${list}/${zebra}/archive`);
      expect(
        kept.status === 200 &&
          shows(kept.html, "Nothing is archived") &&
          shows(kept.html, "show here") &&
          !shows(kept.html, "To archive an item"),
        `a public Project's archive for a visitor: ${kept.status}`,
      );
      inBudget(`${list}/${zebra}/archive`, kept);
      v = await audit(`${list}/${zebra}/archive`, kept.html);
      expect(v.length === 0, v.join("\n    "));
      // The Project made just before "alpha tasks" is a private one; 9999 is none.
      for (const end of ["", "/views/1", "/insights", "/archive"]) {
        const hidden = await visitor.get(`${list}/${alpha - 1}${end}`);
        const missing = await visitor.get(`${list}/9999${end}`);
        // Only the address asked for may differ: never a number replaced wherever it's written.
        const said = (p: Page, n: number) =>
          p.html
            .replaceAll(`projects/${n}`, "projects/N")
            .replaceAll(`projects%2F${n}`, "projects%2FN");
        const [one, two] = [said(hidden, alpha - 1), said(missing, 9999)];
        const at = one.split("").findIndex((c, i) => c !== two[i]);
        expect(
          hidden.status === 404 &&
            missing.status === 404 &&
            hidden.calls === missing.calls &&
            one === two,
          `a private Project${end} for a visitor differs from a missing one: ${hidden.status}/${hidden.calls} and ${missing.status}/${missing.calls}; ${JSON.stringify(one.slice(Math.max(0, at - 80), at + 120))} against ${JSON.stringify(two.slice(Math.max(0, at - 80), at + 120))}`,
        );
      }
      for (const end of ["settings", "workflows", "copy"]) {
        const asks = await visitor.get(`${list}/${zebra}/${end}`);
        expect(
          asks.status === 303 && (asks.location ?? "").startsWith("/signin"),
          `${end} for a visitor: ${asks.status}`,
        );
        // The subrequest audit asks each URL again, signed in, after its worst-case data: ask it
        // signed in now too, so what it's held to is the page's own count and not a visitor's
        // redirect, which makes no calls.
        const member = await b.get(`${list}/${zebra}/${end}`);
        expect(member.status === 200, `${end} for ada: ${member.status}`);
      }
      // Made private, it's gone from a visitor's next request.
      const { organization: held } = await gql<{
        organization: { projectV2: { id: string } };
      }>(`query{organization(login:"pl-org"){projectV2(number:${zebra}){id}}}`);
      const setPublic = (on: boolean) =>
        gql(
          `mutation{updateProjectV2(input:{projectId:${JSON.stringify(held.projectV2.id)},public:${on}}){projectV2{id}}}`,
        );
      await setPublic(false);
      expect(
        titles((await visitor.get(list)).html).join() === "alpha tasks" &&
          (await visitor.get(`${list}/${zebra}/views/1`)).status === 404,
        "a Project made private still shows to a visitor",
      );
      await setPublic(true);
      expect(
        (await visitor.get("/pl-org")).html.includes(`href="${list}"`),
        "an organization's profile doesn't lead a visitor to its Projects",
      );
      // Someone signed in from outside the org sees its public ones, and no New project.
      const stranger = browser();
      await stranger.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const seen = await stranger.get(list);
      expect(
        seen.status === 200 &&
          titles(seen.html).join() === "Zebra roadmap,alpha tasks" &&
          !shows(seen.html, "New project"),
        `an outsider's list: ${seen.status} ${titles(seen.html).join(", ")}`,
      );
      inBudget(list, seen);
      // New project: made for the org, then its page; listed after.
      const made = await b.post(list, {
        op: "create",
        title: "Made from the list",
      });
      const madeAt = must(made.location ?? undefined, "where New project went");
      expect(
        made.status === 303 && /^\/orgs\/pl-org\/projects\/\d+$/.test(madeAt),
        `New project: ${made.status} ${made.location}`,
      );
      inBudget(list, made);
      expect(
        titles((await b.get(list)).html)[0] === "Made from the list",
        "the new Project isn't first on the list",
      );
      const unnamed = await b.post(list, { op: "create", title: " " });
      expect(
        unnamed.status === 200 &&
          shows(unnamed.html, "Give the project a name.") &&
          shows(unnamed.html, "Not created."),
        `New project with no name: ${unnamed.status}`,
      );
      inBudget(list, unnamed);
      v = await audit(list, unnamed.html);
      expect(v.length === 0, v.join("\n    "));
      // A template: New project offers it, is:template finds it, and one made from it has its draft.
      const pattern = await gql<{
        organization: { projectV2: { id: string } };
      }>(`query{organization(login:"pl-org"){projectV2(number:${alpha}){id}}}`);
      const patternId = JSON.stringify(pattern.organization.projectV2.id);
      await gql(
        `mutation{addProjectV2DraftIssue(input:{projectId:${patternId},title:"Write the release notes"}){projectItem{id}}}`,
      );
      await gql(
        `mutation{markProjectV2AsTemplate(input:{projectId:${patternId}}){projectV2{id}}}`,
      );
      const offering = await b.get(list);
      const chosen = must(
        /<option value="(\d+)"[^>]*>alpha tasks</.exec(offering.html)?.[1],
        "New project's choice of the template",
      );
      inBudget(list, offering);
      v = await audit(list, offering.html);
      expect(v.length === 0, v.join("\n    "));
      const onlyTemplates = await b.get(
        `${list}?query=is%3Aopen+is%3Atemplate`,
      );
      expect(
        titles(onlyTemplates.html).join() === "alpha tasks" &&
          shows(rows(onlyTemplates.html), "Template"),
        `is:template lists ${titles(onlyTemplates.html).join(", ")}`,
      );
      const from = await b.post(list, {
        op: "create",
        title: "June release",
        template: chosen,
      });
      inBudget(list, from);
      const fromAt = must(from.location ?? undefined, "where the copy went");
      const release = await b.get(`${fromAt}/views/1`);
      expect(
        from.status === 303 &&
          shows(release.html, "June release") &&
          shows(release.html, "Write the release notes"),
        `a Project made from a template: ${from.status} ${from.location}, ${release.status}`,
      );
      const refusedCopy = await b.post(list, {
        op: "create",
        title: "Kept title",
        template: "999999999",
      });
      expect(
        refusedCopy.status === 200 &&
          shows(refusedCopy.html, "Not created.") &&
          refusedCopy.html.includes('value="Kept title"'),
        `a template that's gone: ${refusedCopy.status}`,
      );
      inBudget(list, refusedCopy);
      // An org with none: the empty state alone.
      const empty = await b.get("/orgs/pl-empty/projects");
      expect(
        empty.status === 200 &&
          shows(empty.html, "pl-empty has no projects yet") &&
          !empty.html.includes('class="lstate'),
        `an org with no Projects: ${empty.status}`,
      );
      inBudget("/orgs/pl-empty/projects", empty);
      v = await audit("/orgs/pl-empty/projects", empty.html);
      expect(v.length === 0, v.join("\n    "));
      // A person's: their own, and New project, made under /users.
      const mine = await make(viewer.id, "Reading shelf", "");
      const userList = "/users/ada/projects";
      const ada = await b.get(userList);
      expect(
        ada.status === 200 &&
          ada.html.includes(`href="/users/ada/projects/${mine}"`) &&
          shows(ada.html, "New project") &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Projects</.test(
            ada.html,
          ),
        `a person's list: ${ada.status}`,
      );
      inBudget(userList, ada);
      v = await audit(userList, ada.html);
      expect(v.length === 0, v.join("\n    "));
      const theirs = await stranger.get(userList);
      expect(
        theirs.status === 200 && !shows(theirs.html, "Reading shelf"),
        `an outsider reads ada's private Project: ${theirs.status}`,
      );
      inBudget(userList, theirs);
      const personal = await b.post(userList, {
        op: "create",
        title: "Personal",
      });
      expect(
        personal.status === 303 &&
          /^\/users\/ada\/projects\/\d+$/.test(personal.location ?? ""),
        `a person's New project: ${personal.status} ${personal.location}`,
      );
      inBudget(userList, personal);
      // Each kind's address for the other goes to its own; no such owner is a 404.
      const asUser = await b.get("/users/pl-org/projects?query=is%3Aclosed");
      expect(
        asUser.status === 301 &&
          asUser.location === "/orgs/pl-org/projects?query=is%3Aclosed",
        `an org under /users: ${asUser.status} ${asUser.location}`,
      );
      const asOrg = await b.get("/orgs/ada/projects");
      expect(
        asOrg.status === 301 && asOrg.location === "/users/ada/projects",
        `a person under /orgs: ${asOrg.status} ${asOrg.location}`,
      );
      for (const nobody of [
        "/orgs/no-such-owner/projects",
        "/users/no-such-owner/projects",
      ])
        expect((await b.get(nobody)).status === 404, `${nobody} isn't a 404`);
      // The profiles link their Projects.
      expect(
        (await b.get("/pl-org")).html.includes(
          'href="/orgs/pl-org/projects"',
        ) && (await b.get("/ada")).html.includes('href="/users/ada/projects"'),
        "a profile's Projects tab",
      );
      expect(alpha > 0, "alpha tasks made");
    },
  );

  await check(
    "push protection: a refused push's link opens the secret's page for whoever pushed, and nobody else; no reason is asked for again; allowing it says until when; Code security turns it off and on; axe-clean",
    async () => {
      // Made up: a githost token's shape (crates/engine leaked.rs), nobody's. The push is refused, so atlas keeps
      // nothing of it.
      const sealed = join(tmp, "sealed");
      await git(tmp, "init", "-q", "-b", "main", sealed);
      writeFileSync(
        join(sealed, "config.env"),
        `HOST=example\nTOKEN=ghp_${"Q".repeat(43)}.1.424242\n`,
      );
      await git(sealed, "add", ".");
      await git(sealed, "commit", "-qm", "Add config");
      const token = adminBearer?.replace(/^Bearer /, "") ?? "";
      const pushed = await sh(
        "git",
        [
          "push",
          `${BASE.replace("://", `://ada:${encodeURIComponent(token)}@`)}/acceptance/atlas.git`,
          "main:refs/heads/web-sealed",
        ],
        sealed,
      );
      const page =
        /http\S+(\/acceptance\/atlas\/security\/secret-scanning\/unblock-secret\/[0-9A-Za-z]{27})/.exec(
          pushed.stderr,
        )?.[1];
      expect(
        pushed.code !== 0 && page !== undefined,
        "the push wasn't refused with a link",
      );
      const at = page;
      const me = browser(adaClaimed.session);
      const asked = await me.get(at);
      expect(
        asked.status === 200 && asked.html.includes("config.env:2"),
        `${at}: ${asked.status}`,
      );
      const v = await audit(at, asked.html);
      expect(v.length === 0, v.join("\n    "));
      const stranger = await fetch(BASE + at, { redirect: "manual" });
      await stranger.body?.cancel();
      expect(stranger.status === 404, `signed out: ${stranger.status}`);
      // The page at its most: a write the Repo refuses, then the placeholder read again.
      const unsaid = await me.post(at, {});
      expect(
        unsaid.html.includes("Choose why you&#39;re allowing it.") ||
          unsaid.html.includes("Choose why you're allowing it."),
        `no reason given: ${unsaid.status}`,
      );
      const allowed = await me.post(at, { reason: "used_in_tests" });
      expect(allowed.status === 303, `allow: ${allowed.status}`);
      const after = await me.get(at);
      expect(
        after.html.includes("Allowed.") &&
          !after.html.includes("Allow me to push this secret"),
        "the page doesn't say it's allowed",
      );

      const settings = "/acceptance/atlas/settings/security_analysis";
      const form = await me.get(settings);
      expect(form.status === 200, `${settings}: ${form.status}`);
      const w2 = await audit(settings, form.html);
      expect(w2.length === 0, w2.join("\n    "));
      const status = async () =>
        (
          await api<{
            security_and_analysis: {
              secret_scanning_push_protection: { status: string };
            };
          }>("GET", "/api/v3/repos/acceptance/atlas")
        ).security_and_analysis.secret_scanning_push_protection.status;
      await me.post(settings, {});
      expect((await status()) === "disabled", "it wasn't turned off");
      await me.post(settings, { push_protection: "on" });
      expect((await status()) === "enabled", "it wasn't turned on again");
    },
  );

  await check(
    "subrequests: every page under a fixed ceiling, the shell's calls included, and no page's count grows with data",
    async () => {
      // The worst case: more repositories than a page lists, many issues, a long pull request
      // timeline that notifies ada, a branch with a long history, then every URL again.
      for (let i = 0; i < 105; i++)
        await api("POST", "/acceptance/repos", {
          body: {
            name: `bulk-${String(i).padStart(3, "0")}`,
            writers: ["builder"],
            readers: ["critic"],
          },
        });
      for (let i = 0; i < 105; i++)
        await api("POST", "/api/v3/repos/acceptance/atlas/issues", {
          body: { title: `Bulk issue ${i}`, body: "@ada for the budget audit" },
        });
      for (let i = 0; i < 60; i++)
        await api(
          "POST",
          `/api/v3/repos/acceptance/atlas/issues/${r1.number}/comments`,
          {
            auth: `Bearer ${builder.token}`,
            body: { body: `@ada note ${i}` },
          },
        );
      await git(w, "checkout", "-q", "-b", "long");
      for (let i = 0; i < 120; i++)
        await git(w, "commit", "-q", "--allow-empty", "-m", `long ${i}`);
      await git(w, "push", "-q", remote, "long");
      await until(
        () =>
          api<{ full_name: string }>(
            "GET",
            "/api/v3/repos/acceptance/bulk-104",
          ),
        (r) => r.full_name === "acceptance/bulk-104",
        "repo index",
      );
      // The routes no other check requests: the check-run redirect, "mark all as seen", your
      // agents (a 404 while its flag is off), and sign-out (in a second session).
      // The routes no page visit asks for, each fixed here. Each reads what it needs (the runs, guild,
      // ada-bot, ada-runs), made here where no earlier check made it. Run alone with WEB_FOR, only the
      // routes that serve those pages are asked for: a page that only this list requests is still
      // held to its ceiling when it changes.
      const wanted = (url: string): boolean => {
        if (pageChecks === undefined) return true;
        const page = budget.pageOf(url);
        return page !== null && forPages.includes(page);
      };
      const at = async (
        url: string,
        needs: readonly (() => Promise<void>)[],
        ask: () => Promise<void>,
      ): Promise<void> => {
        if (!wanted(url)) return;
        for (const need of needs) await need();
        await ask();
      };
      const asked = async (
        path: string,
        status: number,
        needs: readonly (() => Promise<void>)[] = [],
      ): Promise<void> =>
        at(path, needs, async () => {
          const got = (await b.get(path)).status;
          expect(got === status, `${path}: ${got}, not ${status}`);
        });
      const atlas = "/acceptance/atlas";
      await at("/acceptance/atlas/runs/1", [], async () => {
        await b.get("/acceptance/atlas/runs/1");
      });
      await at("/seen", [], async () => {
        await b.post("/seen", { at: "1" });
      });
      await at("/settings/agents", [], async () => {
        await b.get("/settings/agents");
      });
      await at("/-/front", [], async () => {
        await b.get("/-/front");
      });
      // Who started whom, at its worst case: a cursor auth refuses (read again from the top), and
      // the part of the tree below one agent (its name read first).
      await at("/agents/tree", [adaBot], async () => {
        await b.get("/agents/tree?after=stale");
        await b.get(
          `/agents/tree?${new URLSearchParams({ under: "ada/ada-bot", after: "stale" }).toString()}`,
        );
      });
      // Every agent here, as a site administrator reads it (/agents?everyone=1 rewrites to it, and
      // a rewrite counts as the page asked for, so it is asked for by its own path).
      await at("/agents/everyone", [], async () => {
        await b.get("/agents/everyone?everyone=1");
      });
      // The agents that aren't running, at a refused cursor; a new message, its form and its send.
      await at("/agents/stopped", [], async () => {
        await b.get("/agents/stopped?after=stale");
      });
      await at("/notifications/new", [adaBot], async () => {
        await b.get("/notifications/new");
        // With the agent named, it goes to the box on that agent's own page.
        const named = await b.get("/notifications/new?to=ada/ada-bot");
        expect(
          named.status === 303 &&
            named.location === "/agents/ada/ada-bot#write",
          `a message to a named agent: ${named.status} ${String(named.location)}`,
        );
        await b.post("/notifications/new", {
          to: "ada/ada-bot",
          text: "From the Inbox's New message.",
        });
      });
      // The routes a page's links, forms and islands ask for, which no page visit does.
      await asked(`${atlas}/archive/main.zip`, 200);
      await asked(`${atlas}/compare/main...main`, 301);
      await asked(`${atlas}/raw?path=README.md`, 200);
      // A variable repo refuses: the page's reads, the write, and the page again.
      await at(`${atlas}/settings/actions`, [], async () => {
        await b.post(`${atlas}/settings/actions`, {
          action: "save",
          kind: "variable",
          name: "1BAD",
          value: "x",
        });
      });
      await asked(`${atlas}/similar?similar=retry`, 200);
      await asked(`${atlas}/branches.json?q=ma`, 200);
      await asked(`${atlas}/releases/download/v1.0.0/atlas-linux.tar.gz`, 200);
      // The CI routes are named for the runs' ids, known once they're played: asked for by a path of
      // the same shape, then by their own.
      const job = (what: string): string => `${atlas}/actions/jobs/1/${what}`;
      const run = (what: string): string => `${atlas}/actions/runs/1/${what}`;
      await at(job("logs"), [seedCi], () =>
        asked(`${atlas}/actions/jobs/${ci.done.jobIds.test}/logs`, 200),
      );
      // Attempt 1's: the re-run's attempt 2 never finished (its test job was never played), and a
      // run's latest attempt still going has no logs ZIP (404), as the run page offers none.
      await at(run("logs"), [seedCi], () =>
        asked(`${atlas}/actions/runs/${ci.done.runId}/logs?attempt=1`, 200),
      );
      await at(job("live"), [seedCi], () =>
        asked(`${atlas}/actions/jobs/${ci.done.jobIds.test}/live`, 200),
      );
      // Neither was made by the seeded job: refused after the same calls.
      await at(job("summary"), [seedCi], () =>
        asked(`${atlas}/actions/jobs/${ci.done.jobIds.test}/summary`, 404),
      );
      await at(run("artifacts/1"), [seedCi], () =>
        asked(`${atlas}/actions/runs/${ci.done.runId}/artifacts/1`, 404),
      );
      await asked(`${atlas}/blob/main/README.md`, 302);
      await asked(`${atlas}/tree/main`, 302);
      await asked("/organizations/new", 200);
      await asked("/orgs/guild/teams", 200, [guild]);
      await asked("/settings/repositories", 200);
      await asked("/orgs/guild/settings/repositories", 200, [guild]);
      await asked("/orgs/guild/settings/audit-log?why=repository-made", 200, [
        guild,
      ]);
      await asked("/orgs/guild/settings/issue-types", 200, [guild]);
      // Billing and plans is a host with plans' (this serve has none): a 404 after the org and the
      // sign-in switches, as /settings/billing is. Its ceiling counts the plan and subscription too.
      await asked("/orgs/guild/settings/billing", 404, [guild]);
      // Secrets and variables (parity row #5): each level's list and new-secret form, and one secret's
      // form with what it's selected for (the most a page reads), then a refused save.
      await asked("/settings/codespaces", 200);
      await asked("/settings/codespaces/secrets/new", 200);
      await asked("/orgs/guild/settings/secrets/codespaces", 200, [guild]);
      await asked("/orgs/guild/settings/secrets/actions/new", 200, [guild]);
      await asked(`${atlas}/settings/secrets/actions`, 200);
      await asked(`${atlas}/settings/secrets/codespaces/new`, 200);
      await at("/settings/codespaces/secrets/new", [], async () => {
        await b.post("/settings/codespaces/secrets/new", {
          action: "save",
          name: "1BAD",
        });
      });
      await at(
        "/orgs/guild/settings/secrets/codespaces/new",
        [guild],
        async () => {
          await b.post("/orgs/guild/settings/secrets/codespaces/new", {
            action: "save",
            name: "1BAD",
          });
        },
      );
      await at(`${atlas}/settings/secrets/actions/new`, [], async () => {
        await b.post(`${atlas}/settings/secrets/actions/new`, {
          action: "save",
          name: "1BAD",
        });
      });
      await asked("/join", 303);
      // Their tails aren't ones these reads gave: refused, which costs the most.
      await asked("/-/read/events?after=none&wait=0", 410);
      await asked("/-/read/activity/ada?after=&wait=0", 410);
      const sid = "agent=ada%2Fada-runs&session=none";
      await asked(`/-/read/session?${sid}`, 404, [adaRuns]);
      // A comment box's read of an agent its draft mentions, with the page's cookie.
      await asked(
        "/-/read/reach?agent=ada%2Fada-runs&repo=acceptance%2Fatlas",
        200,
        [adaRuns],
      );
      await asked(`/-/read/transcript?${sid}&from=0`, 404, [adaRuns]);
      // Add item's # picker at its most: a repository's issues by words (the repository, then them).
      await asked("/-/read/pick?text=acceptance%2Fatlas%23fix", 200);
      // An agent's codespace page: the shell's calls alone, whatever its codespace holds.
      await asked("/agents/ada/ada-runs/codespace", 200, [adaRuns]);
      // An agent's machine: its id by its login, then its Account, which answers (asleep, or not its
      // person's) after the same two calls as an open one.
      await at("/-/machine/ls", [adaRuns], async () => {
        const machine = (
          await b.get("/-/machine/ls?agent=ada%2Fada-runs&path=")
        ).status;
        expect(
          machine === 404 || machine === 409,
          `/-/machine/ls: ${String(machine)}, not 404 or 409`,
        );
      });
      await at("/-/profile/ada", [], async () => {
        await browser().get("/-/profile/ada");
      });
      await at("/signin", [], async () => {
        const b2 = browser();
        await b2.post("/signin", { name: "ada", token: ada.token });
        await b2.post("/signin/out", { next: "/signin" });
      });
      budget.worstCase();
      for (const url of budget.urls()) await b.get(url);
      const { problems, table } = budget.report(!filtered);
      console.log(
        `  web subrequests, most seen / ceiling, per page:\n${table.replace(/^/gm, "    ")}`,
      );
      expect(problems.length === 0, problems.join("\n    "));
    },
  );

  await check(
    "what someone wrote is kept when its save is refused, signed out or another account's",
    async () => {
      const issues = "/acceptance/atlas/issues";
      const made = await b.post(`${issues}/new`, {
        title: "A comment that can't be saved",
        body: "",
      });
      const issue = (made.location ?? "").replace(/\?.*/, "");
      expect(
        made.status === 303 && issue.startsWith(`${issues}/`),
        `making the issue: ${made.status} ${made.location}`,
      );
      const words = "Lyon's accents are lost on import & nowhere else.";
      // As the box holds them: HTML's escapes undone.
      const drawn = (html: string) =>
        /<textarea[^>]*name="body"[^>]*>([\s\S]*?)<\/textarea>/
          .exec(html)?.[1]
          ?.replace(/&#(?:39|x27);/g, "'")
          .replaceAll("&amp;", "&");
      const shows = (p: Page, status: number, what: string) => {
        expect(
          p.status === status && p.location === null,
          `${what}: ${p.status} ${p.location}`,
        );
        expect(
          drawn(p.html)?.startsWith(words) === true,
          `${what}: the words aren't in its box`,
        );
      };
      const sendsAs = (html: string) =>
        /name="kept_as" value="(\d+)"/.exec(html)?.[1];
      // Refused: longer than a comment may be.
      const long = await b.post(
        issue,
        { action: "comment", body: words + "x".repeat(70_000) },
        true,
      );
      shows(long, 422, "too long");
      expect(
        sendsAs(long.html) !== undefined && long.html.includes("Send again"),
        "too long: no way to send it again",
      );
      const v = await audit(issue, long.html);
      expect(v.length === 0, v.join("\n    "));
      // Their session ended while they wrote.
      const c = browser();
      await c.post("/signin", { name: "ada", token: ada.token });
      const ended = browser(c.cookie.replace("githost_session=", ""));
      await c.post("/signin/out", { next: "/signin" });
      const form = { action: "comment", body: words };
      const out = await ended.post(issue, form, true);
      shows(out, 401, "signed out");
      const ada1 = sendsAs(out.html);
      expect(ada1 !== undefined, "signed out: whose words aren't known");
      // With no cookie at all, nobody knows whose they are: only to copy.
      const unknown = await browser().post(issue, form, true);
      shows(unknown, 401, "no session");
      expect(
        !unknown.html.includes("Send again"),
        "no session: offered to send as whoever signs in",
      );
      // Someone else signed in meanwhile: shown, not sent.
      const other = browser();
      await other.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const kept = { ...form, kept_as: ada1 };
      const asOther = await other.post(issue, kept, true);
      shows(asOther, 409, "another account");
      expect(
        !asOther.html.includes("Send again") &&
          !(await b.get(issue)).html.includes("nowhere else."),
        "another account: sent, or offered to",
      );
      // The account that wrote it: sent.
      const sent = await b.post(issue, kept, true);
      expect(
        sent.status === 303 && !(sent.location ?? "").includes("failed="),
        `sent again: ${sent.status} ${sent.location}`,
      );
      expect(
        (await b.get(issue)).html.includes("nowhere else."),
        "sent again: the comment isn't there",
      );
      // An issue that isn't there: the comment is refused, and kept.
      shows(await b.post(`${issues}/999999`, form, true), 422, "not found");
      // A script's own post is answered as ever.
      const script = await browser().post(issue, form);
      expect(
        script.status === 303 && (script.location ?? "").startsWith("/signin"),
        `a script's post: ${script.status} ${script.location}`,
      );
      // The words reach no log.
      expect(
        !readFileSync(join(tmp, "serve.log"), "utf8").includes("nowhere else."),
        "the words are in the server's log",
      );
    },
  );

  await check(
    "issue dependencies: marked on one issue, shown on both, gone from the list when the blocker closes",
    async () => {
      const issues = "/acceptance/atlas/issues";
      const open = async (title: string) => {
        const r = await b.post(`${issues}/new`, { title, body: "" });
        const n = /\/issues\/(\d+)/.exec(r.location ?? "")?.[1];
        expect(n !== undefined, `opening ${title}: ${r.status} ${r.location}`);
        return n;
      };
      const first = await open("Choose the index's format");
      const then = await open("Publish the index");
      const at = (n: string) => `${issues}/${n}`;
      const side = async (n: string, as = b) =>
        (await as.get(at(n))).html
          .split('id="side-parent"')[1]
          ?.split("</section>")[0] ?? "";
      const row = async () =>
        (await b.get(issues)).html
          .split('class="lr ')
          .find((x) => x.includes("Publish the index")) ?? "";
      const mark = (n: string, fields: Record<string, string>) =>
        b.post(at(n), { action: "dependency", ...fields });
      const r = await mark(then, { side: "blocked_by", issue: `#${first}` });
      expect(
        r.status === 303 && (r.location ?? "").includes("done="),
        `marking it: ${r.status} ${r.location}`,
      );
      expect(
        (await side(then)).includes("Choose the index") &&
          (await side(first)).includes("Publish the index"),
        "both issues say so",
      );
      const page = await b.get(at(then));
      expect(
        page.html.includes("marked this as blocked by"),
        "its conversation says who marked it",
      );
      const v = await audit(at(then), page.html);
      expect(v.length === 0, v.join("\n    "));
      expect((await row()).includes(">Blocked<"), "the list says Blocked");
      // Refused: itself, no such number, not a number. Said beside the field, with what was typed
      // still in it (the page answers the post itself), and a missing one named.
      for (const [bad, why] of [
        [then, ""],
        ["#999999", "There&#39;s no issue #999999 here that you can see."],
        ["0", ""],
      ] as const) {
        const no = await mark(then, { side: "blocked_by", issue: bad });
        const form =
          no.html.split('id="dep-blocked_by"')[1]?.split("</form>")[0] ?? "";
        expect(
          no.status === 422 &&
            no.html.includes(`value="${bad}"`) &&
            form.includes('class="side-err') &&
            (why === "" ||
              form.includes(why) ||
              form.includes(why.replace("&#39;", "'"))),
          `blocked by ${bad}: ${no.status} ${form.slice(0, 300)}`,
        );
      }
      // By its title: words that fit one issue mark it; several are offered to choose from, and
      // choosing marks that one; none is said, beside the field, with the words kept.
      const third = await open("Index the archive");
      // Titles are found through the cross-repository index, fed after the write: until it has them.
      const one = await until(
        () => mark(third, { side: "blocked_by", issue: "Choose the ind" }),
        (r) => (r.location ?? "").includes("done="),
        "the first issue found by its title",
      );
      expect(
        (one.location ?? "").includes("done=") &&
          (await side(third)).includes("Choose the index"),
        `by title: ${one.status} ${one.location}`,
      );
      const choices = (html: string) =>
        html.split('id="dep-blocked_by"')[1]?.split("</form>")[0] ?? "";
      const several = await until(
        () => mark(then, { side: "blocked_by", issue: "index" }),
        (r) => choices(r.html).includes(`name="pick" value="${third}"`),
        "the new issue found by its title",
      );
      const offered = choices(several.html);
      expect(
        several.status === 422 &&
          offered.includes(`name="pick" value="${third}"`) &&
          offered.includes(`name="pick" value="${first}"`) &&
          !offered.includes(`name="pick" value="${then}"`),
        `several titles: ${several.status} ${offered.slice(0, 400)}`,
      );
      const chosen = await mark(then, {
        side: "blocked_by",
        issue: "index",
        pick: third,
      });
      expect(
        (chosen.location ?? "").includes("done=") &&
          (await side(then)).includes("Index the archive"),
        `choosing one: ${chosen.status} ${chosen.location}`,
      );
      await mark(then, { side: "blocked_by", issue: third, off: "1" });
      const none = await mark(then, { side: "blocked_by", issue: "zzqx" });
      expect(
        none.status === 422 &&
          none.html.includes('value="zzqx"') &&
          /No other issue here has .zzqx. in its title/.test(none.html),
        `no title: ${none.status}`,
      );
      // A parent is named the same way: by words from its title, then taken off again.
      const parented = await b.post(at(third), {
        action: "parent",
        from: "",
        parent: "Publish the",
      });
      const under = await side(third);
      expect(
        (parented.location ?? "").includes("done=") &&
          under.includes("Sub-issue of") &&
          under.includes(`#${then}<`),
        `a parent by its title: ${parented.status} ${parented.location}`,
      );
      await b.post(at(third), { action: "parent", from: then, parent: "" });
      const reader = browser();
      await reader.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const read = await side(then, reader);
      expect(
        read.includes("Choose the index") && !read.includes("Mark as blocked"),
        "a reader sees it and can't change it",
      );
      // The blocker closes: still linked, and no longer Blocked.
      await b.post(at(first), { action: "close" });
      expect(!(await row()).includes(">Blocked<"), "closed: still Blocked");
      expect((await side(then)).includes("Closed:"), "closed: still linked");
      // Taken off from the other end.
      const off = await mark(first, {
        side: "blocking",
        issue: then,
        off: "1",
      });
      expect(
        (off.location ?? "").includes("done=") &&
          !(await side(then)).includes("Choose the index"),
        `taken off: ${off.status} ${off.location}`,
      );
    },
  );

  await check("sign out ends the session", async () => {
    const r = await b.post("/signin/out", { next: "/signin" });
    expect(
      r.status === 303 && r.location === "/signin",
      `got ${r.status} ${r.location}`,
    );
    const after = await b.get("/repos");
    expect(after.status === 303, `still signed in: ${after.status}`);
  });
} catch (e) {
  failures++;
  console.log(`FAIL setup: ${(e as Error).message}`);
  try {
    console.log(
      readFileSync(join(tmp, "serve.log"), "utf8")
        .trimEnd()
        .split("\n")
        .slice(-20)
        .join("\n"),
    );
  } catch {}
} finally {
  stop();
}
// WEB_PAGES=<file>: a whole run writes which checks request each page there (tests/web/pages.json, what
// a change's check runs for the pages it reaches); WEB_PAGES=- prints it between markers, for a run elsewhere.
const pagesOut = process.env.WEB_PAGES ?? "";
if (pagesOut !== "" && !filtered) {
  const json = `${JSON.stringify(budget.pages(), null, 2)}\n`;
  if (pagesOut === "-") console.log(`--- tests/web/pages.json\n${json}--- end`);
  else writeFileSync(pagesOut, json);
}
console.log(failures > 0 ? `\n${failures} failed` : "\nall passed");
process.exit(failures > 0 ? 1 : 0);
