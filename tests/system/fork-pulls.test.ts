// A pull request from a fork goes on working without its fork (docs/api/pulls.md, "Pull requests from
// forks"), on the whole system with real credentials and real git: the base keeps the head itself. Its
// author loses the private repository, its branch is deleted, the fork is deleted, or twenty pushes
// follow one another; each time the maintainer reads the diff, fetches the head and merges it, and the
// author who was let go reads nothing.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const run = promisify(execFile);

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("a fork's pull request, once its fork is out of reach", () => {
  const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fork-pulls-"));
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  /** The maintainer, who owns each repository. */
  let bob = "";
  /** The author, who forks each. */
  let cal = "";

  const call = (
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> =>
    fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        Authorization: "Bearer " + credential,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  /** A call that must succeed; its JSON answer, or null for none. */
  async function did(
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const res = await call(credential, method, path, body);
    const text = await res.text();
    ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
    return text === "" ? null : JSON.parse(text);
  }

  async function status(credential: string, path: string): Promise<number> {
    const res = await call(credential, "GET", path);
    await res.arrayBuffer();
    return res.status;
  }

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: tmp,
        GIT_AUTHOR_NAME: "system",
        GIT_AUTHOR_EMAIL: "system@example.invalid",
        GIT_COMMITTER_NAME: "system",
        GIT_COMMITTER_EMAIL: "system@example.invalid",
      },
      timeout: 120_000,
    });
    return stdout.trim();
  }

  const remote = (credential: string, repo: string): string =>
    `${base.replace("://", `://x:${credential}@`)}/${repo}.git`;

  /** A pull request from cal's fork of bob's new private repository `name`. */
  interface Forked {
    readonly repo: string;
    readonly fork: string;
    readonly pull: string;
    /** A clone with the fork's branch `topic` checked out. */
    readonly work: string;
  }

  async function forked(name: string): Promise<Forked> {
    const repo = `bob/${name}`;
    const fork = `cal/${name}`;
    await did(bob, "POST", "/api/v3/user/repos", { name, private: true });
    const work = join(tmp, name);
    await git(tmp, "init", "-q", "-b", "main", work);
    writeFileSync(join(work, "readme.txt"), "base\n");
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "Start");
    await git(work, "push", "-q", remote(bob, repo), "main");
    await did(bob, "PUT", `/api/v3/repos/${repo}/collaborators/cal`, {
      permission: "pull",
    });
    const invited = await did(
      cal,
      "GET",
      "/api/v3/user/repository_invitations",
    );
    for (const i of Array.isArray(invited) ? invited : [])
      await did(
        cal,
        "PATCH",
        `/api/v3/user/repository_invitations/${String(field(i, "id"))}`,
      );
    await did(cal, "POST", `/api/v3/repos/${repo}/forks`, {});
    await git(work, "checkout", "-qb", "topic");
    await push({ fork, work }, "one");
    const pull = await did(cal, "POST", `/api/v3/repos/${repo}/pulls`, {
      title: `Change ${name}`,
      head: "cal:topic",
      base: "main",
    });
    return {
      repo,
      fork,
      work,
      pull: `/api/v3/repos/${repo}/pulls/${String(field(pull, "number"))}`,
    };
  }

  /** Commit `text` as topic.txt and push it to the fork; the commit. */
  async function push(
    at: Pick<Forked, "fork" | "work">,
    text: string,
  ): Promise<string> {
    writeFileSync(join(at.work, "topic.txt"), text + "\n");
    await git(at.work, "add", "-A");
    await git(at.work, "commit", "-qm", `Say ${text}`);
    await git(at.work, "push", "-q", remote(cal, at.fork), "topic");
    return git(at.work, "rev-parse", "HEAD");
  }

  /** Wait until the pull request's head is `sha` and the base has its own copy of it. */
  async function kept(at: Forked, sha: string): Promise<void> {
    const end = Date.now() + 90_000;
    for (;;) {
      const pull = await did(bob, "GET", at.pull);
      const now = [
        field(pull, "head", "sha"),
        field(pull, "head_copy", "sha"),
        field(pull, "head_copy", "missing"),
      ];
      if (now[0] === sha && now[1] === sha) {
        strictEqual(now[2], null);
        return;
      }
      ok(Date.now() < end, `${sha} isn't kept: ${JSON.stringify(now)}`);
      await sleep(500);
    }
  }

  /** The maintainer reads the diff, fetches the head with git, and merges it. */
  async function worksAlone(
    at: Forked,
    sha: string,
    text: string,
  ): Promise<void> {
    const files = await did(bob, "GET", `${at.pull}/files`);
    deepStrictEqual(
      (Array.isArray(files) ? files : []).map((f) => [
        field(f, "filename"),
        String(field(f, "patch")).trimEnd().split("\n").slice(1),
      ]),
      [["topic.txt", ["+" + text]]],
    );
    const number = at.pull.slice(at.pull.lastIndexOf("/") + 1);
    const reader = mkdtempSync(join(tmp, "reader-"));
    await git(reader, "init", "-q");
    await git(
      reader,
      "fetch",
      "-q",
      remote(bob, at.repo),
      `refs/pull/${number}/head`,
    );
    strictEqual(await git(reader, "rev-parse", "FETCH_HEAD"), sha);
    strictEqual(await git(reader, "show", "FETCH_HEAD:topic.txt"), text);
    const merged = await did(bob, "PUT", `${at.pull}/merge`, {});
    strictEqual(field(merged, "merged"), true);
    await git(reader, "fetch", "-q", remote(bob, at.repo), "main");
    strictEqual(await git(reader, "show", "FETCH_HEAD:topic.txt"), text);
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, ["ada", "bob", "cal"]);
    idp = provider;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        ...provider.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    let tail = "";
    createInterface({ input: child.stderr }).on("line", (l) => {
      tail = (tail + l + "\n").slice(-4000);
      if (process.env.SYSTEM_LOG === "1") console.error(l);
    });
    const up = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(up, "serve exited before ready:\n" + tail);
    const admin = await claimFirstAdminSession(base, CODE, "ada");
    const person = async (login: string): Promise<string> => {
      await did(admin.token, "POST", "/api/v3/admin/users", { login });
      const link = await did(admin.session, "POST", "/api/admin/signin/links", {
        login,
      });
      const url = String(field(link, "url"));
      return (await signInByLink(base, url, login, login)).token;
    };
    bob = await person("bob");
    cal = await person("cal");
  });

  after(async () => {
    const child = serve;
    if (child !== undefined && child.exitCode === null) {
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await idp?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  void it("its author is removed from the private repository", async () => {
    const at = await forked("removed");
    const sha = await push(at, "two");
    await kept(at, sha);
    await did(bob, "DELETE", `/api/v3/repos/${at.repo}/collaborators/cal`);
    deepStrictEqual(
      [await status(cal, at.pull), await status(cal, `${at.pull}/files`)],
      [404, 404],
    );
    await worksAlone(at, sha, "two");
  });

  void it("its branch is deleted", async () => {
    const at = await forked("unbranched");
    const sha = await push(at, "two");
    await kept(at, sha);
    await git(at.work, "push", "-q", remote(cal, at.fork), ":topic");
    await worksAlone(at, sha, "two");
  });

  void it("the fork is deleted", async () => {
    const at = await forked("deleted");
    const sha = await push(at, "two");
    await kept(at, sha);
    await did(cal, "DELETE", `/api/v3/repos/${at.fork}`);
    strictEqual(await status(cal, `/api/v3/repos/${at.fork}`), 404);
    await worksAlone(at, sha, "two");
  });

  void it("the fork is deleted, and restored: the pull request follows it again", async () => {
    const at = await forked("restored");
    await kept(at, await push(at, "two"));
    const fork = await did(cal, "GET", `/api/v3/repos/${at.fork}`);
    /** Wait until the pull request names its fork, or no longer does. */
    const names = async (there: boolean): Promise<void> => {
      const end = Date.now() + 60_000;
      for (;;) {
        const pull = await did(bob, "GET", at.pull);
        const repo = field(pull, "head", "repo") ?? null;
        if ((repo !== null) === there) return;
        ok(Date.now() < end, `the head's repository: ${JSON.stringify(repo)}`);
        await sleep(500);
      }
    };
    await did(cal, "DELETE", `/api/v3/repos/${at.fork}`);
    await names(false);
    // Refused while the deletion is still under way.
    const end = Date.now() + 60_000;
    for (;;) {
      const res = await call(
        cal,
        "POST",
        `/api/v3/deleted-repos/${String(field(fork, "id"))}/restore`,
      );
      const text = await res.text();
      if (res.ok) break;
      ok(
        res.status === 409 && Date.now() < end,
        `${String(res.status)} ${text}`,
      );
      await sleep(1_000);
    }
    await names(true);
    const sha = await push(at, "three");
    await kept(at, sha);
    await worksAlone(at, sha, "three");
  });

  void it("twenty pushes follow one another, and the last is the one kept", async () => {
    const at = await forked("busy");
    let sha = "";
    for (let i = 1; i <= 20; i++) sha = await push(at, `push ${String(i)}`);
    await kept(at, sha);
    await did(bob, "DELETE", `/api/v3/repos/${at.repo}/collaborators/cal`);
    await worksAlone(at, sha, "push 20");
  });
});
