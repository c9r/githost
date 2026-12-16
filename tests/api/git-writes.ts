#!/usr/bin/env node
// GitHub's git database writes on the running system: blobs, trees, commits, tags and refs made the
// way Octokit's clients, release tools and bots make them, and read back with git. A ref written
// here is held to what a push is, and a commit this repository doesn't have is never admitted to.
//   node tests/api/git-writes.ts --serve     (its own serve:system on a free port)
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type Account, type System } from "./system.ts";
import { obj, str, type ShResult } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/git-writes.ts --serve");
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-git-writes-"));
let failures = 0;

const expect: (c: boolean, msg: string) => asserts c = (c, msg) => {
  if (!c) throw new Error(msg);
};
async function check(name: string, fn: () => Promise<void>) {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${String(Date.now() - t)} ms)`);
  } catch (e) {
    failures++;
    const why = `${name}: ${(e as Error).message}`;
    console.log(`FAIL ${why}`);
    // On GitHub's machines, where the run's page lists it without opening the log.
    if (process.env["GITHUB_ACTIONS"] === "true")
      console.log(`::error::${why.replaceAll("\n", "%0A")}`);
  }
}
const sh = (args: readonly string[], cwd: string) =>
  new Promise<ShResult>((resolve) =>
    execFile(
      "git",
      args,
      {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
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
async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await sh(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

async function main(system: System): Promise<void> {
  const call = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ) => {
    const r = await fetch(`${system.base}/api/v3/repos/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const text = await r.text();
    const json: unknown = text === "" ? null : JSON.parse(text);
    return { status: r.status, text, json };
  };
  /** The call's `sha` (or a ref's object's), once it answered `status`. */
  const made = async (
    path: string,
    who: Account,
    body: unknown,
    method = "POST",
    status = 201,
  ): Promise<string> => {
    const r = await call(method, path, who.token, body);
    expect(r.status === status, `${method} ${path}: ${r.text}`);
    const o = obj(r.json);
    return str(("object" in o && "ref" in o ? obj(o["object"]) : o)["sha"]);
  };
  const refusal = async (
    path: string,
    who: Account,
    body: unknown,
    method = "POST",
  ): Promise<string> => {
    const r = await call(method, path, who.token, body);
    expect(r.status >= 400, `${method} ${path} was taken: ${r.text}`);
    return `${String(r.status)} ${str(obj(r.json)["message"])}`;
  };
  const is = (got: string, want: string) =>
    expect(got === want, `said ${got}, not ${want}`);

  const pia = await system.person("pia");
  const gus = await system.person("gus");
  const repo = await system.repo(pia, "r", { private: false });
  const seed = join(tmp, "seed");
  await git(tmp, "init", "-q", "-b", "main", seed);
  mkdirSync(join(seed, "docs"));
  writeFileSync(join(seed, "docs/a.md"), "a\n");
  writeFileSync(join(seed, "code.txt"), "a\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-qm", "seed");
  await git(seed, "push", "-q", system.remote(repo, pia), "main");
  const main = await git(seed, "rev-parse", "HEAD");
  const heads = (b: string) => `${repo}/git/refs/heads/${b}`;

  /** A commit of `content` at `path` on `parent`, made as Octokit's clients do: not yet on a ref. */
  const commitOn = async (
    parent: string,
    who: Account,
    path: string,
    content: string,
  ) => {
    const blob = await made(`${repo}/git/blobs`, who, { content });
    const tree = await made(`${repo}/git/trees`, who, {
      base_tree: parent,
      tree: [{ path, mode: "100644", type: "blob", sha: blob }],
    });
    return await made(`${repo}/git/commits`, who, {
      message: `Change ${path}`,
      tree,
      parents: [parent],
    });
  };

  await check("a branch made from main's tip", async () => {
    is(
      await made(`${repo}/git/refs`, pia, {
        ref: "refs/heads/start",
        sha: main,
      }),
      main,
    );
    const r = await call("GET", `${repo}/git/ref/heads/start`, pia.token);
    is(str(obj(obj(r.json)["object"])["sha"]), main);
    is(
      await refusal(`${repo}/git/refs`, pia, {
        ref: "refs/heads/start",
        sha: main,
      }),
      "422 Reference already exists",
    );
  });

  await check(
    "blob, tree, commit and ref: git clones it whole, the caller its author",
    async () => {
      const tip = await commitOn(main, pia, "docs/new/b.md", "héllo\n");
      is(
        await made(`${repo}/git/refs`, pia, {
          ref: "refs/heads/topic",
          sha: tip,
        }),
        tip,
      );
      const dir = join(tmp, "topic");
      await git(
        tmp,
        "clone",
        "-q",
        "-b",
        "topic",
        system.remote(repo, pia),
        dir,
      );
      await git(dir, "fsck", "--strict", "--full");
      is(await git(dir, "show", "HEAD:docs/new/b.md"), "héllo");
      is(await git(dir, "show", "HEAD:code.txt"), "a");
      is(await git(dir, "log", "-1", "--format=%an|%cn|%P"), `pia|pia|${main}`);
      const read = await call("GET", `${repo}/git/commits/${tip}`, pia.token);
      is(str(obj(read.json)["message"]), "Change docs/new/b.md");
      const log = await call("GET", `${repo}/commits/${tip}`, pia.token);
      is(str(obj(obj(log.json)["pushed_by"])["agent"]), "pia");
    },
  );

  await check("a ref moves forward, and back only by force", async () => {
    const tip = await commitOn(main, pia, "code.txt", "b\n");
    const move = { sha: tip, force: false };
    is(await made(heads("start"), pia, move, "PATCH", 200), tip);
    is(
      await refusal(heads("start"), pia, { sha: main }, "PATCH"),
      "422 Update is not a fast forward",
    );
    is(
      await made(heads("start"), pia, { sha: main, force: true }, "PATCH", 200),
      main,
    );
    is(
      await refusal(heads("none"), pia, { sha: main }, "PATCH"),
      "422 Reference does not exist",
    );
  });

  await check("an annotated tag, as a release tool makes one", async () => {
    const tag = await made(`${repo}/git/tags`, pia, {
      tag: "v1",
      message: "One\n",
      object: main,
      type: "commit",
      tagger: {
        name: "Mona",
        email: "mona@example.com",
        date: "2026-01-02T03:04:05-08:00",
      },
    });
    is(
      await made(`${repo}/git/refs`, pia, { ref: "refs/tags/v1", sha: tag }),
      tag,
    );
    await git(seed, "fetch", "-q", system.remote(repo, pia), "tag", "v1");
    await git(seed, "fsck", "--strict");
    is(await git(seed, "rev-parse", "v1^{commit}"), main);
    is(
      await git(
        seed,
        "for-each-ref",
        "--format=%(taggerdate:iso-strict)",
        "refs/tags/v1",
      ),
      "2026-01-02T03:04:05-08:00",
    );
  });

  await check("what isn't there is refused in GitHub's words", async () => {
    const none = "1".repeat(40);
    is(
      await refusal(`${repo}/git/refs`, pia, {
        ref: "refs/heads/x",
        sha: none,
      }),
      "422 Object does not exist",
    );
    is(
      await refusal(`${repo}/git/trees`, pia, {
        tree: [{ path: "a", mode: "100644", type: "blob", sha: none }],
      }),
      `422 tree.sha ${none} is not a valid blob`,
    );
    is(
      await refusal(`${repo}/git/commits`, pia, { message: "m", tree: none }),
      "422 Tree SHA does not exist",
    );
  });

  await check(
    "a commit only the parent has reads in a fork as one that isn't there",
    async () => {
      const secret = await commitOn(main, pia, "code.txt", "not merged\n");
      await made(`${repo}/git/refs`, pia, {
        ref: "refs/heads/aside",
        sha: secret,
      });
      const forked = await call("POST", `${repo}/forks`, gus.token, {
        default_branch_only: true,
      });
      expect(forked.status === 202, `forked: ${forked.text}`);
      const fork = str(obj(forked.json)["full_name"]);
      let at = "";
      for (let i = 0; i < 60 && at === ""; i++) {
        const r = await call("GET", `${fork}/git/ref/heads/main`, gus.token);
        if (r.status === 200) at = str(obj(obj(r.json)["object"])["sha"]);
        else await new Promise((done) => setTimeout(done, 500));
      }
      is(at, main);
      const ref = "refs/heads/x";
      const none = "1".repeat(40);
      const said = [];
      for (const sha of [secret, none])
        said.push(await refusal(`${fork}/git/refs`, gus, { ref, sha }));
      is(said[0] ?? "", "422 Object does not exist");
      is(said[0] ?? "", said[1] ?? "");
      const tree = await git(seed, "rev-parse", "HEAD^{tree}");
      const child = [];
      for (const sha of [secret, none])
        child.push(
          await refusal(`${fork}/git/commits`, gus, {
            message: "m",
            tree,
            parents: [sha],
          }),
        );
      is(child[0] ?? "", child[1] ?? "");
      const base = [];
      for (const sha of [secret, none])
        base.push(
          await refusal(`${fork}/git/trees`, gus, { base_tree: sha, tree: [] }),
        );
      is(base[0] ?? "", base[1] ?? "");
      is(await made(`${fork}/git/refs`, gus, { ref, sha: main }), main);
    },
  );

  await check("a writer held to some paths is held to them here", async () => {
    const bot = await system.agentOf(pia, "writer");
    const given = await call(
      "PUT",
      `${repo}/collaborators/${encodeURIComponent(bot.login)}`,
      pia.token,
      { permission: "push", paths: ["docs/"] },
    );
    expect(given.status < 300, `given: ${given.text}`);
    const inside = await commitOn(main, bot, "docs/bot.md", "x\n");
    const outside = await commitOn(main, bot, "code.txt", "x\n");
    const at = (b: string, sha: string) => ({ ref: `refs/heads/${b}`, sha });
    is(await made(`${repo}/git/refs`, bot, at("bot", inside)), inside);
    const said = await refusal(`${repo}/git/refs`, bot, at("bot2", outside));
    expect(said.startsWith("4") && said.includes("docs/"), `said ${said}`);
    const moved = await refusal(
      heads("bot"),
      bot,
      { sha: outside, force: true },
      "PATCH",
    );
    expect(moved.startsWith("4"), `said ${moved}`);
    is(await made(`${repo}/git/refs`, bot, at("bot3", main)), main);
  });

  await check("a protected branch is", async () => {
    const put = await call(
      "PUT",
      `${repo}/branches/main/protection`,
      pia.token,
      {
        required_status_checks: null,
        enforce_admins: true,
        required_pull_request_reviews: { required_approving_review_count: 1 },
        restrictions: null,
      },
    );
    expect(put.status === 200, `protected: ${put.text}`);
    const tip = await commitOn(main, pia, "code.txt", "straight to main\n");
    await refusal(heads("main"), pia, { sha: tip }, "PATCH");
    const r = await call("GET", `${repo}/git/ref/heads/main`, pia.token);
    is(str(obj(obj(r.json)["object"])["sha"]), main);
  });

  await check("who can't write makes nothing", async () => {
    const said = [
      await refusal(`${repo}/git/blobs`, gus, { content: "a" }),
      await refusal(`${repo}/git/refs`, gus, {
        ref: "refs/heads/g",
        sha: main,
      }),
    ];
    expect(
      said.every((s) => s.startsWith("403")),
      said.join("; "),
    );
  });

  await check("4 MiB blobs ten at a time; a larger one is 413", async () => {
    const bytes = Buffer.alloc(4 * 1024 * 1024, 7);
    const shas = await Promise.all(
      Array.from({ length: 10 }, (_, i) => {
        bytes[0] = i;
        return made(`${repo}/git/blobs`, pia, {
          content: bytes.toString("base64"),
          encoding: "base64",
        });
      }),
    );
    expect(new Set(shas).size === 10, "ten blobs, ten ids");
    const over = await refusal(`${repo}/git/blobs`, pia, {
      content: "a".repeat(6 * 1024 * 1024),
    });
    expect(over.startsWith("413"), over);
  });
}

let system: System | undefined;
try {
  system = await startSystem({
    tmp,
    port: await servePort(),
    token: "api-test-token",
  });
  await main(system);
} catch (e) {
  failures++;
  console.log(`FAIL setup: ${String((e as Error).stack)}`);
} finally {
  await system?.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures > 0 ? `${String(failures)} failed` : "all passed");
process.exit(failures > 0 ? 1 : 0);
