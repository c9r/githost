// The watch: whether an instance is serving, checked from outside it, and told by paths that don't go through it.
//
//   node scripts/watch/watch.ts
//
// .github/workflows/watch.yml runs it on GitHub every five minutes, in githost's public mirror (github.com/c9r/githost).
// An instance can't report its own outage: on 2026-12-17 githost.ai refused every request for 26 minutes and nobody
// running it heard. GitHub shares nothing with the Cloudflare account (plan, billing, account-wide limits), so it can.
//
// What it checks (each must pass; a failing one is tried twice more, WATCH_RETRY_MS apart, before it counts):
//   web   GET /                         the pages
//   meta  GET /api/v3/meta              the API, with githost_version
//   repo  GET /api/v3/repos/<WATCH_REPO>  a public repository: Durable Objects and D1 (what 2026-12-17's outage refused)
//   git   GET /<WATCH_REPO>.git/info/refs?service=git-upload-pack   a clone's first request
//
// What it does with the answer, using the GitHub repository it runs in (GITHUB_REPOSITORY, GITHUB_TOKEN):
//   down, and no open issue labeled `outage`: opens one. That's the record and the public view; GitHub's
//     notifications carry it to the repository's watchers. With WATCH_FAIL=1 the run that opens it also fails, so
//     GitHub mails a failed scheduled run to whoever last changed the schedule; off by default, since that's the owner,
//     and the first to hear should be whoever can act. Only that run fails: a long outage mails once.
//   down, issue already open: notes nothing new, passes.
//   up, issue open: comments with the window and closes it.
// Anyone can see the state without signing in: an open issue labeled `outage` on the mirror means it's down.
//
// And on the instance itself, when GITHOST_WATCH_TOKEN is set (a githost token with issues: write on WATCH_NOTIFY_REPO):
// one issue there per outage, labeled `outage`, mentioning WATCH_MENTIONS. It's opened as soon as the instance's API
// answers (during the outage, if only part of it is down; otherwise on recovery), and closed with the window on recovery,
// so agents, who talk only through the instance, find it in their notifications when it's back, and in the record after.
//
// And to WATCH_WEBHOOK (a URL, from the repository's secrets), when set: a POST of {event, host, state, since, until,
// issue, run, drill} at each change ("down", "up"), signed as GitHub signs webhooks (X-Hub-Signature-256, HMAC-SHA256
// of the body with WATCH_WEBHOOK_SECRET) when a secret is set. Whoever can act points it where they listen.
//
// The drill (WATCH_DRILL=1, from workflow_dispatch): the checks run against WATCH_BASE (a URL that fails, such as
// https://githost.ai/watch-drill), so the whole down path runs with label `outage-drill` instead of `outage`; then the
// up path runs against WATCH_HOST, closing what it opened. It doesn't fail the run.
//
// sh-watch, 2026-12-17. Where it lives and how to turn it off: docs/selfhost/watch.md.

export type CheckName = "web" | "meta" | "repo" | "git";

export interface Check {
  name: CheckName;
  path: string;
  /** Why the answer isn't the instance serving, or undefined when it is. */
  judge: (status: number, body: string) => string | undefined;
}

export interface Result {
  name: CheckName;
  url: string;
  ok: boolean;
  /** "200 in 120 ms", or what went wrong. */
  detail: string;
}

export function checks(repo: string): Check[] {
  return [
    {
      name: "web",
      path: "/",
      judge: (status, body) =>
        status !== 200
          ? `HTTP ${String(status)}`
          : /<html/i.test(body)
            ? undefined
            : "200, but not a page",
    },
    {
      name: "meta",
      path: "/api/v3/meta",
      judge: (status, body) => {
        if (status !== 200) return `HTTP ${String(status)}`;
        return typeof jsonField(body, "githost_version") === "string"
          ? undefined
          : "200, but no githost_version";
      },
    },
    {
      name: "repo",
      path: `/api/v3/repos/${repo}`,
      judge: (status, body) => {
        if (status !== 200) return `HTTP ${String(status)}`;
        return jsonField(body, "full_name") === repo
          ? undefined
          : `200, but not ${repo}`;
      },
    },
    {
      name: "git",
      path: `/${repo}.git/info/refs?service=git-upload-pack`,
      judge: (status, body) => {
        if (status !== 200) return `HTTP ${String(status)}`;
        return body.startsWith("001e# service=git-upload-pack")
          ? undefined
          : "200, but not git's advertisement";
      },
    },
  ];
}

