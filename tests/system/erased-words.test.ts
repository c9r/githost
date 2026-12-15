// What someone edited away or deleted is gone for a stranger, on the whole system: a secret posted in
// a public repository as a comment, an issue's body, a review and a line comment,
// seen by someone else first (so the reads below do find it), then taken back, and looked for again in
// every page and API read that shows what happened there. The pages drawn from the feed show only
// repositories a person has something to do with, so those are read as the reviewer too. apps/repo/test/words.test.ts looks in the
// rows themselves.
import { deepStrictEqual, ok } from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { countSubrequests } from "./subrequests.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const OWNER = "ada";
const STRANGER = "sam";
const REVIEWER = "bob";
const REPO = `/api/v3/repos/${OWNER}/open`;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-words-"));
/** What's written in each place, so a leak says which. */
const secret = (place: string): string => `hunter2-${place}`;

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("words taken back, as a stranger reads", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let ada = "";
  let bob = { token: "", session: "" };
  let sam = { token: "", session: "" };
  let ready = 0;
  /** The pull request's head. */
  let head = "";

  /**
   * Wait until the Repo's alarms have been still for a moment, or ten seconds: the trace can count an
   * alarm's calls against a request that overlaps it (subrequests.ts WAIVERS), and the last case
   * holds each request to its bound.
   */
  async function quiet(): Promise<void> {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const { invocations } = await countSubrequests(base);
      const since = Date.now() - 500;
      if (
        !invocations.some(
          (i) => i.name === "alarm" && (i.end === null || i.end > since),
        )
      )
        return;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async function did(
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    if (method !== "GET") await quiet();
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        Authorization: "Bearer " + credential,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
    return text === "" ? null : JSON.parse(text);
  }

  /** The pages drawn from the feed, read by the stranger and by the reviewer. */
  const PAGES = [`/${OWNER}`, `/${REVIEWER}`, "/activity", `/${OWNER}/open`];
  /** The API reads that tell what happened, with the stranger's token. */
  const reads = (pull: number, issue: number): readonly string[] => [
    `${REPO}/events`,
    `${REPO}/activity`,
    `${REPO}/issues/${String(issue)}`,
    `${REPO}/issues/${String(issue)}/comments`,
    `${REPO}/issues/${String(issue)}/timeline`,
    `${REPO}/issues/${String(pull)}/timeline`,
    `${REPO}/pulls/${String(pull)}/comments`,
    `${REPO}/pulls/${String(pull)}/reviews`,
    `${REPO}/issues/comments`,
    `/api/v3/search/issues?q=hunter2`,
  ];

  /** Every place's secret found in any of the reads, or only in the reviewer's pages of the feed. */
  async function found(
    pull: number,
    issue: number,
    feedOnly = false,
  ): Promise<string[]> {
    const seen = new Set<string>();
    const look = (text: string): void => {
      for (const m of text.matchAll(/hunter2-([a-z-]+)/g))
        if (m[1] !== undefined) seen.add(m[1]);
    };
    const page = async (path: string, session: string): Promise<void> => {
      const res = await fetch(base + path, {
        headers: { cookie: "githost_session=" + session },
      });
      const text = await res.text();
      ok(res.ok, `${path}: ${String(res.status)} ${text.slice(0, 300)}`);
      look(text);
    };
    for (const path of PAGES) await page(path, bob.session);
    if (!feedOnly)
      for (const path of [
        ...PAGES,
        `/${OWNER}/open/issues/${String(issue)}`,
        `/${OWNER}/open/pull/${String(pull)}`,
      ])
        await page(path, sam.session);
    for (const path of feedOnly ? [] : reads(pull, issue))
      look(JSON.stringify(await did(sam.token, "GET", path)));
    return [...seen].toSorted();
  }

  /** What the Tenant's feed holds reaches it by a queue: read until `want`, or ten seconds. */
  async function until(
    want: readonly string[],
    pull: number,
    issue: number,
    feedOnly = false,
  ): Promise<string[]> {
    const end = Date.now() + 10_000;
    for (;;) {
      await quiet();
      const now = await found(pull, issue, feedOnly);
      if (JSON.stringify(now) === JSON.stringify(want) || Date.now() > end)
        return now;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [OWNER, STRANGER, REVIEWER]);
    idp = provider;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        ...provider.env,
        GITHOST_COUNT_SUBREQUESTS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    let tail = "";
    createInterface({ input: child.stderr }).on("line", (l) => {
      tail = (tail + l + "\n").slice(-4000);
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
    ada = (await claimFirstAdminSession(base, CODE, OWNER)).token;
    const person = async (
      login: string,
    ): Promise<{ token: string; session: string }> => {
      await did(ada, "POST", "/api/v3/admin/users", { login });
      const link = await did(ada, "POST", "/api/admin/signin/links", { login });
      return signInByLink(base, String(field(link, "url")), login, login);
    };
    sam = await person(STRANGER);
    bob = await person(REVIEWER);
    await did(ada, "POST", "/api/v3/user/repos", {
      name: "open",
      private: false,
    });
    const git = (...args: string[]): string =>
      execFileSync("git", args, {
        cwd: tmp,
        encoding: "utf8",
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
        timeout: 60_000,
      }).trim();
    const commit = (file: string): void => {
      writeFileSync(join(tmp, file), "one\n");
      git("add", file);
      git("commit", "-m", file);
    };
    git("init", "-b", "main");
    commit("README.md");
    git("switch", "-c", "fix");
    commit("a.txt");
    head = git("rev-parse", "HEAD");
    git(
      "push",
      `${base.replace("://", `://x:${ada}@`)}/${OWNER}/open.git`,
      "main",
      "fix",
    );
    await did(ada, "PUT", `${REPO}/collaborators/${REVIEWER}`, {
      permission: "push",
    });
    const invites = await did(
      bob.token,
      "GET",
      "/api/v3/user/repository_invitations",
    );
    const invite = Array.isArray(invites) ? field(invites[0], "id") : undefined;
    if (typeof invite === "number")
      await did(
        bob.token,
        "PATCH",
        `/api/v3/user/repository_invitations/${String(invite)}`,
      );
    ready = Date.now();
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

  void it("finds each before it's taken back, and none after", async () => {
    const pull = Number(
      field(
        await did(ada, "POST", `${REPO}/pulls`, {
          title: "Fix it",
          head: "fix",
          base: "main",
        }),
        "number",
      ),
    );
    const issue = Number(
      field(
        await did(ada, "POST", `${REPO}/issues`, {
          title: "It breaks",
          body: secret("body"),
        }),
        "number",
      ),
    );
    const comment = async (place: string): Promise<string> =>
      String(
        field(
          await did(ada, "POST", `${REPO}/issues/${String(issue)}/comments`, {
            body: secret(place),
          }),
          "id",
        ),
      );
    const edited = await comment("edited");
    const deleted = await comment("deleted");
    const line = String(
      field(
        await did(ada, "POST", `${REPO}/pulls/${String(pull)}/comments`, {
          body: secret("line"),
          path: "a.txt",
          line: 1,
          side: "RIGHT",
          commit_id: head,
        }),
        "id",
      ),
    );
    const review = String(
      field(
        await did(bob.token, "POST", `${REPO}/pulls/${String(pull)}/reviews`, {
          body: secret("review"),
          event: "COMMENT",
        }),
        "id",
      ),
    );
    const all = ["body", "deleted", "edited", "line", "review"];
    deepStrictEqual(await until(all, pull, issue), all);
    // The pages drawn from the feed quote each comment and review (not an issue's own text), so
    // finding none there later says something. The feed has them a moment after the issue's page.
    const quoted = ["deleted", "edited", "line", "review"];
    deepStrictEqual(await until(quoted, pull, issue, true), quoted);

    await did(ada, "PATCH", `${REPO}/issues/${String(issue)}`, {
      body: "never mind",
    });
    await did(ada, "PATCH", `${REPO}/issues/comments/${edited}`, {
      body: "never mind",
    });
    await did(ada, "DELETE", `${REPO}/issues/comments/${deleted}`);
    await did(ada, "DELETE", `${REPO}/pulls/comments/${line}`);
    await did(
      bob.token,
      "PUT",
      `${REPO}/pulls/${String(pull)}/reviews/${review}`,
      {
        body: "never mind",
      },
    );
    deepStrictEqual(await until([], pull, issue), []);
    // And once everything queued has had time to arrive, still none.
    await new Promise((r) => setTimeout(r, 3_000));
    deepStrictEqual(await found(pull, issue), []);
  });

  void it("kept every invocation within its bound", async () => {
    const count = await countSubrequests(base);
    ok(count.invocations.some((i) => i.start >= ready));
    deepStrictEqual(
      count.over.filter((e) => e.invocation.start >= ready),
      [],
    );
  });
});
