#!/usr/bin/env node
// Rate limits end to end (docs/api/rate-limits.md "Rate limits"): GitHub's X-RateLimit-* headers, the
// primary limit (403, remaining 0) and its reset, free 304s and the 200-after-conditional's
// late charge (and its +1 subrequest), the secondary limit (429, Retry-After), owners' caps
// on their agents, the admin token's exemption, anonymous callers by IP (the ANON_LIMITER
// binding), GraphQL's points, git and /acceptance unthrottled, and Octokit's throttling plugin
// reacting to the headers.
//
// Tiny limits keep it fast, so it serves its own host with GITHOST_RATE_LIMITS (scripts/serve.ts
// passes it as RATE_LIMITS; tests only, never set in production): core 6, graphql 4, 3 writes a
// minute, 20 page views, a 30-second window. run.ts runs this as a child on a free port of its own.
//   node tests/api/limits.ts --serve        (or PORT=… against a host served with those limits)
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createWriteStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Octokit } from "@octokit/rest";
import { throttling } from "@octokit/plugin-throttling";
import { servePort } from "../port.ts";
import { auditCheck, installRecorder } from "./budget.ts";
import { must } from "./types.ts";
import type { CallOpts, Helpers, ShResult } from "./types.ts";
import { serveSlot } from "../../scripts/serve-slots.ts";

/** A principal made through POST /acceptance/agents or /api/users: its name and token. */
interface Account {
  name: string;
  token: string;
  id: number;
}
/** One bucket of GET /rate_limit. */
interface RateInfo {
  limit: number;
  used: number;
  remaining: number;
  reset: number;
}
interface RateLimitBody {
  rate: RateInfo;
  resources: { core: RateInfo; graphql: RateInfo };
}
/** An error body (GitHub-shaped): the message and where the docs are. */
interface ApiError {
  message: string;
  documentation_url: string;
}
/** An agent's or account's own rate-limit caps, as the owner's and the administrator's forms answer. */
interface RateCaps {
  rate_limit: unknown;
}
/** A throttling plugin callback's record. */
interface Seen {
  after: number;
  url: string;
}

export const LIMITS = {
  core: 6,
  graphql: 4,
  minute: 3,
  hour: 100,
  // Long enough that a loaded gate's slow requests stay inside one window: at 5 s, a run at
  // load saw counts start over mid-check ("used 0" after three counted calls). Only the primary
  // check waits a window out.
  windowS: 30,
  web: 20,
};

// An empty variable counts as unset.
const env = (k: string): string | undefined =>
  process.env[k] === "" ? undefined : process.env[k];
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(env("PORT") ?? 8792);
const TOKEN = env("ACCEPTANCE_TOKEN") ?? "api-test-token";
const BASE = `http://127.0.0.1:${PORT}`;
// Platform's subrequest audit holds this run's requests too (the rate-limit routes, conditional 200s at +1).
installRecorder(BASE);
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(
  join(env("GITHOST_TEST_TMP") ?? tmpdir(), "githost-limits-"),
);
console.log(`scratch: ${tmp}`);
let failures = 0;
let server: ChildProcess | null = null;
process.on("exit", () => {
  if (server !== null)
    try {
      process.kill(-server.pid!, "SIGTERM");
    } catch {}
  rmSync(tmp, { recursive: true, force: true });
});
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as [NodeJS.Signals, number][])
  process.once(sig, () => process.exit(code));

