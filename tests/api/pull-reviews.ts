#!/usr/bin/env node
// Reviewing a pull request over REST, start to finish: a review gathered in draft and sent, its
// comments answered, reacted to, resolved and applied, a verdict dismissed, and the merge left to
// happen when it may.
//   node tests/api/pull-reviews.ts --serve     (its own serve:system on a free port)
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type Account, type System } from "./system.ts";
import { must, obj, str, type ShResult } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/pull-reviews.ts --serve");
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-reviews-"));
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
  const repo = await system.repo(pia, "r");
  const send = async (
    who: Account,
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const r = await fetch(`${system.base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${who.token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const text = await r.text();
    const json: unknown = text === "" ? null : JSON.parse(text);
    return { status: r.status, text, json };
  };
  /** A call on the repository that must answer `status`; its JSON. */
  const ok = async (
    who: Account,
    status: number,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await send(who, method, `/repos/${repo}${path}`, body);
    expect(
      r.status === status,
      `${who.login}: ${method} ${path} → ${String(r.status)}, not ${String(status)}: ${r.text}`,
    );
    return r.json;
  };
  const list = (v: unknown): Record<string, unknown>[] => {
    if (!Array.isArray(v)) throw new Error("not a list");
    return v.map((x: unknown) => obj(x));
  };
  const idOf = (v: unknown): string => String(obj(v)["id"]);
  await system.grant(repo, pia, gus.login, "push");
  await system.grant(repo, pia, ann.login, "push");
  const work = join(tmp, "work");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "seed");
  await git(work, "push", "-q", system.remote(repo, pia), "main");
  let n = 0;
  /** A pull request of pia's that changes line 2 of a.txt. */
  const opened = async (): Promise<string> => {
    const branch = `topic-${String(++n)}`;
    await git(work, "checkout", "-q", "-B", branch, "main");
    writeFileSync(join(work, "a.txt"), `one\nTWO ${String(n)}\nthree\n`);
    await git(work, "commit", "-qam", branch);
    await git(work, "push", "-q", system.remote(repo, pia), branch);
    const p = await ok(pia, 201, "POST", "/pulls", {
      title: branch,
      head: branch,
      base: "main",
    });
    return `/pulls/${String(obj(p)["number"])}`;
  };
  const line = (body: string) => ({ path: "a.txt", line: 2, body });

  await check(
    "a review started is its author's alone until it's sent, whole, and then tells whom it names",
    async () => {
      const pull = await opened();
      const review = idOf(
        await ok(gus, 200, "POST", `${pull}/reviews`, {
          comments: [line("First.")],
        }),
      );
      const at = `${pull}/reviews/${review}`;
      const added = idOf(
        await ok(gus, 201, "POST", `${at}/comments`, line("@ann, is this so?")),
      );
      const extra = idOf(
        await ok(gus, 201, "POST", `${at}/comments`, line("Never mind.")),
      );
      await ok(gus, 204, "DELETE", `/pulls/comments/${extra}`);
      const [first] = list(await ok(gus, 200, "GET", `${at}/comments`));
      const firstId = idOf(first);
      await ok(gus, 200, "PATCH", `/pulls/comments/${firstId}`, {
        body: "First, reworded.",
      });
      const states = async (who: Account) =>
        list(await ok(who, 200, "GET", `${pull}/reviews`)).map(
          (r) => r["state"],
        );
      expect((await states(gus)).join() === "PENDING", "gus doesn't see it");
      expect((await states(pia)).join() === "", "pia sees a draft");
      await ok(pia, 404, "GET", at);
      await ok(pia, 404, "GET", `/pulls/comments/${firstId}`);
      await ok(pia, 404, "POST", `${at}/events`, { event: "COMMENT" });

      const sent = obj(
        await ok(gus, 200, "POST", `${at}/events`, {
          event: "REQUEST_CHANGES",
          body: "Two things.",
        }),
      );
      expect(
        idOf(sent) === review && sent["state"] === "CHANGES_REQUESTED",
        `sent: ${JSON.stringify(sent)}`,
      );
      const comments = list(await ok(pia, 200, "GET", `${at}/comments`));
      expect(
        JSON.stringify(comments.map((c) => [idOf(c), c["body"]])) ===
          JSON.stringify([
            [firstId, "First, reworded."],
            [added, "@ann, is this so?"],
          ]),
        `its comments: ${JSON.stringify(comments.map((c) => [c["id"], c["body"]]))}`,
      );
      await ok(gus, 422, "POST", `${at}/events`, { event: "APPROVE" });
      await ok(gus, 422, "DELETE", at);
      // A notification settles some seconds after what it's about.
      const until = Date.now() + 60_000;
      for (;;) {
        const told = await send(ann, "GET", "/notifications");
        if (told.status === 200 && told.text.includes(`${pull}"`)) break;
        expect(Date.now() < until, `ann wasn't told: ${told.text}`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    },
  );

  await check("a pending review discarded leaves nothing", async () => {
    const pull = await opened();
    const review = idOf(
      await ok(gus, 200, "POST", `${pull}/reviews`, {
        event: "PENDING",
        body: "Hm.",
      }),
    );
    await ok(gus, 200, "PUT", `${pull}/reviews/${review}`, { body: "Hm!" });
    const gone = obj(await ok(gus, 200, "DELETE", `${pull}/reviews/${review}`));
    expect(gone["body"] === "Hm!", "its edited body wasn't kept");
    await ok(gus, 404, "GET", `${pull}/reviews/${review}`);
  });

  await check("a verdict dismissed no longer stands", async () => {
    const pull = await opened();
    const review = idOf(
      await ok(gus, 200, "POST", `${pull}/reviews`, {
        event: "REQUEST_CHANGES",
        body: "No.",
      }),
    );
    const r = obj(
      await ok(pia, 200, "PUT", `${pull}/reviews/${review}/dismissals`, {
        message: "Settled in person.",
      }),
    );
    expect(r["state"] === "DISMISSED", `it's ${String(r["state"])}`);
  });

  await check(
    "a suggestion is reacted to, applied as a commit, and its thread resolved",
    async () => {
      const [pull, other] = [await opened(), await opened()];
      const id = idOf(
        await ok(gus, 201, "POST", `${pull}/comments`, {
          ...line("Smaller:\n\n```suggestion\ntwo, smaller\n```"),
        }),
      );
      const reactions = `/pulls/comments/${id}/reactions`;
      const heart = idOf(
        await ok(pia, 201, "POST", reactions, { content: "heart" }),
      );
      expect(
        list(await ok(gus, 200, "GET", reactions)).length === 1,
        "the reaction isn't listed",
      );
      await ok(pia, 204, "DELETE", `${reactions}/${heart}`);
      expect(
        list(await ok(gus, 200, "GET", reactions)).length === 0,
        "the reaction is still there",
      );

      const applied = obj(
        await ok(pia, 201, "POST", `${pull}/suggestions`, {
          comments: [Number(id)],
        }),
      );
      const now = obj(obj(await ok(pia, 200, "GET", pull))["head"]);
      expect(applied["sha"] === now["sha"], "the head isn't the new commit");
      await git(
        work,
        "fetch",
        "-q",
        system.remote(repo, pia),
        str(now["ref"], "ref"),
      );
      const text = await git(work, "show", "FETCH_HEAD:a.txt");
      expect(text === "one\ntwo, smaller\nthree", `a.txt is ${text}`);

      const threads = list(await ok(gus, 200, "GET", `${pull}/threads`));
      const thread = idOf(must(threads[0], "a thread"));
      await ok(pia, 404, "PUT", `${other}/threads/${thread}/resolution`);
      for (const [method, resolved] of [
        ["PUT", true],
        ["DELETE", false],
      ] as const) {
        const t = await ok(
          pia,
          200,
          method,
          `${pull}/threads/${thread}/resolution`,
        );
        expect(
          obj(t)["is_resolved"] === resolved,
          `${method}: is_resolved isn't ${String(resolved)}`,
        );
      }
    },
  );

  await check(
    "auto-merge waits for a required review, goes when it comes, and turns off",
    async () => {
      const [pull, off] = [await opened(), await opened()];
      // Off until the repository allows it, as on GitHub.
      await ok(pia, 422, "PUT", `${pull}/auto-merge`, {});
      await ok(pia, 200, "PATCH", "", { allow_auto_merge: true });
      await ok(pia, 200, "PUT", "/branches/main/protection", {
        required_pull_request_reviews: { required_approving_review_count: 1 },
        required_status_checks: null,
        enforce_admins: true,
        restrictions: null,
      });
      for (const p of [pull, off]) {
        const on = obj(
          await ok(pia, 200, "PUT", `${p}/auto-merge`, {
            merge_method: "squash",
          }),
        );
        expect(
          on["merged"] === false && on["auto_merge"] !== null,
          `it isn't waiting: ${JSON.stringify([on["merged"], on["auto_merge"]])}`,
        );
      }
      await ok(pia, 204, "DELETE", `${off}/auto-merge`);
      expect(
        obj(await ok(pia, 200, "GET", off))["auto_merge"] === null,
        "it's still on",
      );
      await ok(gus, 200, "POST", `${pull}/reviews`, { event: "APPROVE" });
      const until = Date.now() + 60_000;
      while (obj(await ok(pia, 200, "GET", pull))["merged"] !== true) {
        expect(Date.now() < until, "approved, it never merged");
        await new Promise((r) => setTimeout(r, 500));
      }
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
