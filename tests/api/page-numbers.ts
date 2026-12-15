#!/usr/bin/env node
// Counting pages, as GitHub's scripts do (`page=1`, `page=2`, until one comes back empty): on every
// list that takes a number, the same items in the same order as following Link, however the list is
// kept. Past what a list counts, and on one that can't, a refusal that says to follow Link, since a
// short answer would read as the end.
//   node tests/api/page-numbers.ts --serve     (its own serve:system on a free port)
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type Account, type System } from "./system.ts";
import { must, obj, type ShResult } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/page-numbers.ts --serve");
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-pages-"));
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
    console.log(`FAIL ${name}: ${(e as Error).message}`);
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
  const pia = await system.person("pia");
  const gus = await system.person("gus");
  const ann = await system.person("ann");
  const bot = await system.agentOf(pia, "bot");
  await system.agentOf(pia, "cab");
  await system.agentOf(pia, "dot");
  const repo = await system.repo(pia, "r");
  for (const name of ["s", "t", "u", "v"]) await system.repo(pia, name);
  const send = async (
    who: Account,
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const r = await fetch(
      path.startsWith("http") ? path : `${system.base}/api/v3${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${who.token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? null : JSON.stringify(body),
      },
    );
    const text = await r.text();
    const json: unknown = text === "" ? null : JSON.parse(text);
    return { status: r.status, text, json, link: r.headers.get("link") };
  };
  const made = async (
    who: Account,
    path: string,
    body: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await send(who, "POST", path, body);
    expect(
      r.status === 200 || r.status === 201,
      `${who.login}: POST ${path} → ${String(r.status)}: ${r.text}`,
    );
    return obj(r.json);
  };

  const R = `/repos/${repo}`;
  for (const who of [gus.login, ann.login, bot.login])
    await system.grant(repo, pia, who, "push");
  const work = join(tmp, "work");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "seed");
  for (let i = 1; i <= 5; i++) await git(work, "tag", `v${String(i)}`);
  await git(work, "branch", "topic");
  await git(work, "push", "-q", "--tags", system.remote(repo, pia), "main");
  await git(work, "checkout", "-q", "topic");
  writeFileSync(join(work, "a.txt"), "one\nTWO\nthree\n");
  await git(work, "commit", "-qam", "topic");
  await git(work, "push", "-q", system.remote(repo, pia), "topic");
  const sha = await git(work, "rev-parse", "main");
  const pull = obj(
    await made(pia, `${R}/pulls`, {
      title: "Topic",
      head: "topic",
      base: "main",
    }),
  );
  const P = `${R}/pulls/${String(pull["number"])}`;
  for (let i = 1; i <= 5; i++) {
    const n = String(i);
    await made(i % 2 === 0 ? gus : pia, `${R}/issues`, { title: `Issue ${n}` });
    await made(pia, `${R}/labels`, { name: `label-${n}`, color: "336699" });
    await made(pia, `${R}/milestones`, { title: `M${n}` });
    await made(pia, `${R}/releases`, { tag_name: `v${n}` });
    await made(pia, `${R}/statuses/${sha}`, {
      state: "success",
      context: `check-${n}`,
    });
    await made(gus, `${P}/reviews`, { event: "COMMENT", body: `Review ${n}` });
    await made(gus, `${P}/comments`, {
      path: "a.txt",
      line: 2,
      body: `Line ${n}`,
    });
    await made(ann, `${R}/issues/${String(pull["number"])}/comments`, {
      body: `Comment ${n}`,
    });
  }
  // The pending review, which gus's list of reviews ends with.
  await made(gus, `${P}/reviews`, { body: "Not sent yet" });
  const said = `${R}/issues/${String(pull["number"])}`;
  for (const content of ["+1", "heart", "rocket", "eyes", "laugh"])
    await made(ann, `${said}/reactions`, { content });

  /** The items of a page: a bare array, or the one list in GitHub's envelope. */
  const itemsIn = (json: unknown): Record<string, unknown>[] => {
    const list = Array.isArray(json)
      ? json
      : Object.values(obj(json)).find((v) => Array.isArray(v));
    if (!Array.isArray(list)) throw new Error("not a list");
    return list.map((x: unknown) => obj(x));
  };
  const keyOf = (x: Record<string, unknown>): string =>
    String(x["id"] ?? x["ref"] ?? x["login"] ?? x["name"]);
  const page = async (who: Account, path: string): Promise<string[]> => {
    const r = await send(who, "GET", path);
    expect(r.status === 200, `GET ${path} → ${String(r.status)}: ${r.text}`);
    return itemsIn(r.json).map(keyOf);
  };
  const numbered = async (who: Account, path: string): Promise<string[]> => {
    const all: string[] = [];
    const q = path.includes("?") ? "&" : "?";
    for (let n = 1; n <= 40; n++) {
      const got = await page(who, `${path}${q}per_page=2&page=${String(n)}`);
      if (got.length === 0) return all;
      all.push(...got);
    }
    throw new Error(`${path}: 40 pages and no empty one`);
  };
  const linked = async (who: Account, path: string): Promise<string[]> => {
    const all: string[] = [];
    let at: string | undefined =
      path + (path.includes("?") ? "&" : "?") + "per_page=2";
    for (let n = 1; at !== undefined && n <= 40; n++) {
      const r = await send(who, "GET", at);
      expect(r.status === 200, `GET ${at} → ${String(r.status)}: ${r.text}`);
      all.push(...itemsIn(r.json).map(keyOf));
      at = /<([^>]+)>; rel="next"/.exec(r.link ?? "")?.[1];
    }
    return all;
  };

  const LISTS: readonly (readonly [Account, string, number])[] = [
    [pia, `${R}/issues?state=all`, 6],
    [pia, `${R}/issues?state=all&sort=updated&direction=asc`, 6],
    [pia, `${R}/issues?creator=${gus.login}`, 2],
    [pia, `${R}/issues/comments`, 5],
    [pia, `${said}/comments`, 5],
    [pia, `${said}/reactions`, 5],
    [pia, `${R}/labels`, 5],
    [pia, `${R}/milestones`, 5],
    [pia, `${R}/pulls?state=all`, 1],
    [pia, `${P}/reviews`, 5],
    [gus, `${P}/reviews`, 6],
    [pia, `${P}/comments`, 5],
    [pia, `${R}/pulls/comments`, 5],
    [pia, `${R}/releases`, 5],
    [pia, `${R}/tags`, 5],
    [pia, `${R}/branches`, 2],
    [pia, `${R}/commits/${sha}/statuses`, 5],
    [pia, `${R}/activity`, 7],
    [pia, `${R}/collaborators`, 4],
    [pia, `/users/${pia.login}/repos`, 5],
    [pia, "/user/repos", 5],
    [pia, "/user/agents", 3],
  ];
  for (const [who, path, least] of LISTS)
    await check(
      `${path.replace(R, "…").replace(sha, "<sha>")} as ${who.login}: counted or followed, the same`,
      async () => {
        const [byNumber, byLink] = [
          await numbered(who, path),
          await linked(who, path),
        ];
        expect(
          JSON.stringify(byNumber) === JSON.stringify(byLink),
          `by number ${byNumber.join(" ")}; by Link ${byLink.join(" ")}`,
        );
        expect(
          new Set(byNumber).size === byNumber.length,
          `repeats: ${byNumber.join(" ")}`,
        );
        expect(
          byNumber.length >= least,
          `${String(byNumber.length)} items, not ${String(least)} or more`,
        );
      },
    );

  await check("a numbered page's Link goes on from it", async () => {
    const r = await send(pia, "GET", `${R}/issues?state=all&per_page=2&page=2`);
    const next = must(
      /<([^>]+)>; rel="next"/.exec(r.link ?? "")?.[1],
      "a next",
    );
    expect(
      JSON.stringify(await page(pia, next)) ===
        JSON.stringify(
          await page(pia, `${R}/issues?state=all&per_page=2&page=3`),
        ),
      "page 2's next isn't page 3",
    );
  });

  await check(
    "a number too deep, or on a list that can't count, is refused and says what to do",
    async () => {
      for (const path of [
        `${R}/issues?per_page=100&page=102`,
        "/user/repos?per_page=100&page=12",
        `${said}/timeline?page=2`,
        `${P}/threads?page=2`,
        `${R}/issues?page=0`,
      ]) {
        const r = await send(pia, "GET", path);
        expect(
          r.status === 422,
          `GET ${path} → ${String(r.status)}: ${r.text}`,
        );
        expect(
          /Link|1 or more/.test(String(obj(r.json)["message"])),
          `GET ${path}: ${r.text}`,
        );
      }
      expect(
        (await page(pia, `${R}/issues?per_page=100&page=101`)).length === 0,
        "the deepest page isn't an empty one",
      );
    },
  );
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