const expect: Helpers["expect"] = (c, msg) => {
  if (!c) throw new Error(msg);
};
const eq: Helpers["eq"] = (a, b, what) =>
  expect(
    JSON.stringify(a) === JSON.stringify(b),
    `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
  );
async function check(name: string, fn: () => unknown) {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd: string, args: string[], cwd?: string) =>
  new Promise<ShResult>((resolve) =>
    execFile(
      cmd,
      args,
      {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "T",
          GIT_AUTHOR_EMAIL: "t@x",
          GIT_COMMITTER_NAME: "T",
          GIT_COMMITTER_EMAIL: "t@x",
        },
      },
      (err, stdout, stderr) =>
        resolve({
          code: err !== null ? ((err.code as number | undefined) ?? 1) : 0,
          stdout,
          stderr,
        }),
    ),
  );
async function git(cwd: string, ...args: string[]) {
  const r = await sh("git", args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

async function call<T = unknown>(
  method: string,
  path: string,
  { auth = `Bearer ${TOKEN}`, body, headers = {} }: CallOpts = {},
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(auth !== null && auth !== "" ? { authorization: auth } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const h = (k: string) => res.headers.get(k);
  const rate = {
    limit: h("x-ratelimit-limit"),
    remaining: h("x-ratelimit-remaining"),
    used: h("x-ratelimit-used"),
    reset: h("x-ratelimit-reset"),
    resource: h("x-ratelimit-resource"),
  };
  return {
    status: res.status,
    json: json as T,
    text,
    headers: res.headers,
    rate,
    sub: Number(h("x-githost-subrequests")),
  };
}
async function ok<T = unknown>(
  method: string,
  path: string,
  opts?: CallOpts,
): Promise<T> {
  const r = await call<T>(method, path, opts);
  if (r.status >= 300)
    throw new Error(`${method} ${path} → ${r.status} ${r.text}`);
  return r.json;
}

async function serve() {
  const log = createWriteStream(join(tmp, "serve.log"));
  await serveSlot();
  const child = spawn("pnpm", ["acceptance:serve"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_RATE_LIMITS: JSON.stringify(LIMITS),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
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
      reject(new Error(`serve exited ${c}; see ${join(tmp, "serve.log")}`)),
    );
  });
  return child;
}

/** Wait for `who`'s window to end (its reset, in epoch seconds), plus a little. */
async function afterReset(reset: string | null) {
  const ms = Number(reset) * 1000 - Date.now() + 300;
  if (ms > 0) await sleep(ms);
}

async function main() {
  if (process.argv.includes("--serve")) server = await serve();
  const R = `rl${Date.now().toString(36)}`;
  const agent = async (n: string) =>
    ok<Account>("POST", "/acceptance/agents", { body: { name: `${n}-${R}` } });
  const bearer = (a: Account) => `Bearer ${a.token}`;
  const v3 = (p: string) => `/api/v3${p}`;

  await check(
    "headers on every /api/v3 answer (200, 404, 401) and GET /rate_limit, which is free",
    async () => {
      const a = await agent("hdr");
      const r = await call("GET", v3("/user"), { auth: bearer(a) });
      eq(
        [
          r.status,
          r.rate.limit,
          r.rate.remaining,
          r.rate.used,
          r.rate.resource,
        ],
        [200, "6", "5", "1", "core"],
        "GET /user",
      );
      expect(
        Math.abs(Number(r.rate.reset) - (Date.now() / 1000 + LIMITS.windowS)) <
          3,
        `reset ${r.rate.reset} is the window's end in epoch seconds`,
      );
      const nf = await call("GET", v3("/repos/acceptance/nope-nothing"), {
        auth: bearer(a),
      });
      eq([nf.status, nf.rate.used], [404, "2"], "a 404 counts and says so");
      const no = await call("GET", v3("/no/such/route"), { auth: bearer(a) });
      eq([no.status, no.rate.used], [404, "3"], "an unknown path counts too");
      const rl = await call<RateLimitBody>("GET", v3("/rate_limit"), {
        auth: bearer(a),
      });
      eq(
        [rl.status, rl.rate.used],
        [200, "3"],
        "GET /rate_limit costs nothing",
      );
      eq(
        Object.keys(rl.json.resources).sort(),
        ["core", "graphql"],
        "resources",
      );
      eq(
        [rl.json.rate.limit, rl.json.rate.used, rl.json.rate.remaining],
        [6, 3, 3],
        "rate",
      );
      eq(
        [rl.json.resources.graphql.limit, rl.json.resources.graphql.used],
        [LIMITS.graphql, 0],
        "graphql",
      );
      eq(rl.json.resources.core, rl.json.rate, "rate is core");
      const anon = await call("GET", v3("/user"), { auth: null });
      eq(
        [anon.status, anon.rate.resource, anon.rate.limit],
        [401, "core", "60"],
        "anonymous 401 has the anonymous limit",
      );
    },
  );

  await check(
    "primary limit: 403 with GitHub's message, X-RateLimit-Remaining 0 and Retry-After; reset starts a new window",
    async () => {
      const a = await agent("prim");
      const me = await ok<Account>("GET", v3("/user"), { auth: bearer(a) });
      for (let i = 2; i <= LIMITS.core; i++)
        eq(
          (await call("GET", v3("/user"), { auth: bearer(a) })).rate.remaining,
          String(LIMITS.core - i),
          `request ${i}`,
        );
      const r = await call<ApiError>("GET", v3("/user"), { auth: bearer(a) });
      eq(
        [r.status, r.rate.remaining, r.rate.used],
        [403, "0", String(LIMITS.core)],
        "refused, not counted",
      );
      expect(
        r.json.message.startsWith(
          `API rate limit exceeded for user ID ${me.id}.`,
        ),
        `message: ${r.json.message}`,
      );
      expect(
        r.json.documentation_url.includes("rate-limits"),
        "documentation_url",
      );
      expect(Number(r.headers.get("retry-after")) >= 1, "retry-after");
      // A refusal (not the 200 this expects) has no `rate`.
      const rl = await call<Partial<RateLimitBody>>("GET", v3("/rate_limit"), {
        auth: bearer(a),
      });
      eq(
        [rl.status, rl.json.rate?.remaining],
        [200, 0],
        "GET /rate_limit answers at 0",
      );
      // Conditional requests are refused too once nothing remains.
      eq(
        (
          await call("GET", v3("/user"), {
            auth: bearer(a),
            headers: { "if-none-match": 'W/"x"' },
          })
        ).status,
        403,
        "conditional at 0",
      );
      // GraphQL is its own bucket.
      const g = await call<{ data?: { viewer?: { login: string } } }>(
        "POST",
        "/api/graphql",
        { auth: bearer(a), body: { query: "query { viewer { login } }" } },
      );
      eq(
        [g.status, g.json.data?.viewer?.login, g.rate.resource, g.rate.used],
        [200, a.name, "graphql", "1"],
        "graphql still answers",
      );
      await afterReset(r.rate.reset);
      const n = await call("GET", v3("/user"), { auth: bearer(a) });
      eq(
        [n.status, n.rate.used, n.rate.remaining],
        [200, "1", String(LIMITS.core - 1)],
        "a new window",
      );
      expect(Number(n.rate.reset) > Number(r.rate.reset), "a later reset");
    },
  );

  await check(
    "conditional requests: 304s are free; a 200 is charged 1 afterwards (+1 subrequest)",
    async () => {
      const a = await agent("cond");
      const first = await call("GET", v3("/user"), { auth: bearer(a) });
      const etag = first.headers.get("etag");
      expect(etag !== null && etag !== "", "an ETag");
      for (let i = 0; i < LIMITS.core + 2; i++) {
        const r = await call("GET", v3("/user"), {
          auth: bearer(a),
          headers: { "if-none-match": etag },
        });
        eq([r.status, r.rate.used], [304, "1"], `304 #${i + 1}`);
        eq(r.sub, first.sub, "a 304 makes the 200's calls");
      }
      const changed = await call("GET", v3("/user"), {
        auth: bearer(a),
        headers: { "if-none-match": 'W/"stale"' },
      });
      eq(
        [changed.status, changed.rate.used],
        [200, "2"],
        "200 after a conditional",
      );
      eq(changed.sub, first.sub + 1, "the late charge is one more subrequest");
      const ims = await call("GET", v3("/user"), {
        auth: bearer(a),
        headers: { "if-modified-since": new Date(0).toUTCString() },
      });
      eq(
        [ims.status, ims.rate.used],
        [200, "3"],
        "If-Modified-Since: the same",
      );
      const rl = await ok<RateLimitBody>("GET", v3("/rate_limit"), {
        auth: bearer(a),
      });
      eq(rl.rate.used, 3, "the late charges are stored");
    },
  );

  await check(
    "secondary limit: content-creating writes past 3 a minute get 429 with Retry-After",
    async () => {
      const a = await agent("sec");
      for (let i = 0; i < LIMITS.minute; i++)
        eq(
          (
            await call("PATCH", v3("/user"), {
              auth: bearer(a),
              body: { bio: `b${i}` },
            })
          ).status,
          200,
          `write ${i + 1}`,
        );
      const r = await call<ApiError>("PATCH", v3("/user"), {
        auth: bearer(a),
        body: { bio: "one too many" },
      });
      eq(r.status, 429, "refused");
      expect(
        /secondary rate limit/.test(r.json.message),
        `message: ${r.json.message}`,
      );
      const after = Number(r.headers.get("retry-after"));
      expect(after >= 1 && after <= 60, `retry-after ${after}`);
      eq(
        r.rate.remaining,
        String(LIMITS.core - LIMITS.minute),
        "the primary isn't charged for it",
      );
      eq(
        (await call("GET", v3("/user"), { auth: bearer(a) })).status,
        200,
        "reads go on",
      );
      const m = await call("POST", "/api/graphql", {
        auth: bearer(a),
        body: {
          query:
            'mutation { addComment(input: {subjectId: "x", body: "y"}) { clientMutationId } }',
        },
      });
      eq(m.status, 429, "a GraphQL mutation is a write too");
    },
  );

  await check(
    "owners cap their agents (PATCH /user/agents/:login, the org form); only an administrator sets more than the default",
    async () => {
      const pia = await ok<Account>("POST", "/api/users", {
        body: { login: `pia-${R}` },
      });
      // pia makes more than 6 requests and 3 writes a minute here: her caps go up, as tests/api/unthrottle.ts does.
      await ok("PATCH", v3(`/admin/users/${pia.name}/rate_limit`), {
        body: { rate_limit: { core: 100, writes_per_minute: 100 } },
      });
      const made = await call<{ login: string }>("POST", v3("/user/agents"), {
        auth: bearer(pia),
        body: { login: `pia-bot-${R}` },
      });
      eq(made.status, 201, "agent");
      const bot = made.json.login;
      eq(bot, `${pia.name}/pia-bot-${R}`, "the agent's full login");
      const tok = (
        await ok<{ token: string }>(
          "POST",
          v3(`/users/${encodeURIComponent(bot)}/tokens`),
          {
            auth: bearer(pia),
            body: { name: "t", permissions: { metadata: "read" } },
          },
        )
      ).token;
      const set = await call(
        "PATCH",
        v3(`/user/agents/${encodeURIComponent(bot)}`),
        {
          auth: bearer(pia),
          body: { rate_limit: { core: 2 } },
        },
      );
      eq(
        [set.status, set.json],
        [200, { login: bot, rate_limit: { core: 2 } }],
        "set",
      );
      eq(
        (
          await call("PATCH", v3(`/user/agents/${encodeURIComponent(bot)}`), {
            auth: bearer(pia),
            body: { rate_limit: { core: LIMITS.core + 1 } },
          })
        ).status,
        422,
        "over the default",
      );
      const other = await ok<Account>("POST", "/api/users", {
        body: { login: `oli-${R}` },
      });
      eq(
        (
          await call("PATCH", v3(`/user/agents/${encodeURIComponent(bot)}`), {
            auth: bearer(other),
            body: { rate_limit: { core: 1 } },
          })
        ).status,
        404,
        "someone else's agent",
      );
      const r1 = await call("GET", v3("/user"), { auth: `Bearer ${tok}` });
      eq(
        [r1.status, r1.rate.limit, r1.rate.remaining],
        [200, "2", "1"],
        "capped",
      );
      await call("GET", v3("/user"), { auth: `Bearer ${tok}` });
      eq(
        (await call("GET", v3("/user"), { auth: `Bearer ${tok}` })).status,
        403,
        "refused at its cap",
      );
      eq(
        (
          await call<RateCaps>(
            "PATCH",
            v3(`/user/agents/${encodeURIComponent(bot)}`),
            {
              auth: bearer(pia),
              body: { rate_limit: null },
            },
          )
        ).json.rate_limit,
        null,
        "cleared",
      );
      eq(
        (await call("GET", v3("/user"), { auth: `Bearer ${tok}` })).rate.limit,
        String(LIMITS.core),
        "back to the default",
      );
      // The org form: the administrator on the acceptance org, within the defaults.
      const acc = await agent("capped");
      await ok("GET", v3("/users/acceptance")); // the built-in org exists once anything asks for it (agents.ts ownerOf doesn't)
      const org = await call<RateCaps>(
        "PATCH",
        v3(`/orgs/acceptance/agents/${acc.name}`),
        { body: { rate_limit: { graphql: 1 } } },
      );
      eq([org.status, org.json.rate_limit], [200, { graphql: 1 }], "org form");
      eq(
        (
          await call("PATCH", v3(`/orgs/acceptance/agents/${acc.name}`), {
            body: { rate_limit: { core: 100 } },
          })
        ).status,
        422,
        "org form: not above the default",
      );
      // The site administrator's form (any account) sets more, and the secondary limit's too; nobody else may.
      eq(
        (
          await call("PATCH", v3(`/admin/users/${acc.name}/rate_limit`), {
            auth: bearer(pia),
            body: { rate_limit: { core: 100 } },
          })
        ).status,
        403,
        "not an administrator",
      );
      eq(
        (
          await call("PATCH", v3(`/user/agents/${encodeURIComponent(bot)}`), {
            auth: bearer(pia),
            body: { rate_limit: { writes_per_minute: 1 } },
          })
        ).status,
        422,
        "owners don't set the secondary limit",
      );
      const adm = await call<RateCaps>(
        "PATCH",
        v3(`/admin/users/${acc.name}/rate_limit`),
        { body: { rate_limit: { core: 100, writes_per_minute: 1 } } },
      );
      eq(
        [adm.status, adm.json.rate_limit],
        [200, { core: 100, writes_per_minute: 1 }],
        "admin form sets more",
      );
      const r = await call("GET", v3("/user"), { auth: bearer(acc) });
      eq([r.rate.limit, r.rate.remaining], ["100", "99"], "the raised cap");
      eq(
        (
          await call("PATCH", v3("/user"), {
            auth: bearer(acc),
            body: { bio: "1" },
          })
        ).status,
        200,
        "one write a minute",
      );
      eq(
        (
          await call("PATCH", v3("/user"), {
            auth: bearer(acc),
            body: { bio: "2" },
          })
        ).status,
        429,
        "the admin's secondary cap",
      );
    },
  );

  await check(
    "browsing the UI doesn't count: its server side calls the API through the UiApi entrypoint",
    async () => {
      const ivy = await ok<Account>("POST", "/api/users", {
        body: { login: `ivy-${R}` },
      });
      const before = (
        await ok<RateLimitBody>("GET", v3("/rate_limit"), { auth: bearer(ivy) })
      ).rate.used;
      const s = await ok<{ session: string }>("POST", "/api/session", {
        auth: null,
        body: { name: ivy.name, token: ivy.token },
      });
      const cookie = `githost_session=${s.session}`;
      // Each page reads /api/v3 (tokens: GET /user/tokens; agents: GET /user/agents); more pages than the limit.
      for (let i = 0; i < LIMITS.core + 2; i++)
        for (const page of ["/settings/tokens", "/settings/agents"]) {
          const r = await fetch(BASE + page, { headers: { cookie } });
          await r.text();
          eq(r.status, 200, `${page} #${i + 1}`);
        }
      eq(
        (
          await ok<RateLimitBody>("GET", v3("/rate_limit"), {
            auth: bearer(ivy),
          })
        ).rate.used,
        before,
        "X-RateLimit-Used unchanged",
      );
      eq(
        (await call("GET", v3("/user"), { auth: bearer(ivy) })).status,
        200,
        "the API still answers",
      );
    },
  );

  await check(
    "an agent scraping the UI's pages meets the page-view limit: a 429 githost page with Retry-After",
    async () => {
      const a = await agent("scrape");
      const s = await ok<{ session: string }>("POST", "/api/session", {
        auth: null,
        body: { name: a.name, token: a.token },
      });
      const cookie = `githost_session=${s.session}`;
      const page = async () => {
        const r = await fetch(BASE + "/settings/tokens", {
          headers: { cookie },
        });
        return {
          status: r.status,
          retry: r.headers.get("retry-after"),
          type: r.headers.get("content-type"),
          html: await r.text(),
        };
      };
      // The bucket's window is LIMITS.windowS from its first page. One page at a time, a loaded
      // machine renders fewer than LIMITS.web pages in a window, which then rolls over and is never
      // filled (seen at load 100+). So ask in bursts of more than the limit, all in flight at
      // once: each is charged as it starts (the page's first call), so a burst fills one window
      // however slowly the pages render. Burst until refused (for up to 2 minutes); a burst
      // straddling a rollover is followed by one inside a single window.
      let first = null,
        served = 0,
        asked = 0;
      const until = Date.now() + 120_000;
      let started = 0;
      while (first === null && Date.now() < until) {
        started = Date.now();
        const burst = await Promise.all(
          Array.from({ length: LIMITS.web + 5 }, page),
        );
        for (const p of burst) {
          asked++;
          if (p.status === 429) {
            first ??= p;
            continue;
          }
          eq(p.status, 200, `page ${asked}`);
          served++;
        }
      }
      expect(first !== null, `never limited in ${asked} pages`);
      // At least the limit's worth went through before (and beside) the first refusal.
      expect(
        served >= LIMITS.web,
        `limited after ${served} pages; the limit is ${LIMITS.web}`,
      );
      expect(Number(first.retry) >= 1, `Retry-After: ${first.retry}`);
      expect(
        /^text\/html/.test(first.type ?? ""),
        `content-type ${first.type}`,
      );
      expect(
        /<title>Too many requests/.test(first.html) &&
          /pages are paused for/.test(first.html),
        "githost's 429 page",
      );
      // A form post is an action, not browsing: it isn't charged or refused, so nothing typed is lost.
      const post = await fetch(BASE + "/settings/tokens", {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie,
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "action=create&name=",
      });
      const html = await post.text();
      eq(post.status, 200, "a form post past the limit");
      expect(/Give the token a name/.test(html), "the form's own answer");
      // Still paused, while the refusal's window surely lasts (it began no earlier than the burst).
      const paused = await page();
      if (Date.now() < started + (Number(first.retry) - 1) * 1000)
        eq(paused.status, 429, "pages are still paused");
      else
        console.log(
          `  limits: skipped "pages are still paused": the refusal's window may have ended (${Date.now() - started} ms since the burst began; Retry-After ${first.retry})`,
        );
      // The API is a separate limit: still open to the agent.
      eq(
        (await call("GET", v3("/user"), { auth: bearer(a) })).status,
        200,
        "the API answers",
      );
    },
  );

  await check("the admin token is exempt", async () => {
    for (let i = 0; i < LIMITS.core + 3; i++) {
      const r = await call<RateLimitBody>("GET", v3("/rate_limit"));
      eq(
        [r.status, r.rate.remaining],
        [200, String(LIMITS.core)],
        `admin #${i + 1}`,
      );
    }
    for (let i = 0; i < LIMITS.minute + 1; i++)
      eq(
        (await call("GET", v3("/users/acceptance"))).status,
        200,
        "admin reads",
      );
  });

  await check(
    "anonymous callers are limited per IP (60 a minute, the ANON_LIMITER binding)",
    async () => {
      const ip = {
        "cf-connecting-ip": `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`,
      };
      // The binding counts in fixed 60 s windows aligned to the wall clock (miniflare's
      // RateLimiterObject), so a window may roll over while this runs and start
      // the count again: one fixed count of requests flakes under load. Ask until refused (for up
      // to 3 minutes): never before the 61st request, and some window always fills.
      let r: Awaited<ReturnType<typeof call<ApiError>>>,
        n = 0;
      const until = Date.now() + 180_000;
      do {
        r = await call<ApiError>("GET", v3("/users/acceptance"), {
          auth: null,
          headers: ip,
        });
        n++;
      } while (r.status === 200 && Date.now() < until);
      expect(r.status !== 200, `never refused in ${n} requests`);
      expect(n > 60, `refused at request ${n}: before the limit of 60`);
      eq(
        [r.status, r.rate.remaining, r.rate.limit],
        [403, "0", "60"],
        "refused",
      );
      expect(
        r.json.message.startsWith(
          "API rate limit exceeded for your IP address.",
        ),
        r.json.message,
      );
      eq(
        (
          await call("GET", v3("/users/acceptance"), {
            auth: null,
            headers: { "cf-connecting-ip": "10.250.0.1" },
          })
        ).status,
        200,
        "another IP",
      );
      // No CF-Connecting-IP: from inside (the web UI's server side), not limited.
      eq(
        (await call("GET", v3("/users/acceptance"), { auth: null })).status,
        200,
        "from inside",
      );
    },
  );

  await check(
    "git is charged as the API is (H4): it counts, and an agent at its limit is refused git too; /acceptance stays unthrottled",
    async () => {
      const a = await agent("git");
      const repo = `rl-${R}`;
      await ok("POST", "/acceptance/repos", {
        body: { name: repo, writers: [a.name], readers: [] },
      });
      const url = `http://${a.name}:${encodeURIComponent(a.token)}@127.0.0.1:${PORT}/${repo}.git`;
      const w = join(tmp, "w");
      await git(tmp, "init", "-q", "-b", "main", w);
      writeFileSync(join(w, "f.txt"), "0\n");
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "c0");
      const before = (
        await ok<RateLimitBody>("GET", v3("/rate_limit"), { auth: bearer(a) })
      ).rate;
      await git(w, "push", "-q", url, "main");
      const after = (
        await ok<RateLimitBody>("GET", v3("/rate_limit"), { auth: bearer(a) })
      ).rate;
      // info/refs and receive-pack, 1 each (or the push outlasted the 5 s test window).
      expect(
        after.reset !== before.reset || after.used === before.used + 2,
        `a push counts 2 (before ${JSON.stringify(before)}, after ${JSON.stringify(after)})`,
      );
      let last: Awaited<ReturnType<typeof call>> | undefined;
      for (let i = 0; i <= LIMITS.core; i++)
        last = await call("GET", v3("/user"), { auth: bearer(a) });
      eq(last!.status, 403, "the API refuses it");
      const refused = await sh("git", ["ls-remote", url], tmp);
      expect(
        refused.code !== 0 && /rate limit exceeded/.test(refused.stderr),
        `git refused in GitHub's words: ${refused.code} ${refused.stderr}`,
      );
      eq(
        (await ok<unknown[]>("GET", `/acceptance/repos/${repo}/log`)).length,
        1,
        "/acceptance answers",
      );
    },
  );

  await check(
    "GraphQL: points per query, refused past the limit with the graphql resource",
    async () => {
      const a = await agent("gql");
      const q = { query: "query { viewer { login } }" };
      for (let i = 1; i <= LIMITS.graphql; i++)
        eq(
          (await call("POST", "/api/graphql", { auth: bearer(a), body: q }))
            .rate.used,
          String(i),
          `query ${i}`,
        );
      const r = await call<ApiError>("POST", "/api/graphql", {
        auth: bearer(a),
        body: q,
      });
      eq(
        [r.status, r.rate.resource, r.rate.remaining],
        [403, "graphql", "0"],
        "refused",
      );
      expect(
        /API rate limit exceeded for user ID/.test(r.json.message),
        r.json.message,
      );
      eq(
        (await call("GET", v3("/user"), { auth: bearer(a) })).status,
        200,
        "core is its own bucket",
      );
    },
  );

  await check(
    "Octokit's throttling plugin reacts to the headers: onRateLimit (primary), onSecondaryRateLimit (secondary)",
    async () => {
      const a = await agent("octo");
      const seen: { primary: Seen[]; secondary: Seen[] } = {
        primary: [],
        secondary: [],
      };
      const Throttled = Octokit.plugin(throttling);
      const octo = new Throttled({
        auth: a.token,
        baseUrl: `${BASE}/api/v3`,
        throttle: {
          onRateLimit: (after, options) => (
            seen.primary.push({ after, url: options.url }),
            false
          ),
          onSecondaryRateLimit: (after, options) => (
            seen.secondary.push({ after, url: options.url }),
            false
          ),
        },
      });
      for (let i = 0; i < LIMITS.core; i++)
        await octo.rest.users.getAuthenticated();
      const err = await octo.rest.users
        .getAuthenticated()
        .catch((e: { status: number }) => e);
      eq(err.status, 403, "refused");
      eq(seen.primary.length, 1, "onRateLimit called once");
      const primary = must(seen.primary[0], "onRateLimit call");
      expect(primary.after >= 0, `retry after ${primary.after}`);
      const b = await agent("octo2");
      const octo2 = new Throttled({
        auth: b.token,
        baseUrl: `${BASE}/api/v3`,
        throttle: {
          onRateLimit: () => false,
          onSecondaryRateLimit: (after, options) => (
            seen.secondary.push({ after, url: options.url }),
            false
          ),
        },
      });
      for (let i = 0; i < LIMITS.minute; i++)
        await octo2.request("PATCH /user", { bio: `o${i}` });
      const e2 = await octo2
        .request("PATCH /user", { bio: "again" })
        .catch((e: { status: number }) => e);
      eq(e2.status, 429, "secondary");
      eq(seen.secondary.length, 1, "onSecondaryRateLimit called once");
      const secondary = must(seen.secondary[0], "onSecondaryRateLimit call");
      expect(secondary.after >= 1, `retry after ${secondary.after}`);
    },
  );

  await auditCheck({ check, expect });
  console.log(failures > 0 ? `${failures} failed` : "all passed");
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
