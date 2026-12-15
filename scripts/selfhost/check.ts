#!/usr/bin/env node
// `pnpm selfhost:check`: after `pnpm selfhost --acceptance`, check the deployed instance from the
// operator's machine, and print a summary to paste: pass or fail per check, its time, the
// x-githost-subrequests counts, and the failing output. The summary holds no secret: the
// ACCEPTANCE_TOKEN is read from the instance's githost-gateway.<env>.env and never printed, and
// every value from the secrets folder, and every agent token made here, is redacted from all
// output before it's shown.
//
//   pnpm selfhost:check --host staging.example.com --env staging [--secrets-dir DIR] [--url URL]
//                       [--no-battery] [--no-large] [--bucket NAME] [--account ID]
//
// The checks (projects/selfhost first-deploy.md's table, the parts no browser is needed for):
//   healthz; an import's part straight to R2 (the gateway's R2 S3 credentials); CI secrets kept (CI_SECRETS_KEYS set); the packs bucket's R2 lifecycle rules (scripts/selfhost/lifecycle.ts), read with `cf`
//   through the operator's sign-in (the bucket and account are githost.config.jsonc's unless
//   given); /internal/ closed; the battery (tests/battery/run.ts); a small push, then
//   x-githost-subrequests on a clone's refs, a push's refs and a page; a shallow clone (wakes an
//   engine); a ~90 MB push (timed) and a ~110 MB one (413 expected); subrequests on the large
//   repository; and last, since it spends this machine's anonymous allowance, the rate limiter:
//   up to 70 quick anonymous API requests, one of them answered 403 after the 60th.
// Node built-ins, the git binary, and the workspace's `cf` for the lifecycle rules.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { realCf } from "./cf.ts";
import { DEFAULTS, loadConfig } from "./config.ts";
import { root } from "./images.ts";
import {
  covered,
  describe as describeRule,
  LIFECYCLE,
  type LifecycleRule,
} from "./lifecycle.ts";
import { defaultSecretsDir, envFileName, readEnvFile } from "./secrets.ts";

const { values: flags } = parseArgs({
  options: {
    host: { type: "string" },
    env: { type: "string", default: "prod" },
    "secrets-dir": { type: "string" },
    url: { type: "string" },
    battery: { type: "boolean", default: true },
    large: { type: "boolean", default: true },
    bucket: { type: "string" },
    account: { type: "string" },
  },
  allowNegative: true,
});

const out = (s = "") => process.stdout.write(`${s}\n`);
const die = (s: string): never => {
  process.stderr.write(`✗ ${s}\n`);
  process.exit(2);
};

if (flags.host === undefined && flags.url === undefined)
  die("--host <hostname> (or --url) names the instance to check.");
const base = (flags.url ?? `https://${flags.host}`).replace(/\/+$/, "");
const secretsDir = flags["secrets-dir"] ?? defaultSecretsDir();
const keysFile = join(secretsDir, envFileName("gateway", flags.env as "prod"));
const kept = readEnvFile(keysFile);
const token = kept.ACCEPTANCE_TOKEN ?? "";
if (token === "")
  die(
    `${keysFile} has no ACCEPTANCE_TOKEN: deploy with \`pnpm selfhost --acceptance --env ${flags.env}\` first.`,
  );

/** Every secret this run knows of: none of them may reach the summary. */
const secrets = new Set<string>(
  [
    ...Object.values(kept),
    ...Object.values(
      readEnvFile(join(secretsDir, envFileName("auth", flags.env as "prod"))),
    ),
  ].filter((v) => v.length >= 6),
);
const redact = (s: string): string => {
  let r = s;
  for (const v of secrets) r = r.split(v).join("<redacted>");
  return r;
};

interface Result {
  name: string;
  ok: boolean | null;
  ms: number;
  detail: string;
}
const results: Result[] = [];
async function check(
  name: string,
  fn: () => Promise<string | { ok: boolean | null; detail: string }>,
): Promise<void> {
  const t = Date.now();
  let r: Result;
  try {
    const v = await fn();
    r =
      typeof v === "string"
        ? { name, ok: true, ms: Date.now() - t, detail: v }
        : { name, ms: Date.now() - t, ...v };
  } catch (e) {
    r = { name, ok: false, ms: Date.now() - t, detail: (e as Error).message };
  }
  r.detail = redact(r.detail);
  results.push(r);
  out(
    `${r.ok === null ? "NOTE" : r.ok ? "PASS" : "FAIL"} ${name} (${(r.ms / 1000).toFixed(1)} s) ${r.detail.split("\n")[0] ?? ""}`,
  );
}

const admin = { authorization: `Bearer ${token}` };
async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { ...admin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok)
    throw new Error(
      `POST ${path}: ${r.status} ${(await r.text()).slice(0, 300)}`,
    );
  return (await r.json()) as T;
}

