#!/usr/bin/env node
// What every /api/v3 answer shares, over HTTP on the running system: tags and 304s, HEAD, a wrong
// method's Allow, an error's shape, and the fixes that came with them (a pull out of a queue it
// isn't in, a commit named in capitals, release notes as HTML).
//   node tests/api/conventions.ts --serve     (its own serve:system on a free port)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type Person, type System } from "./system.ts";
import { arr, num, obj, str } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/conventions.ts --serve");
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-conventions-"));
let failures = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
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
function eq(got: unknown, want: unknown, what: string): void {
  if (JSON.stringify(got) !== JSON.stringify(want))
    throw new Error(
      `${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`,
    );
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

async function run(system: System): Promise<void> {
  const pia: Person = await system.person("pia");
  const repo = await system.repo(pia, "shared");
  const send = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<Answer> => {
    const r = await fetch(`${system.base}/api/v3${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${pia.token}`,
        "Content-Type": "application/json",
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, headers: r.headers, text: await r.text() };
  };
  const ok = async (
    method: string,
    path: string,
    body?: unknown,
    headers?: Readonly<Record<string, string>>,
  ): Promise<unknown> => {
    const r = await send(method, path, body, headers);
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)} ${r.text}`);
    return r.text === "" ? null : (JSON.parse(r.text) as unknown);
  };
  const at = `/repos/${repo}`;
  const put = async (path: string, branch: string, text: string) =>
    str(
      obj(
        obj(
          await ok("PUT", `${at}/contents/${path}`, {
            message: `Add ${path}`,
            content: Buffer.from(text).toString("base64"),
            branch,
          }),
        )["commit"],
      )["sha"],
    );
  const main = await put("README.md", "main", "# Shared\n");

  await check(
    "a read is tagged, answers 304 to its tag at no charge, and 200 once something changes",
    async () => {
      const path = `${at}/issues`;
      const first = await send("GET", path);
      const tag = first.headers.get("etag") ?? "";
      if (first.status !== 200 || tag === "")
        throw new Error(`no tag: ${String(first.status)} ${first.text}`);
      const ask = () => send("GET", path, undefined, { "If-None-Match": tag });
      const again = await ask();
      eq([again.status, again.text], [304, ""], "unchanged");
      eq(again.headers.get("etag"), tag, "its tag");
      eq(
        again.headers.get("x-ratelimit-remaining"),
        first.headers.get("x-ratelimit-remaining"),
        "what's left of the limit",
      );
      await ok("POST", path, { title: "One" });
      const changed = await ask();
      eq(
        [changed.status, changed.headers.get("etag") === tag],
        [200, false],
        "changed",
      );
    },
  );

  await check("HEAD answers as GET does, without the body", async () => {
    for (const path of [at, `${at}/issues`, `${at}/commits`]) {
      const get = await send("GET", path);
      const head = await send("HEAD", path);
      eq(
        [head.status, head.text, head.headers.get("etag")],
        [200, "", get.headers.get("etag")],
        path,
      );
    }
    eq((await send("HEAD", "/repos/pia/none")).status, 404, "one that isn't");
  });

  await check(
    "a wrong method says which are right, and an error where it's documented",
    async () => {
      const wrong = await send("PUT", `${at}/issues`);
      eq(
        [wrong.status, wrong.headers.get("allow")],
        [405, "GET, HEAD, POST"],
        wrong.text,
      );
      const missing = obj(
        JSON.parse((await send("GET", "/repos/pia/none")).text),
      );
      eq(missing["status"], "404", "its status");
      eq(
        new URL(str(missing["documentation_url"])).pathname,
        "/docs/api/v3",
        "its documentation",
      );
    },
  );

  await check("a feed says how often to poll", async () => {
    for (const path of ["/notifications", `${at}/events`])
      eq((await send("GET", path)).headers.get("x-poll-interval"), "60", path);
  });

  await check(
    "a pull request leaves a queue it isn't in with 204, and is found by its commit in capitals",
    async () => {
      await ok("POST", `${at}/git/refs`, {
        ref: "refs/heads/topic",
        sha: main,
      });
      const tip = await put("topic.txt", "topic", "topic\n");
      const pull = num(
        obj(
          await ok("POST", `${at}/pulls`, {
            title: "Topic",
            head: "topic",
            base: "main",
          }),
        )["number"],
      );
      eq(
        (await send("DELETE", `${at}/pulls/${String(pull)}/queue`)).status,
        204,
        "out of no queue",
      );
      const found = arr(
        await ok("GET", `${at}/commits/${tip.toUpperCase()}/pulls`),
      );
      eq(
        found.map((p) => obj(p)["number"]),
        [pull],
        "the commit's pull requests",
      );
    },
  );

  await check("a release's notes come as HTML when asked for", async () => {
    await ok("POST", `${at}/releases`, {
      tag_name: "v1",
      target_commitish: "main",
      body: "**Bold** news",
    });
    const read = async (accept: string) =>
      obj(
        await ok("GET", `${at}/releases/latest`, undefined, { Accept: accept }),
      )["body_html"];
    const html = await read("application/vnd.github.html+json");
    if (typeof html !== "string" || !html.includes("<strong>Bold</strong>"))
      throw new Error(`body_html is ${JSON.stringify(html)}`);
    eq(
      (await read("application/vnd.github+json")) ?? null,
      null,
      "unasked for",
    );
  });
}

let system: System | undefined;
try {
  system = await startSystem({
    tmp,
    port: await servePort(),
    token: "conventions",
  });
  await run(system);
} catch (e) {
  failures++;
  console.log(`FAIL setup: ${String((e as Error).stack)}`);
} finally {
  await system?.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "all passed" : `${String(failures)} failed`);
process.exit(failures === 0 ? 0 : 1);
