#!/usr/bin/env node
// Rate limits end to end on the system (docs/api/rate-limits.md): GitHub's X-RateLimit-* headers, the
// primary limit (403, remaining 0), free 304s and the 200-after-conditional's late charge, the
// secondary limit (429, Retry-After), owners' caps on their agents, anonymous callers by IP (the
// AnonLimiter binding), GraphQL's points, git charged as the API is, /acceptance unthrottled, and
// Octokit's throttling plugin reacting to the headers.
//
// The accounts it tests have tiny caps (CAPS), set through the administrator's form
// (PATCH /api/v3/admin/users/:login/rate_limit), so the system runs as it's deployed. A window is an
// hour, so none ends here: auth's own tests (apps/auth/test) move the clock past one. A page view's
// 429 is web's (apps/web/test/ui.test.ts).
//   node tests/api/limits.ts --serve
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Octokit } from "@octokit/rest";
import { throttling } from "@octokit/plugin-throttling";
import { servePort } from "../port.ts";
import { startSystem, type System } from "./system.ts";
import { must } from "./types.ts";
import type { CallOpts, Helpers, ShResult } from "./types.ts";

/** An agent of the acceptance interface's, at CAPS. */
interface Account {
  name: string;
  token: string;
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

/** What the accounts under test are capped at. */
const CAPS = { core: 6, graphql: 4, writes_per_minute: 3 };
/** The defaults (docs/api/rate-limits.md), and the primary window, in seconds. */
const DEFAULT_CORE = 5000;
const WINDOW_S = 3600;

// An empty variable counts as unset.
const env = (k: string): string | undefined =>
  process.env[k] === "" ? undefined : process.env[k];
if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/limits.ts --serve");
  process.exit(2);
}
const PORT = await servePort();
const TOKEN = env("ACCEPTANCE_TOKEN") ?? "api-test-token";
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(
  join(env("GITHOST_TEST_TMP") ?? tmpdir(), "githost-limits-"),
);
console.log(`scratch: ${tmp}`);
let failures = 0;
process.on("exit", () => {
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
  { auth = null, body, headers = {} }: CallOpts = {},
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

async function main() {
  const system: System = await startSystem({ tmp, port: PORT, token: TOKEN });
  const R = `rl${Date.now().toString(36)}`;
  const agent = async (n: string): Promise<Account> => {
    const a = await system.acceptanceAgent(`${n}-${R}`);
    await system.cap(a.login, CAPS);
    return { name: a.login, token: a.token };
  };
  const bearer = (a: { readonly token: string }) => `Bearer ${a.token}`;
  const v3 = (p: string) => `/api/v3${p}`;
  /** A repository of the acceptance interface's that `a` writes; its full name. */
  const repoOf = async (kind: string, a: Account): Promise<string> => {
    const name = `${kind}-${R}`;
    await ok("POST", "/acceptance/repos", {
      auth: `Bearer ${TOKEN}`,
      body: {
        name,
        writers: [a.name.replace("acceptance-agents/", "")],
        readers: [],
      },
    });
    return `acceptance/${name}`;
  };

  /** A content-creating write: `a` opens an issue on a repository it writes. */
  const openIssue = (repo: string, a: Account, title: string) =>
    call<ApiError>("POST", v3(`/repos/${repo}/issues`), {
      auth: bearer(a),
      body: { title },
    });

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
        Math.abs(Number(r.rate.reset) - (Date.now() / 1000 + WINDOW_S)) < 3,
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
        [CAPS.graphql, 0],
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
    "primary limit: 403 with GitHub's message, X-RateLimit-Remaining 0 and Retry-After; GET /rate_limit and graphql still answer",
    async () => {
      const a = await agent("prim");
      const me = await ok<{ id: number }>("GET", v3("/user"), {
        auth: bearer(a),
      });
      for (let i = 2; i <= CAPS.core; i++)
        eq(
          (await call("GET", v3("/user"), { auth: bearer(a) })).rate.remaining,
          String(CAPS.core - i),
          `request ${i}`,
        );
      const r = await call<ApiError>("GET", v3("/user"), { auth: bearer(a) });
      eq(
        [r.status, r.rate.remaining, r.rate.used],
        [403, "0", String(CAPS.core)],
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
    },
  );

  await check(
    "conditional requests: 304s are free; a 200 is charged 1 afterwards",
    async () => {
      const a = await agent("cond");
      const path = v3(`/repos/${await repoOf("cond", a)}`);
      const first = await call("GET", path, { auth: bearer(a) });
      const etag = first.headers.get("etag");
      expect(etag !== null && etag !== "", "an ETag");
      for (let i = 0; i < CAPS.core + 2; i++) {
        const r = await call("GET", path, {
          auth: bearer(a),
          headers: { "if-none-match": etag },
        });
        eq([r.status, r.rate.used], [304, "1"], `304 #${i + 1}`);
      }
      const changed = await call("GET", path, {
        auth: bearer(a),
        headers: { "if-none-match": 'W/"stale"' },
      });
      eq(
        [changed.status, changed.rate.used],
        [200, "2"],
        "200 after a conditional",
      );
      const ims = await call("GET", path, {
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
      const repo = await repoOf("sec", a);
      for (let i = 0; i < CAPS.writes_per_minute; i++)
        eq((await openIssue(repo, a, `w${i}`)).status, 201, `write ${i + 1}`);
      const r = await openIssue(repo, a, "one too many");
      eq(r.status, 429, "refused");
      expect(
        /secondary rate limit/.test(r.json.message),
        `message: ${r.json.message}`,
      );
      const after = Number(r.headers.get("retry-after"));
      expect(after >= 1 && after <= 60, `retry-after ${after}`);
      eq(
        r.rate.remaining,
        String(CAPS.core - CAPS.writes_per_minute),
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
      const pia = await system.person(`pia-${R}`);
      const bot = (await system.agentOf(pia, "bot")).login;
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
        [200, { login: bot, rate_limit: { core: 2, graphql: null } }],
        "set",
      );
      eq(
        (
          await call("PATCH", v3(`/user/agents/${encodeURIComponent(bot)}`), {
            auth: bearer(pia),
            body: { rate_limit: { core: DEFAULT_CORE + 1 } },
          })
        ).status,
        422,
        "over the default",
      );
      const other = await system.person(`oli-${R}`);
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
        String(DEFAULT_CORE),
        "back to the default",
      );
      // The org form: an owner of the org, within the defaults.
      const org = `org-${R}`;
      await ok("POST", v3("/admin/organizations"), {
        auth: bearer(system.admin),
        body: { login: org },
      });
      // pia owns it too: the administrator, who made it, may set anything.
      await ok("PUT", v3(`/orgs/${org}/memberships/${pia.login}`), {
        auth: bearer(system.admin),
        body: { role: "admin" },
      });
      await ok("PATCH", v3(`/user/memberships/orgs/${org}`), {
        auth: `Bearer ${pia.session}`,
        body: { state: "active" },
      });
      await ok("POST", v3(`/orgs/${org}/agents`), {
        auth: bearer(system.admin),
        body: { name: "helper" },
      });
      const capHelper = (
        rate_limit: unknown,
        as: { readonly token: string } = pia,
      ) =>
        call<RateCaps>("PATCH", v3(`/orgs/${org}/agents/helper`), {
          auth: bearer(as),
          body: { rate_limit },
        });
      const helped = await capHelper({ graphql: 1 });
      eq(
        [helped.status, helped.json.rate_limit],
        [200, { core: null, graphql: 1 }],
        "org form",
      );
      eq(
        (await capHelper({ core: DEFAULT_CORE + 1 })).status,
        422,
        "org form: not above the default",
      );
      const strange = (await capHelper({ graphql: 1 }, other)).status;
      expect(
        strange === 403 || strange === 404,
        `org form: not an owner's: ${strange}`,
      );
      const acc = await agent("capped");
      // The site administrator's form (any account) sets more, and the secondary limit's too; nobody else may.
      eq(
        (
          await call(
            "PATCH",
            v3(`/admin/users/${encodeURIComponent(acc.name)}/rate_limit`),
            {
              auth: bearer(pia),
              body: { rate_limit: { core: 100 } },
            },
          )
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
        v3(`/admin/users/${encodeURIComponent(acc.name)}/rate_limit`),
        {
          auth: bearer(system.admin),
          body: { rate_limit: { core: 100, writes_per_minute: 1 } },
        },
      );
      eq(
        [adm.status, adm.json.rate_limit],
        [
          200,
          {
            core: 100,
            graphql: null,
            writes_per_minute: 1,
            writes_per_hour: null,
          },
        ],
        "admin form sets more",
      );
      const r = await call("GET", v3("/user"), { auth: bearer(acc) });
      eq([r.rate.limit, r.rate.remaining], ["100", "99"], "the raised cap");
      const repo = await repoOf("capped", acc);
      eq((await openIssue(repo, acc, "1")).status, 201, "one write a minute");
      eq(
        (await openIssue(repo, acc, "2")).status,
        429,
        "the admin's secondary cap",
      );
    },
  );

  await check(
    "browsing the UI doesn't count: a page isn't an API request",
    async () => {
      const ivy = await system.person(`ivy-${R}`);
      await system.cap(ivy.login, CAPS);
      const before = (
        await ok<RateLimitBody>("GET", v3("/rate_limit"), { auth: bearer(ivy) })
      ).rate.used;
      const cookie = `githost_session=${ivy.session}`;
      // More pages than the API's limit.
      for (let i = 0; i < CAPS.core + 2; i++)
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
    "anonymous callers are limited per IP (60 a minute, the AnonLimiter binding)",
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
        r = await call<ApiError>("GET", v3("/users/root"), {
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
          await call("GET", v3("/users/root"), {
            auth: null,
            headers: { "cf-connecting-ip": "10.250.0.1" },
          })
        ).status,
        200,
        "another IP",
      );
      // No CF-Connecting-IP: from inside (the web UI's server side), not limited.
      eq(
        (await call("GET", v3("/users/root"), { auth: null })).status,
        200,
        "from inside",
      );
    },
  );

  await check(
    "git is charged as the API is (H4): it counts, and an agent at its limit is refused git too; /acceptance stays unthrottled",
    async () => {
      const a = await agent("git");
      const repo = await repoOf("git", a);
      const url = system.remote(repo, { login: a.name, token: a.token });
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
      // info/refs and receive-pack, 1 each: the credential goes with the first request.
      eq(after.used, before.used + 2, "a push counts 2");
      let last: Awaited<ReturnType<typeof call>> | undefined;
      for (let i = 0; i <= CAPS.core; i++)
        last = await call("GET", v3("/user"), { auth: bearer(a) });
      eq(last!.status, 403, "the API refuses it");
      const refused = await sh("git", ["ls-remote", url], tmp);
      expect(
        // docs/api/rate-limits.md: git is refused in words it prints, saying how long to wait.
        refused.code !== 0 && /rate limit/i.test(refused.stderr),
        `git refused in GitHub's words: ${refused.code} ${refused.stderr}`,
      );
      eq(
        (
          await ok<unknown[]>(
            "GET",
            `/acceptance/repos/${repo.replace("acceptance/", "")}/log`,
            { auth: `Bearer ${TOKEN}` },
          )
        ).length,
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
      for (let i = 1; i <= CAPS.graphql; i++)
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
      for (let i = 0; i < CAPS.core; i++)
        await octo.rest.users.getAuthenticated();
      const err = await octo.rest.users
        .getAuthenticated()
        .catch((e: { status: number }) => e);
      eq(err.status, 403, "refused");
      eq(seen.primary.length, 1, "onRateLimit called once");
      const primary = must(seen.primary[0], "onRateLimit call");
      expect(primary.after >= 0, `retry after ${primary.after}`);
      const b = await agent("octo2");
      const [owner = "", repo = ""] = (await repoOf("octo2", b)).split("/");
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
      for (let i = 0; i < CAPS.writes_per_minute; i++)
        await octo2.rest.issues.create({ owner, repo, title: `o${i}` });
      const e2 = await octo2.rest.issues
        .create({ owner, repo, title: "again" })
        .catch((e: { status: number }) => e);
      eq(e2.status, 429, "secondary");
      eq(seen.secondary.length, 1, "onSecondaryRateLimit called once");
      const secondary = must(seen.secondary[0], "onSecondaryRateLimit call");
      expect(secondary.after >= 1, `retry after ${secondary.after}`);
    },
  );

  await system.stop();
  console.log(failures > 0 ? `${failures} failed` : "all passed");
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
