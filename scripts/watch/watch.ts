// The watch: whether an instance is serving, checked from outside it, and told by a path that doesn't go through it.
//
//   node scripts/watch/watch.ts      checks once
//
// scripts/watch/keep.ts does this every five minutes, on GitHub (.github/workflows/watch.yml), in githost's public
// mirror (github.com/githostai/githost). A drill runs this file by itself.
// An instance can't report its own outage: on 2026-12-17 githost.ai answered 503 to everything for 26 minutes and
// nobody running it noticed. GitHub shares nothing with the instance's Cloudflare account, so it can.
//
// What it checks (each must pass; a failing one is tried twice more, WATCH_RETRY_MS apart, before it counts):
//   web   GET /                                                    the pages
//   meta  GET /api/v3/meta                                         the API, with githost_version
//   repo  GET /api/v3/repos/<WATCH_REPO>                           a public repository: Durable Objects and D1
//   git   GET /<WATCH_REPO>.git/info/refs?service=git-upload-pack  a clone's first request
//
// What it does with the answer, in the GitHub repository it runs in (GITHUB_REPOSITORY, GITHUB_TOKEN):
//   down, and no open issue labeled `outage`: opens one. Whoever can act watches that label; GitHub's notifications
//     also carry it to the repository's watchers, and anyone can see it without signing in.
//   down, and one is open: nothing new.
//   up, and one is open: comments with the window and closes it. A drill's stays open for DRILL_MS first.
//
// The drill (WATCH_DRILL=1, from workflow_dispatch): the checks run against WATCH_BASE, a URL that fails (default
// <WATCH_HOST>/watch-drill), so the down path runs for real and opens an outage issue, labeled `drill` as well and
// titled "[drill]". The run stops there. The ordinary watch checks the real instance and closes it, so the drill proves
// both halves, the second by the run that would do it in a real outage.
//
// Where it lives and how to turn it off: docs/selfhost/watch.md.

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
  const notOk = (status: number) => `HTTP ${String(status)}`;
  return [
    {
      name: "web",
      path: "/",
      judge: (status, body) =>
        status !== 200
          ? notOk(status)
          : /<html/i.test(body)
            ? undefined
            : "200, but not a page",
    },
    {
      name: "meta",
      path: "/api/v3/meta",
      judge: (status, body) =>
        status !== 200
          ? notOk(status)
          : typeof jsonField(body, "githost_version") === "string"
            ? undefined
            : "200, but no githost_version",
    },
    {
      name: "repo",
      path: `/api/v3/repos/${repo}`,
      judge: (status, body) =>
        status !== 200
          ? notOk(status)
          : jsonField(body, "full_name") === repo
            ? undefined
            : `200, but not ${repo}`,
    },
    {
      name: "git",
      path: `/${repo}.git/info/refs?service=git-upload-pack`,
      judge: (status, body) =>
        status !== 200
          ? notOk(status)
          : body.startsWith("001e# service=git-upload-pack")
            ? undefined
            : "200, but not git's advertisement",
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
) => Promise<{ status: number; text(): Promise<string> }>;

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
          "githost-watch (+https://github.com/githostai/githost/blob/main/docs/selfhost/watch.md)",
      },
    });
    const why = check.judge(res.status, await res.text());
    return {
      name: check.name,
      url,
      ok: why === undefined,
      detail: why ?? `200 in ${String(now() - started)} ms`,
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

export interface SurveyOptions {
  fetch: Fetch;
  base: string;
  repo: string;
  tries: number;
  retryMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** Every check, each failing one tried again until it passes or has had `tries`. */
export async function survey(opts: SurveyOptions): Promise<Result[]> {
  const list = checks(opts.repo);
  const once = (c: Check) =>
    probe(opts.fetch, opts.base, c, opts.timeoutMs, opts.now);
  let results = await Promise.all(list.map(once));
  for (
    let attempt = 2;
    attempt <= opts.tries && results.some((r) => !r.ok);
    attempt++
  ) {
    await opts.sleep(opts.retryMs);
    results = await Promise.all(
      results.map((r, i) => (r.ok ? Promise.resolve(r) : once(list[i]!))),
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

/** The marker an outage issue's body carries, so the run that closes it knows when it began. */
const SINCE = /<!-- watch: since=(\S+) -->/;

export const marker = (since: string): string =>
  `<!-- watch: since=${since} -->`;

/** When the outage began, as an issue body's marker says (GitHub's `body` may be null). */
export const readSince = (body: string | null): string | undefined =>
  SINCE.exec(body ?? "")?.[1];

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

// ---- GitHub's REST API, just what the watch needs ----

export interface Issue {
  number: number;
  body: string | null;
  html_url: string;
  labels: { name: string }[];
}

export class GitHub {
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
        `${method} ${path}: HTTP ${String(r.status)} ${JSON.stringify(r.data)}`,
      );
    return r.data;
  }

  /** The open issue labeled `outage`, if any (the oldest, should there be two). */
  async openOutage(repo: string): Promise<Issue | undefined> {
    const list = await this.must<Issue[]>(
      "GET",
      `/repos/${repo}/issues?state=open&labels=outage&sort=created&direction=asc&per_page=1`,
    );
    return list[0];
  }

  /** Makes the label if it isn't there (422: it is). */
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
      throw new Error(`label ${name}: HTTP ${String(r.status)}`);
  }

  open(
    repo: string,
    title: string,
    body: string,
    labels: string[],
  ): Promise<Issue> {
    return this.must<Issue>("POST", `/repos/${repo}/issues`, {
      title,
      body,
      labels,
    });
  }

  async close(repo: string, number: number, comment: string): Promise<void> {
    await this.must(
      "POST",
      `/repos/${repo}/issues/${String(number)}/comments`,
      { body: comment },
    );
    await this.must("PATCH", `/repos/${repo}/issues/${String(number)}`, {
      state: "closed",
      state_reason: "completed",
    });
  }
}

// ---- the run ----

export interface Config {
  host: string;
  drill: boolean;
  runUrl: string;
  github: GitHub;
  repo: string;
}

export interface Outcome {
  state: "up" | "down";
  line: string;
}

const hostName = (url: string): string => new URL(url).host;

/** How long a drill's issue stays open at least, so that whoever looks every five minutes sees it. */
export const DRILL_MS = 10 * 60_000;

/** What one check does with what it saw. */
export async function act(
  cfg: Config,
  results: readonly Result[],
  nowIso: string,
): Promise<Outcome> {
  const { github, repo } = cfg;
  const name = hostName(cfg.host);
  const detail = summary(results);
  const open = await github.openOutage(repo);

  if (results.some((r) => !r.ok)) {
    // A drill's issue left open isn't this outage: close it, and open a real one below.
    if (
      open !== undefined &&
      !cfg.drill &&
      open.labels.some((l) => l.name === "drill")
    ) {
      await github.close(
        repo,
        open.number,
        `Closed by a real outage of ${name}, seen at ${nowIso}: see the next issue.`,
      );
      return act(cfg, results, nowIso);
    }
    if (open !== undefined)
      return {
        state: "down",
        line: `still down, since ${readSince(open.body) ?? "?"}: ${open.html_url}`,
      };
    await github.ensureLabel(
      repo,
      "outage",
      "d73a4a",
      `${name} isn't serving; open while it's down`,
    );
    const labels = ["outage"];
    if (cfg.drill) {
      await github.ensureLabel(
        repo,
        "drill",
        "fbca04",
        "The watch's drill: a deliberately failing URL",
      );
      labels.push("drill");
    }
    const issue = await github.open(
      repo,
      `${cfg.drill ? "[drill] " : ""}${name} isn't serving`,
      [
        cfg.drill
          ? `A drill: the watch checked a URL that fails instead of ${name}, at ${nowIso} (${cfg.runUrl}). ${name} itself wasn't checked.`
          : `${name} stopped serving: the watch saw it at ${nowIso} (${cfg.runUrl}).`,
        "",
        detail,
        "",
        "This stays open while it's down. The watch closes it with the window on the first check that sees it serving.",
        "Where the watch lives and how to turn it off: docs/selfhost/watch.md.",
        "",
        marker(nowIso),
      ].join("\n"),
      labels,
    );
    return { state: "down", line: `down: opened ${issue.html_url}` };
  }

  if (open !== undefined) {
    const since = readSince(open.body);
    const isDrill = open.labels.some((l) => l.name === "drill");
    if (
      isDrill &&
      since !== undefined &&
      Date.parse(nowIso) - Date.parse(since) < DRILL_MS
    )
      return { state: "up", line: `up; a drill is on: ${open.html_url}` };
    const window =
      since === undefined
        ? `until ${nowIso}`
        : `from ${since} to ${nowIso} (about ${lasted(since, nowIso)}, give or take the watch's five minutes)`;
    // A drill's issue is public too, and mustn't say the instance was down.
    const said = isDrill
      ? `The drill is over: the watch checked ${name} itself, and it's serving. The drill's issue was open ${window}. That wasn't an outage.`
      : `${name} is serving again: it was down ${window}.`;
    await github.close(
      repo,
      open.number,
      `${said}\n\n${detail}\n\n${cfg.runUrl}`,
    );
    return { state: "up", line: `up again: closed ${open.html_url}` };
  }

  return { state: "up", line: "up" };
}

export function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`${name} isn't set`);
}