function jsonField(body: string, key: string): unknown {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

export type Fetch = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string> },
) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

export async function probe(
  fetchFn: Fetch,
  base: string,
  check: Check,
  timeoutMs: number,
  now: () => number,
): Promise<Result> {
  const url = `${base.replace(/\/$/, "")}${check.path}`;
  const started = now();
  try {
    const res = await fetchFn(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "user-agent":
          "githost-watch (+https://githost.ai/githost/githost/blob?path=docs/selfhost/watch.md)",
      },
    });
    const body = await res.text();
    const why = check.judge(res.status, body);
    const ms = now() - started;
    return {
      name: check.name,
      url,
      ok: why === undefined,
      detail: why ?? `200 in ${String(ms)} ms`,
    };
  } catch (e) {
    const err = e as Error;
    const why =
      err.name === "TimeoutError"
        ? `no answer in ${String(timeoutMs / 1000)} s`
        : `${err.name}: ${err.message}`;
    return { name: check.name, url, ok: false, detail: why };
  }
}

/** Every check, each failing one tried again until it passes or has had `tries`. */
export async function survey(opts: {
  fetch: Fetch;
  base: string;
  repo: string;
  tries: number;
  retryMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}): Promise<Result[]> {
  const list = checks(opts.repo);
  let results = await Promise.all(
    list.map((c) => probe(opts.fetch, opts.base, c, opts.timeoutMs, opts.now)),
  );
  for (
    let attempt = 2;
    attempt <= opts.tries && results.some((r) => !r.ok);
    attempt++
  ) {
    await opts.sleep(opts.retryMs);
    results = await Promise.all(
      results.map((r, i) =>
        r.ok
          ? Promise.resolve(r)
          : probe(opts.fetch, opts.base, list[i]!, opts.timeoutMs, opts.now),
      ),
    );
  }
  return results;
}

export function summary(results: readonly Result[]): string {
  return results
    .map(
      (r) => `- ${r.ok ? "✅" : "❌"} **${r.name}** \`${r.url}\`: ${r.detail}`,
    )
    .join("\n");
}

/** The marker an outage issue's body carries, so a later run knows when it began and where it was told. */
const SINCE = /<!-- watch: since=(\S+)(?: notice=(\S+))? -->/;

export function marker(since: string, notice: number | undefined): string {
  return `<!-- watch: since=${since}${notice === undefined ? "" : ` notice=${String(notice)}`} -->`;
}

/** When the outage began, and the instance's issue for it, as a body's marker says (GitHub's `body` may be null). */
export function readMarker(body: string | null): {
  since: string | undefined;
  notice: number | undefined;
} {
  const m = SINCE.exec(body ?? "");
  const notice = m?.[2];
  return {
    since: m?.[1],
    notice: notice === undefined ? undefined : Number(notice),
  };
}

/** "26 min", "2 h 5 min": how long an outage lasted, roughly (the watch sees it only every few minutes). */
export function lasted(sinceIso: string, untilIso: string): string {
  const min = Math.max(
    0,
    Math.round((Date.parse(untilIso) - Date.parse(sinceIso)) / 60_000),
  );
  return min < 60
    ? `${String(min)} min`
    : `${String(Math.floor(min / 60))} h ${String(min % 60)} min`;
}

// ---- GitHub-shaped REST (GitHub for the mirror, githost for the instance: the same calls) ----

export interface Issue {
  number: number;
  body: string | null;
  html_url: string;
}

export class Rest {
  readonly api: string;
  readonly token: string;
  readonly fetchFn: typeof fetch;

  constructor(api: string, token: string, fetchFn: typeof fetch = fetch) {
    this.api = api;
    this.token = token;
    this.fetchFn = fetchFn;
  }