/** git, with the agent's credentials in a header only (never in a URL, a remote or the output). */
function git(
  args: string[],
  opts: { cwd?: string; auth?: string } = {},
): Promise<{ code: number; text: string }> {
  return new Promise((resolve) => {
    const pre =
      opts.auth !== undefined
        ? ["-c", `http.extraHeader=Authorization: Basic ${opts.auth}`]
        : [];
    execFile(
      "git",
      [...pre, ...args],
      {
        cwd: opts.cwd,
        maxBuffer: 64 << 20,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (e, stdout, stderr) =>
        resolve({
          code: e === null ? 0 : typeof e.code === "number" ? e.code : 1,
          text: `${stdout}${stderr}`,
        }),
    );
  });
}

/** x-githost-subrequests of one GET. */
async function subrequests(path: string, auth?: string): Promise<string> {
  const r = await fetch(`${base}${path}`, {
    headers: auth !== undefined ? { authorization: `Basic ${auth}` } : {},
  });
  await r.arrayBuffer();
  return `${r.status} subrequests=${r.headers.get("x-githost-subrequests") ?? "none"}`;
}

/** A page as a signed-in browser sees it: pages take a session cookie, never Basic. */
async function pageSubrequests(path: string, cookie: string): Promise<string> {
  const r = await fetch(`${base}${path}`, { headers: { cookie } });
  await r.arrayBuffer();
  return `${r.status} subrequests=${r.headers.get("x-githost-subrequests") ?? "none"}`;
}

const work = mkdtempSync(join(tmpdir(), "githost-check-"));
const run = randomBytes(3).toString("hex");
try {
  out(`githost check: ${base}, ${new Date().toISOString()}`);

  await check("healthz", async () => {
    const r = await fetch(`${base}/healthz`);
    const t = (await r.text()).trim();
    if (r.status !== 200 || !/^ok\b/.test(t))
      throw new Error(`${r.status} ${t.slice(0, 200)}`);
    return t.slice(0, 80);
  });
  // The instance's own config names the bucket and account, when this checkout deployed it.
  const cfg = {
    ...DEFAULTS,
    ...loadConfig(join(root, "githost.config.jsonc")),
  };
  const bucket = flags.bucket ?? `${cfg.prefix}-packs`;
  const account = flags.account ?? cfg.accountId;
  const local = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(base);
  await check(`R2 lifecycle on ${bucket}`, async () => {
    if (local) return { ok: null, detail: "a local serve has no R2 bucket" };
    const r = await realCf({
      accountId: account !== undefined && account !== "" ? account : undefined,
    }).run(["r2", "buckets", "lifecycle", "get", bucket]);
    if (r.code !== 0)
      throw new Error(
        `cf r2 buckets lifecycle get ${bucket}: ${r.stderr.trim()}`,
      );
    const { rules = [] } = JSON.parse(r.stdout) as { rules?: LifecycleRule[] };
    const missing = LIFECYCLE.filter((w) => !covered(rules, w));
    if (missing.length > 0)
      throw new Error(
        `missing (rerun \`pnpm selfhost\` to put it back): ${missing.map(describeRule).join("; ")}`,
      );
    return LIFECYCLE.map(describeRule).join("; ");
  });
  await check("internal routes closed", async () => {
    // A real internal route: bare /internal/ is a page path the web UI answers (a login's page).
    const r = await fetch(`${base}/internal/mirror/sync`, {
      method: "POST",
      redirect: "manual",
    });
    await r.arrayBuffer();
    // A deploy answers 404; a local serve, with no engine binding, 403. Either is closed.
    if (r.status !== 404 && r.status !== 403)
      throw new Error(`answered ${r.status}: open`);
    return String(r.status);
  });

  // An agent and two repositories of this run's own.
  const name = `check-${run}`;
  const agent = await post<{ name: string; token: string }>(
    "/acceptance/agents",
    { name },
  );
  secrets.add(agent.token);
  const auth = Buffer.from(`${agent.name}:${agent.token}`).toString("base64");
  secrets.add(auth);
  // The agent's session, for pages (POST /api/session; the cookie is a credential like the token).
  const session = await fetch(`${base}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name: agent.name, token: agent.token }),
  });
  if (session.status !== 201)
    throw new Error(`POST /api/session answered ${session.status}`);
  const { session: sessionToken } = (await session.json()) as {
    session: string;
  };
  secrets.add(sessionToken);
  const cookie = `githost_session=${sessionToken}`;
  const small = await post<{ url: string }>("/acceptance/repos", {
    name: `check-small-${run}`,
    writers: [name],
    readers: [],
  });
  const repoPath = new URL(small.url).pathname.replace(/\.git$/, "");

  const src = join(work, "small");
  await check("push, small", async () => {
    await git(["init", "-q", "-b", "main", src]);
    writeFileSync(join(src, "README.md"), `check ${run}\n`);
    await git(["-C", src, "add", "."]);
    await git([
      "-C",
      src,
      "-c",
      "user.name=check",
      "-c",
      "user.email=check@example.com",
      "commit",
      "-qm",
      "check",
    ]);
    const r = await git(["-C", src, "push", "-q", small.url, "main"], { auth });
    if (r.code !== 0) throw new Error(r.text);
    return "pushed";
  });
  // An import by parts straight to R2 (apps/gateway/src/imports.ts): the gateway presigns with
  // its R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, so a 200 with an ETag from R2 proves them. The
  // part is a bundle of what was just pushed, so completing it changes no ref.
  await check("import, a part straight to R2 (R2 S3 credentials)", async () => {
    const apiRepo =
      repoPath.split("/").length === 2 ? `/acceptance${repoPath}` : repoPath;
    const api = `${base}/api/repos${apiRepo}/imports`;
    const headers = { authorization: `Basic ${auth}` };
    const bundle = join(work, "small.bundle");
    const b = await git(["-C", src, "bundle", "create", bundle, "main"]);
    if (b.code !== 0) throw new Error(b.text);
    const start = await fetch(api, { method: "POST", headers });
    const started = (await start.json()) as {
      id?: string;
      direct?: boolean;
    };
    if (start.status !== 201 || started.id === undefined)
      throw new Error(`POST imports answered ${start.status}`);
    if (started.direct !== true)
      throw new Error(
        "direct: false: the gateway has no R2 S3 credentials (rerun `pnpm selfhost`)",
      );
    const p = await fetch(`${api}/${started.id}/parts/1`, { headers });
    const { url } = (await p.json()) as { url?: string };
    if (p.status !== 200 || url === undefined)
      throw new Error(`GET parts/1 answered ${p.status}`);
    secrets.add(url);
    const put = await fetch(url, {
      method: "PUT",
      body: readFileSync(bundle),
    });
    const putText = await put.text();
    const etag = put.headers.get("etag");
    if (put.status !== 200 || etag === null)
      throw new Error(
        `R2 answered the presigned PUT ${put.status} ${putText.slice(0, 200)}`,
      );
    const done = await fetch(`${api}/${started.id}/complete`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ parts: [{ partNumber: 1, etag }] }),
    });
    const doneText = await done.text();
    if (done.status !== 200)
      throw new Error(
        `complete answered ${done.status} ${doneText.slice(0, 200)}`,
      );
    return "direct: true; R2 took the presigned part (200, ETag); completed";
  });
  // CI secrets are kept sealed under CI_SECRETS_KEYS (apps/gateway/src/ci/at-rest.ts); an instance
  // without it answers 503 here. One secret stored and read back, through the API `gh` uses.
  await check("CI secrets kept (CI_SECRETS_KEYS set)", async () => {
    // An acceptance repository's git path is `/<name>`; the API names it `acceptance/<name>`.
    const apiRepo =
      repoPath.split("/").length === 2 ? `/acceptance${repoPath}` : repoPath;
    const api = `${base}/api/v3/repos${apiRepo}/actions/secrets`;
    const headers = {
      authorization: `Basic ${auth}`,
      "content-type": "application/json",
    };
    const key = await fetch(`${api}/public-key`, { headers });
    const keyText = await key.text();
    if (key.status !== 200)
      throw new Error(
        `public-key answered ${key.status} ${keyText.slice(0, 200)}`,
      );
    const put = await fetch(`${api}/CHECK_SECRET`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ value: run }),
    });
    const putText = await put.text();
    if (put.status !== 201 && put.status !== 204)
      throw new Error(`PUT answered ${put.status} ${putText.slice(0, 200)}`);
    const got = await fetch(`${api}/CHECK_SECRET`, { headers });
    await got.arrayBuffer();
    if (got.status !== 200) throw new Error(`GET answered ${got.status}`);
    return "public key 200, a secret stored and listed";
  });
  await check("subrequests: clone refs, small", () =>
    subrequests(`${repoPath}.git/info/refs?service=git-upload-pack`, auth),
  );
  await check("subrequests: push refs, small", () =>
    subrequests(`${repoPath}.git/info/refs?service=git-receive-pack`, auth),
  );
  await check("subrequests: page, small", () =>
    pageSubrequests(repoPath, cookie),
  );
  await check("shallow clone (wakes an engine)", async () => {
    const r = await git(
      ["clone", "-q", "--depth", "1", small.url, join(work, "shallow")],
      { auth },
    );
    if (r.code !== 0) throw new Error(r.text);
    return "cloned";
  });

  if (flags.large) {
    const big = await post<{ url: string }>("/acceptance/repos", {
      name: `check-large-${run}`,
      writers: [name],
      readers: [],
    });
    const bigPath = new URL(big.url).pathname.replace(/\.git$/, "");
    const push = async (mb: number, dir: string) => {
      await git(["init", "-q", "-b", "main", dir]);
      // Random bytes: incompressible, so the request body is about this size.
      writeFileSync(join(dir, "blob.bin"), randomBytes(mb << 20));
      await git(["-C", dir, "add", "."]);
      await git([
        "-C",
        dir,
        "-c",
        "user.name=check",
        "-c",
        "user.email=check@example.com",
        "commit",
        "-qm",
        `${mb} MB`,
      ]);
      // Each to a branch of its own: an unrelated history pushed onto main, which the 90 MB push
      // already holds, is refused as non-fast-forward before any of it is sent.
      return git(["-C", dir, "push", "-q", big.url, `main:refs/heads/b${mb}`], {
        auth,
      });
    };
    await check("push, about 90 MB (default edge settings)", async () => {
      const r = await push(90, join(work, "b90"));
      if (r.code !== 0) throw new Error(r.text);
      return "pushed";
    });
    await check("push over 100 MB is refused (413)", async () => {
      const r = await push(110, join(work, "b110"));
      if (r.code === 0)
        throw new Error("accepted: the edge's 100 MB cap didn't apply");
      if (!/413|too large/i.test(r.text))
        return {
          ok: null,
          detail: `refused, but not with 413: ${r.text.slice(0, 400)}`,
        };
      return "413";
    });
    await check("subrequests: clone refs, large", () =>
      subrequests(`${bigPath}.git/info/refs?service=git-upload-pack`, auth),
    );
    await check("subrequests: page, large", () =>
      pageSubrequests(bigPath, cookie),
    );
  }

  if (flags.battery)
    await check(
      "battery (tests/battery)",
      () =>
        new Promise((resolve) => {
          execFile(
            process.execPath,
            [join(root, "tests/battery/run.ts")],
            {
              cwd: root,
              maxBuffer: 256 << 20,
              env: {
                ...process.env,
                BATTERY_URL: base,
                ACCEPTANCE_TOKEN: token,
                BATTERY_LOCK: "0",
              },
            },
            (e, stdout, stderr) => {
              const text = redact(`${stdout}${stderr}`);
              const lines = text.split("\n");
              const fails = lines.filter((l) => l.startsWith("FAIL"));
              const tally =
                lines.find((l) => /^\d+ passed, \d+ failed/.test(l)) ??
                "no tally";
              resolve({
                ok: e === null,
                detail: [
                  tally,
                  ...fails,
                  ...(e !== null && fails.length === 0 ? lines.slice(-30) : []),
                ].join("\n"),
              });
            },
          );
        }),
    );

  // Last: it uses up this machine's anonymous allowance for a minute. On the API, where anonymous
  // callers are limited (60 a minute; the front page is the web UI's and isn't). Cloudflare's
  // rate-limiting binding counts approximately, so the 403 may come a request or two late.
  await check(
    "rate limiter: a 403 after 60 quick anonymous requests",
    async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 70; i++) {
        const r = await fetch(`${base}/api/v3/meta`);
        await r.arrayBuffer();
        statuses.push(r.status);
        if (r.status === 403) break;
      }
      const first403 = statuses.indexOf(403);
      // A local serve has no rate limiter binding: nothing to check there.
      if (first403 < 0 && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(base))
        return {
          ok: null,
          detail: "no 403 in 70: a local serve has no rate limiter",
        };
      if (first403 < 0)
        throw new Error(
          `none of 70 answered 403 (last: ${String(statuses.at(-1))})`,
        );
      return `403 at request ${first403 + 1}`;
    },
  );
} catch (e) {
  out(`FAIL setup: ${redact((e as Error).message)}`);
  results.push({
    name: "setup",
    ok: false,
    ms: 0,
    detail: redact((e as Error).message),
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((r) => r.ok === false);
out("\n---- summary (no secrets; paste this) ----");
const notes = results.filter((r) => r.ok === null).length;
out(
  `${base}  ${results.filter((r) => r.ok === true).length}/${results.length - notes} passed${notes > 0 ? `, ${notes} noted` : ""}`,
);
for (const r of results)
  out(
    `${r.ok === null ? "NOTE" : r.ok ? "PASS" : "FAIL"}  ${(r.ms / 1000).toFixed(1).padStart(6)} s  ${r.name}: ${r.detail.split("\n")[0] ?? ""}`,
  );
for (const r of failed) {
  out(`\n## ${r.name}`);
  out(r.detail.split("\n").slice(0, 60).join("\n"));
}
out(
  "\nBy hand (a browser): the claim link, sign-in, CI isolation after claiming.",
);
process.exit(failed.length > 0 ? 1 : 0);