export const pause = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

/** What the workflow set. */
export function configured(): Config {
  const repo = env("GITHUB_REPOSITORY");
  return {
    host: env("WATCH_HOST", "https://githost.ai"),
    drill: env("WATCH_DRILL", "0") === "1",
    runUrl: `${env("GITHUB_SERVER_URL", "https://github.com")}/${repo}/actions/runs/${env("GITHUB_RUN_ID", "0")}`,
    github: new GitHub(
      env("GITHUB_API_URL", "https://api.github.com"),
      env("GITHUB_TOKEN"),
    ),
    repo,
  };
}

/** Checks once, deals with what it saw, and logs it. */
export async function check(cfg: Config): Promise<void> {
  const results = await survey({
    fetch: (url, init) => fetch(url, init),
    base: cfg.drill ? env("WATCH_BASE", `${cfg.host}/watch-drill`) : cfg.host,
    repo: env("WATCH_REPO", "githost/githost"),
    tries: Number(env("WATCH_TRIES", "3")),
    retryMs: Number(env("WATCH_RETRY_MS", "45000")),
    timeoutMs: Number(env("WATCH_TIMEOUT_MS", "20000")),
    sleep: pause,
    now: () => Date.now(),
  });
  const at = new Date().toISOString();
  const out = await act(cfg, results, at);
  console.log(`${at} ${out.line}`);
  if (out.line !== "up") console.log(summary(results));
}

if (import.meta.main) await check(configured());