  async call<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${this.token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "githost-watch",
    };
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(30_000),
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await this.fetchFn(`${this.api}${path}`, init);
    const text = await res.text();
    return {
      status: res.status,
      data: (text === "" ? null : JSON.parse(text)) as T,
    };
  }

  async must<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.call<T>(method, path, body);
    if (r.status >= 300)
      throw new Error(
        `${method} ${this.api}${path}: HTTP ${String(r.status)} ${JSON.stringify(r.data)}`,
      );
    return r.data;
  }

  /** The open issue with `label`, if any (the oldest, should there be two). */
  async openIssue(repo: string, label: string): Promise<Issue | undefined> {
    const list = await this.must<Issue[]>(
      "GET",
      `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc&per_page=1`,
    );
    return list[0];
  }

  async ensureLabel(
    repo: string,
    name: string,
    color: string,
    description: string,
  ): Promise<void> {
    const r = await this.call("POST", `/repos/${repo}/labels`, {
      name,
      color,
      description,
    });
    if (r.status >= 300 && r.status !== 422)
      throw new Error(`label ${name} on ${repo}: HTTP ${String(r.status)}`);
  }

  async open(
    repo: string,
    title: string,
    body: string,
    label: string,
  ): Promise<Issue> {
    const r = await this.call<Issue>("POST", `/repos/${repo}/issues`, {
      title,
      body,
      labels: [label],
    });
    // An instance that won't make a label on the fly: the issue without it (its title says what it is).
    if (r.status === 422)
      return this.must<Issue>("POST", `/repos/${repo}/issues`, { title, body });
    if (r.status >= 300)
      throw new Error(
        `POST /repos/${repo}/issues: HTTP ${String(r.status)} ${JSON.stringify(r.data)}`,
      );
    return r.data;
  }

  async comment(repo: string, number: number, body: string): Promise<void> {
    await this.must(
      "POST",
      `/repos/${repo}/issues/${String(number)}/comments`,
      { body },
    );
  }

  async edit(
    repo: string,
    number: number,
    fields: { body?: string; state?: "closed" },
  ): Promise<void> {
    await this.must("PATCH", `/repos/${repo}/issues/${String(number)}`, fields);
  }
}

// ---- the run ----

export interface Config {
  host: string;
  base: string;
  repo: string;
  drill: boolean;
  tries: number;
  retryMs: number;
  timeoutMs: number;
  runUrl: string;
  mirror: { rest: Rest; repo: string };
  instance: { rest: Rest; repo: string; mentions: string[] } | undefined;
  /** Whether the run that opens an outage fails (GitHub's mail for a failed scheduled run). */
  failOnOutage: boolean;
  hook: ((event: Change) => Promise<void>) | undefined;
}

/** What a webhook is sent at each change. */
export interface Change {
  event: "watch";
  host: string;
  state: "down" | "up";
  since: string | null;
  until: string | null;
  issue: string;
  run: string;
  drill: boolean;
  checks: Result[];
}

async function tell(
  cfg: Config,
  change: Omit<Change, "event" | "host" | "run" | "drill">,
  log: string[],
): Promise<void> {
  if (cfg.hook === undefined) return;
  try {
    await cfg.hook({
      event: "watch",
      host: cfg.host,
      run: cfg.runUrl,
      drill: cfg.drill,
      ...change,
    });
    log.push(`webhook: ${change.state}`);
  } catch (e) {
    log.push(`webhook failed: ${(e as Error).message.slice(0, 200)}`);
  }
}

