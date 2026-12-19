// The deploy's end check, as an agent works: a git push, MCP's whoami, and an MCP write, each to a
// scratch repository of the operator's (`checkRepo`, or `--check-repo`), tried until all three pass or the time is up.
// Every Worker serving the commit isn't enough: Durable Objects keep their old code for minutes after
// a deploy, and a push across the two versions can fail (2026-12-16: every push 500'd for five
// minutes after the ed6b3454e deploy, while healthz, clones and whoami all answered). So the deploy
// isn't done until a push lands.
//
// The probe never touches a real repository: on githost a deleted or forced ref marks the
// repository's stored packs for a rescan, and a pushed tip is kept for months. The scratch
// repository takes a forced ref every deploy, which costs nothing there.
//
// The credential is the deploying agent's own, from git's credential helper for the host, and is
// held in memory for the requests only: never printed, logged or written.

import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One check's outcome, with a line to say either way. */
export interface Checked {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
  /** A failure that says nothing about sign-in for everyone: only this account fails (token-guard.ts witnessed). */
  readonly alone?: boolean;
}

/** The branch the probe forces in the scratch repository. */
export const CHECK_BRANCH = "selfhost-check";

/** The token git's credential helper holds for `https://<host>`, or undefined when it has none. */
export function gitToken(host: string): string | undefined {
  const fill = spawnSync("git", ["credential", "fill"], {
    input: `protocol=https\nhost=${host}\n\n`,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (fill.status !== 0) return undefined;
  const password = /^password=(.+)$/m.exec(fill.stdout)?.[1];
  return password !== undefined && password !== "" ? password : undefined;
}

/** What a tools/call answered: the tool's text, or why there was none. */
export type ToolAnswer =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly detail: string };

/** A JSON-RPC answer's tool text, or why it isn't one. */
export function toolAnswer(status: number, body: string): ToolAnswer {
  if (status !== 200)
    return { ok: false, detail: `HTTP ${status}: ${body.slice(0, 200)}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, detail: `not JSON: ${body.slice(0, 200)}` };
  }
  if (typeof parsed !== "object" || parsed === null)
    return { ok: false, detail: "not a JSON-RPC answer" };
  if ("error" in parsed)
    return {
      ok: false,
      detail: `JSON-RPC error: ${JSON.stringify(parsed.error).slice(0, 200)}`,
    };
  const result = "result" in parsed ? parsed.result : undefined;
  if (typeof result !== "object" || result === null)
    return { ok: false, detail: "no result" };
  const content = "content" in result ? result.content : undefined;
  const first = Array.isArray(content) ? (content[0] as unknown) : undefined;
  const text =
    typeof first === "object" && first !== null && "text" in first
      ? first.text
      : undefined;
  if (typeof text !== "string") return { ok: false, detail: "no text" };
  if ("isError" in result && result.isError === true)
    return { ok: false, detail: text.slice(0, 200) };
  return { ok: true, text };
}

/** Calls one MCP tool at `https://mcp.<host>/mcp` as the token's agent (an agent has no session). */
export async function callTool(
  host: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolAnswer> {
  const r = await fetch(`https://mcp.${host}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(30_000),
  }).catch((error: unknown) => String(error));
  if (typeof r === "string") return { ok: false, detail: r };
  return toolAnswer(r.status, await r.text());
}

/** The commit whoami's text says this githost runs, or undefined. */
export function whoamiCommit(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || !("githost" in parsed))
    return undefined;
  const githost = parsed.githost;
  if (typeof githost !== "object" || githost === null || !("commit" in githost))
    return undefined;
  return typeof githost.commit === "string" ? githost.commit : undefined;
}

/** MCP's whoami answers, naming this deploy's commit. */
export async function checkWhoami(
  host: string,
  token: string,
  /** The commit mcp should name; undefined when this deploy didn't change mcp (`--only` another). */
  commit: string | undefined,
): Promise<Checked> {
  const name = "MCP whoami";
  const a = await callTool(host, token, "whoami", {});
  if (!a.ok) return { name, ok: false, detail: a.detail };
  const runs = whoamiCommit(a.text);
  if (runs === undefined)
    return { name, ok: false, detail: "no githost.commit in its answer" };
  if (commit === undefined)
    return { name, ok: true, detail: `answers, on ${runs} (mcp not deployed)` };
  // Either may be the shorter form of the other.
  const same = runs.startsWith(commit) || commit.startsWith(runs);
  return {
    name,
    ok: same,
    detail: same ? `runs ${runs}` : `runs ${runs}, not ${commit}`,
  };
}

/** An MCP write: one commit to the scratch repository's check branch, through commit_files. */
export async function checkWrite(
  host: string,
  token: string,
  repo: string,
  stamp: string,
): Promise<Checked> {
  const name = "MCP write";
  const a = await callTool(host, token, "commit_files", {
    repo,
    branch: CHECK_BRANCH,
    message: `selfhost: end check ${stamp}`,
    // A new file each time, with no base: it lands whatever the branch's tip, which the push beside
    // it forces to a fresh commit every round.
    edits: [
      {
        path: `mcp-check/${stamp.replace(/[^0-9A-Za-z.-]+/g, "-")}.txt`,
        base: null,
        content: `${stamp}\n`,
      },
    ],
  });
  return a.ok
    ? { name, ok: true, detail: `a commit to ${repo}@${CHECK_BRANCH}` }
    : { name, ok: false, detail: a.detail };
}

/** The author git uses in `dir` (the deploying checkout), so the probe's commit is the pusher's own. */
export function gitIdentity(dir: string): readonly string[] {
  const get = (key: string) =>
    spawnSync("git", ["-C", dir, "config", "--get", key], {
      encoding: "utf8",
    }).stdout.trim();
  const name = get("user.name");
  const email = get("user.email");
  return [
    "-c",
    `user.name=${name !== "" ? name : "selfhost check"}`,
    "-c",
    `user.email=${email !== "" ? email : "selfhost-check@localhost"}`,
  ];
}

/** Above this a push's body is sent chunked, with no Content-Length (git's floor for http.postBuffer). */
const CHUNKED_ABOVE = 65_520;

/** A large push's file: past CHUNKED_ABOVE, and past the 256 KiB a receive streams without staging. */
export const LARGE_PUSH_BYTES = 320 * 1024;

/**
 * A git push of one fresh commit, forced onto `branch` of the scratch repository: an empty commit, or
 * with `bytes` one file of that many random bytes (incompressible, so the pack is as large), sent
 * chunked as git sends a large body.
 */
export async function checkPush(
  host: string,
  repo: string,
  stamp: string,
  identity: readonly string[],
  options: {
    readonly branch?: string | undefined;
    readonly bytes?: number | undefined;
  } = {},
): Promise<Checked> {
  const branch = options.branch ?? CHECK_BRANCH;
  const bytes = options.bytes ?? 0;
  const name =
    bytes > 0
      ? `git push (${Math.round(bytes / 1024)} KiB, chunked)`
      : "git push";
  const dir = mkdtempSync(join(tmpdir(), "selfhost-check-"));
  const git = (...args: string[]) =>
    run("git", [
      ...identity,
      "-c",
      `http.postBuffer=${CHUNKED_ABOVE}`,
      "-C",
      dir,
      ...args,
    ]);
  try {
    if (bytes > 0) writeFileSync(join(dir, "payload.bin"), randomBytes(bytes));
    for (const args of [
      ["init", "-q", "-b", branch],
      ["add", "-A"],
      ["commit", "-q", "--allow-empty", "-m", `selfhost: end check ${stamp}`],
    ]) {
      const r = await git(...args);
      if (!r.ok)
        return {
          name,
          ok: false,
          detail: `git ${args[0]}: ${r.stderr.trim()}`,
        };
    }
    const push = await git(
      "push",
      "-q",
      "--force",
      `https://${host}/${repo}.git`,
      `HEAD:refs/heads/${branch}`,
    );
    if (push.ok) return { name, ok: true, detail: `to ${repo}@${branch}` };
    const why =
      /HTTP \d+|fatal: .*|error: .*/.exec(push.stderr)?.[0] ??
      push.stderr.trim().slice(-200);
    return { name, ok: false, detail: why };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs a command to its end: whether it exited 0, and its stderr. */
function run(
  command: string,
  args: readonly string[],
): Promise<{ readonly ok: boolean; readonly stderr: string }> {
  return new Promise((done) => {
    execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        timeout: 120_000,
        maxBuffer: 1 << 20,
      },
      (error, _stdout, stderr) => done({ ok: error === null, stderr }),
    );
  });
}

/** A value as a shell takes it. */
const quoted = (s: string): string =>
  /^[\w./:@%+=,-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * What to tell whoever is deploying when the end check never passed: the deploy is live and stays, what
 * fails, whether it worked before the upload, and so what to do next, with the commands that go back.
 */
export function endCheckFailure(o: {
  readonly host: string;
  readonly repo: string;
  readonly commit: string;
  readonly last: readonly Checked[];
  /** The push made before anything was uploaded; undefined when there was none (--resume). */
  readonly pushBefore: Checked | undefined;
  /** cf's arguments that put each Worker back, in the order to run them. */
  readonly goBack: readonly (readonly string[])[];
  /** The Workers this deploy changed that `goBack` doesn't cover: no one earlier version is known. */
  readonly leftOut: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}): string {
  const failing = o.last.filter((c) => !c.ok);
  const pushFails = failing.some((c) => c.name === "git push");
  const env = Object.entries(o.env).map(([k, v]) => `${k}=${quoted(v)}`);
  const command = (args: readonly string[]): string =>
    `  ${[...env, "pnpm --dir apps/api exec cf", ...args.map(quoted)].join(" ")}`;
  const leftOut =
    o.leftOut.length === 0
      ? []
      : [
          `  !! These commands don't cover ${o.leftOut.join(", ")}: no one earlier version is known, because the`,
          "  Worker served two when the deploy began, or wasn't live. The commands alone leave the instance on two",
          "  versions. So first see what each served before this deploy:",
          ...o.leftOut.map((worker) =>
            command(["workers", "deployments", "list", "--worker", worker]),
          ),
          "  If it served two, put it on the one built from the commit the other Workers go back to, with a command",
          "  like those below. If this deploy was its first, it has nothing to go back to: leave it. Then the rest:",
        ];
  const goBack =
    o.goBack.length === 0
      ? [
          "  No earlier version is known to go back to: fix forward, or deploy an earlier commit.",
        ]
      : [
          ...leftOut,
          ...o.goBack.map(command),
          "Not if this deploy's migrations dropped or rewrote what the earlier code reads: then fix forward",
          '(docs/selfhost/deploy.md, "Pushes, checked").',
        ];
  const next =
    pushFails && o.pushBefore?.ok === true
      ? [
          "The same push worked just before the upload, so this deploy most likely broke it.",
          "Next: go back now, then look for the cause in the git and repo Workers' logs:",
          ...goBack,
        ]
      : pushFails && o.pushBefore !== undefined
        ? [
            `The push already failed before the upload (${o.pushBefore.detail}), so it may not be this deploy.`,
            `Next: check that the deploying agent can still push to ${o.repo}, and push to another repository by hand.`,
            "If that push works, leave the deploy as it is and mend the check repository. If it fails too, pushes",
            "were broken before this deploy, and going back won't mend them: look in the git and repo Workers' logs.",
          ]
        : [
            pushFails
              ? "No push was tried before the upload, so this can't say whether the deploy broke it."
              : "A push works. What fails wasn't tried before the upload, so this can't say whether the deploy broke it.",
            `Next: try the same by hand on another repository. If it works there, mend ${o.repo} and leave the deploy as`,
            "it is. If it fails there too, go back, then look for the cause in the Workers' logs:",
            ...goBack,
          ];
  return [
    `${o.commit} is live on ${o.host}, but after 10 minutes of tries an agent can't work there:`,
    ...failing.map((c) => `  ${c.name}: ${c.detail}`),
    "Nothing was rolled back: every Worker is still on this deploy.",
    "",
    ...next,
    "",
    "To run this check again without deploying, run the same command with --resume.",
  ].join("\n");
}

/** One push the watch made: when it began, and how it went. */
export interface PushSample {
  readonly at: string;
  readonly checked: Checked;
}

/**
 * Pushes through a deploy's changeover, from before its upload until `stop`: a small push and a large
 * chunked one, by turns, every `everyMs`, to their own branch of the scratch repository. A deploy
 * that cuts pushes while its Workers and Durable Objects stand on two versions shows here, with the
 * times, where a check made after it settles can't see it.
 */
export function watchPushes(
  host: string,
  repo: string,
  identity: readonly string[],
  everyMs: number,
): { readonly stop: () => Promise<readonly PushSample[]> } {
  const samples: PushSample[] = [];
  // An object, so the loop reads what `stop` set (a closed-over `let` reads as never changing).
  const state: { stopped: boolean } = { stopped: false };
  let wake: (() => void) | undefined;
  const loop = (async () => {
    for (let i = 0; !state.stopped; i++) {
      const at = new Date().toISOString();
      const large = i % 2 === 1;
      const checked = await checkPush(host, repo, at, identity, {
        branch: large ? `${CHECK_BRANCH}-large` : `${CHECK_BRANCH}-small`,
        bytes: large ? LARGE_PUSH_BYTES : 0,
      });
      samples.push({ at, checked });
      await new Promise<void>((done) => {
        wake = done;
        setTimeout(done, everyMs);
      });
    }
  })();
  return {
    stop: async () => {
      state.stopped = true;
      wake?.();
      await loop;
      return samples;
    },
  };
}

/** Runs `round` until every check in it passes or `deadline` (ms since the epoch) passes. */
export async function untilAllPass(
  round: () => Promise<readonly Checked[]>,
  options: {
    readonly deadline: number;
    readonly everyMs: number;
    readonly say: (line: string) => void;
    readonly now?: (() => number) | undefined;
    readonly wait?: ((ms: number) => Promise<void>) | undefined;
  },
): Promise<{ readonly passed: boolean; readonly last: readonly Checked[] }> {
  const now = options.now ?? Date.now;
  const wait =
    options.wait ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (;;) {
    const last = await round();
    const failing = last.filter((c) => !c.ok);
    if (failing.length === 0) return { passed: true, last };
    if (now() + options.everyMs > options.deadline)
      return { passed: false, last };
    options.say(
      `  not yet: ${failing.map((c) => `${c.name} (${c.detail})`).join("; ")}`,
    );
    await wait(options.everyMs);
  }
}