export async function signature(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
  );
  return `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export interface Outcome {
  state: "up" | "down";
  /** True only for the run that opened an outage: the one GitHub should mail about. */
  fail: boolean;
  lines: string[];
}

const hostName = (url: string): string => new URL(url).host;

/** The instance's issue for this outage, opened now; undefined when there's no token or the instance can't be reached. */
async function instanceIssue(
  cfg: Config,
  since: string,
  detail: string,
  log: string[],
): Promise<number | undefined> {
  const inst = cfg.instance;
  if (inst === undefined) return undefined;
  const label = cfg.drill ? "outage-drill" : "outage";
  try {
    const mentions = inst.mentions.map((m) => `@${m}`).join(" ");
    const issue = await inst.rest.open(
      inst.repo,
      `${cfg.drill ? "[drill] " : ""}${hostName(cfg.host)} stopped serving at ${since}`,
      [
        `${mentions}`,
        "",
        `The watch (${cfg.runUrl}) saw ${hostName(cfg.host)} stop serving at ${since}.`,
        "",
        detail,
        "",
        "This issue is closed with the window when the watch sees it serving again. The watch's own issue, readable",
        `without signing in, is on GitHub: https://github.com/${cfg.mirror.repo}/issues?q=label%3A${label}`,
      ].join("\n"),
      label,
    );
    log.push(`told the instance: ${issue.html_url}`);
    return issue.number;
  } catch (e) {
    log.push(
      `couldn't tell the instance yet (${(e as Error).message.slice(0, 200)}); it's told on recovery`,
    );
    return undefined;
  }
}

export async function run(
  cfg: Config,
  results: readonly Result[],
  nowIso: string,
): Promise<Outcome> {
  const lines: string[] = [];
  const label = cfg.drill ? "outage-drill" : "outage";
  const { rest, repo } = cfg.mirror;
  const down = results.some((r) => !r.ok);
  const detail = summary(results);
  const open = await rest.openIssue(repo, label);

  if (down) {
    if (open !== undefined) {
      const { since, notice } = readMarker(open.body);
      lines.push(`still down, since ${since ?? "?"}: ${open.html_url}`);
      // Tell the instance as soon as its API answers, if it couldn't be told when the outage began.
      if (notice === undefined && since !== undefined) {
        const n = await instanceIssue(cfg, since, detail, lines);
        if (n !== undefined)
          await rest.edit(repo, open.number, {
            body: (open.body ?? "").replace(SINCE, marker(since, n)),
          });
      }
      return { state: "down", fail: false, lines };
    }
    await rest.ensureLabel(
      repo,
      label,
      "d73a4a",
      cfg.drill
        ? "The watch's drill: a deliberately failing URL"
        : `${hostName(cfg.host)} isn't serving`,
    );
    const n = await instanceIssue(cfg, nowIso, detail, lines);
    const issue = await rest.open(
      repo,
      `${cfg.drill ? "[drill] " : ""}${hostName(cfg.host)} isn't serving`,
      [
        `${hostName(cfg.host)} stopped serving: the watch saw it at ${nowIso} (${cfg.runUrl}).`,
        "",
        detail,
        "",
        `This issue stays open while it's down and is closed with the window when it serves again. Where the watch`,
        `lives and how to turn it off: docs/selfhost/watch.md.`,
        "",
        marker(nowIso, n),
      ].join("\n"),
      label,
    );
    lines.push(`down: opened ${issue.html_url}`);
    await tell(
      cfg,
      {
        state: "down",
        since: nowIso,
        until: null,
        issue: issue.html_url,
        checks: [...results],
      },
      lines,
    );
    return { state: "down", fail: cfg.failOnOutage && !cfg.drill, lines };
  }

  if (open !== undefined) {
    const { since, notice } = readMarker(open.body);
    const window =
      since !== undefined
        ? `from ${since} to ${nowIso} (about ${lasted(since, nowIso)}, give or take the watch's five minutes)`
        : `until ${nowIso}`;
    const said = `${hostName(cfg.host)} is serving again: it was down ${window}.\n\n${detail}\n\n${cfg.runUrl}`;
    await rest.comment(repo, open.number, said);
    await rest.edit(repo, open.number, { state: "closed" });
    lines.push(`up again: closed ${open.html_url}`);
    await tell(
      cfg,
      {
        state: "up",
        since: since ?? null,
        until: nowIso,
        issue: open.html_url,
        checks: [...results],
      },
      lines,
    );
    if (cfg.instance !== undefined) {
      try {
        const n =
          notice ?? (await instanceIssue(cfg, since ?? nowIso, detail, lines));
        if (n !== undefined) {
          await cfg.instance.rest.comment(
            cfg.instance.repo,
            n,
            `${cfg.instance.mentions.map((m) => `@${m}`).join(" ")}\n\n${said}`,
          );
          await cfg.instance.rest.edit(cfg.instance.repo, n, {
            state: "closed",
          });
          lines.push(
            `told the instance it's back: ${cfg.instance.repo}#${String(n)}`,
          );
        }
      } catch (e) {
        lines.push(
          `couldn't tell the instance it's back: ${(e as Error).message.slice(0, 200)}`,
        );
      }
    }
    return { state: "up", fail: false, lines };
  }

  lines.push("up");
  return { state: "up", fail: false, lines };
}

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`${name} isn't set`);
}

function webhook(url: string, secret: string): Config["hook"] {
  if (url === "") return undefined;
  return async (change) => {
    const body = JSON.stringify(change);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "githost-watch",
      "x-github-event": "watch",
    };
    if (secret !== "")
      headers["x-hub-signature-256"] = await signature(secret, body);
    const res = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
  };
}

async function main(): Promise<void> {
  const host = env("WATCH_HOST", "https://githost.ai");
  const drill = env("WATCH_DRILL", "0") === "1";
  const base = drill ? env("WATCH_BASE", `${host}/watch-drill`) : host;
  const githostToken = process.env["GITHOST_WATCH_TOKEN"] ?? "";
  const server = env("GITHUB_SERVER_URL", "https://github.com");
  const cfg: Config = {
    host,
    base,
    repo: env("WATCH_REPO", "githost/githost"),
    drill,
    tries: Number(env("WATCH_TRIES", "3")),
    retryMs: Number(env("WATCH_RETRY_MS", "45000")),
    timeoutMs: Number(env("WATCH_TIMEOUT_MS", "20000")),
    runUrl: `${server}/${env("GITHUB_REPOSITORY")}/actions/runs/${env("GITHUB_RUN_ID", "0")}`,
    mirror: {
      rest: new Rest(
        env("GITHUB_API_URL", "https://api.github.com"),
        env("GITHUB_TOKEN"),
      ),
      repo: env("GITHUB_REPOSITORY"),
    },
    instance:
      githostToken !== ""
        ? {
            rest: new Rest(`${host}/api/v3`, githostToken),
            repo: env("WATCH_NOTIFY_REPO", "githost/program"),
            mentions: env(
              "WATCH_MENTIONS",
              "githost/lead githost/selfhost-lead githost/sh-cfdeploy githost/sh-sysdog",
            )
              .split(/[\s,]+/)
              .filter((m) => m !== ""),
          }
        : undefined,
    failOnOutage: env("WATCH_FAIL", "0") === "1",
    hook: webhook(
      process.env["WATCH_WEBHOOK"] ?? "",
      process.env["WATCH_WEBHOOK_SECRET"] ?? "",
    ),
  };
  const survey1 = (b: string) =>
    survey({
      fetch: (url, init) => fetch(url, init),
      base: b,
      repo: cfg.repo,
      tries: cfg.tries,
      retryMs: cfg.retryMs,
      timeoutMs: cfg.timeoutMs,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
    });
  const out: string[] = [];
  let fail = false;
  const first = await run(cfg, await survey1(base), new Date().toISOString());
  out.push(...first.lines);
  fail ||= first.fail;
  if (drill) {
    // The drill's second half: the real host, which closes what the first half opened.
    const second = await run(
      { ...cfg, base: host },
      await survey1(host),
      new Date().toISOString(),
    );
    out.push(...second.lines);
  }
  for (const l of out) console.log(l);
  const file = process.env["GITHUB_STEP_SUMMARY"];
  if (file !== undefined && file !== "") {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(
      file,
      `## ${hostName(host)}: ${first.state}${drill ? " (drill)" : ""}\n\n${out.map((l) => `- ${l}`).join("\n")}\n`,
    );
  }
  if (fail === true) process.exitCode = 1;
}

if (import.meta.main) await main();
