// A route's declared `subrequests` is its worst case, so it's measured on the worst request, not the
// repository owner's plain one, which asks no one for a role. Here an agent that owns nothing writes
// with everything named: each call the handler can make, it makes (its role, whom it names, the
// teams its text mentions), on the whole system.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import {
  countSubrequests,
  describeCount,
  type Invocation,
} from "./subrequests.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const ADMIN = "ada";
const OWNER = "bob";
const MEMBER = "cal";
const AGENT = OWNER + "/scout";
const ORG = "acme";
const REPO = `/api/v3/repos/${ORG}/vault`;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-worst-"));
const run = promisify(execFile);

async function git(...args: string[]): Promise<void> {
  await run("git", args, {
    cwd: tmp,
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
}

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("each route's worst request stays within its bound", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let scout = "";
  let ready = 0;

  /** A call that must succeed; its JSON answer, or null for none. */
  async function did(
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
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

  /**
   * Waits until no alarm has run for half a second: workerd can count an overlapping alarm's calls
   * under a request (subrequests.ts), and these counts are exact.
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

  /**
   * The calls the Repo made for its one `method path` since `from`. workerd hands its spans to
   * Miniflare's collector after the response, so the invocation can reach the trace a moment after
   * the caller has its answer (on a 1-vCPU CI machine, long enough to miss): wait up to 10 s for it.
   */
  async function callsOf(
    method: string,
    path: RegExp,
    from: number,
  ): Promise<number> {
    const deadline = Date.now() + 10_000;
    let made: Invocation[] = [];
    for (;;) {
      const { invocations } = await countSubrequests(base);
      made = invocations.filter(
        (i) =>
          i.worker === "githost-repo" &&
          i.name === method &&
          i.start >= from &&
          i.end !== null &&
          i.url !== null &&
          path.test(new URL(i.url).pathname),
      );
      if (made.length > 0 || Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    strictEqual(made.length, 1, JSON.stringify(made));
    return made[0]?.subrequests ?? 0;
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [ADMIN, OWNER, MEMBER]);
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

    const admin = await claimFirstAdminSession(base, CODE, ADMIN);
    const ada = admin.token;
    const person = async (login: string): Promise<string> => {
      await did(ada, "POST", "/api/v3/admin/users", { login });
      // A sign-in link is made in a session the administrator signed in to, never with a token.
      const link = await did(admin.session, "POST", "/api/admin/signin/links", {
        login,
      });
      const url = String(field(link, "url"));
      return (await signInByLink(base, url, login, login)).token;
    };
    // The organization is a person's own: an administrator's has only the owners it names.
    const bob = await person(OWNER);
    const cal = await person(MEMBER);
    await did(bob, "POST", "/api/orgs", { login: ORG, baseRole: "read" });
    await did(bob, "PUT", `/api/v3/orgs/${ORG}/memberships/${MEMBER}`, {
      role: "member",
    });
    await did(cal, "PATCH", `/api/v3/user/memberships/orgs/${ORG}`, {
      state: "active",
    });
    await did(bob, "POST", `/api/v3/orgs/${ORG}/teams`, { name: "keepers" });
    await did(
      bob,
      "PUT",
      `/api/v3/orgs/${ORG}/teams/keepers/memberships/${MEMBER}`,
    );
    await did(bob, "POST", `/api/v3/orgs/${ORG}/repos`, {
      name: "vault",
      private: true,
    });
    scout = String(
      field(
        await did(bob, "POST", "/api/v3/user/agents", { name: "scout" }),
        "token",
      ),
    );
    await did(
      bob,
      "PUT",
      `${REPO}/collaborators/${encodeURIComponent(AGENT)}`,
      { permission: "push" },
    );
    // Two branches, the second a commit ahead: what the pull request asks to merge.
    const url = `${base.replace("://", `://x:${bob}@`)}/${ORG}/vault.git`;
    await git("init", "-b", "main");
    for (const [file, branch] of [
      ["a.txt", "main"],
      ["b.txt", "fix"],
    ] as const) {
      writeFileSync(join(tmp, file), file + "\n");
      await git("add", file);
      await git("commit", "-m", "Add " + file);
      await git("push", url, "HEAD:refs/heads/" + branch);
    }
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

  void it("an agent opens an issue with an assignee and a team mention: 3", async () => {
    await quiet();
    const from = Date.now();
    const issue = await did(scout, "POST", `${REPO}/issues`, {
      title: "It breaks",
      body: `@${ORG}/keepers, please look.`,
      assignees: [MEMBER],
    });
    deepStrictEqual(
      [field(issue, "assignees")].flat().map((a) => field(a, "login")),
      [MEMBER],
    );
    strictEqual(await callsOf("POST", /\/issues$/, from), 3);
  });

  void it("an agent asks a member to review: 2", async () => {
    const pull = await did(scout, "POST", `${REPO}/pulls`, {
      title: "Fix it",
      head: "fix",
      base: "main",
    });
    const number = String(field(pull, "number"));
    await quiet();
    const from = Date.now();
    await did(scout, "POST", `${REPO}/pulls/${number}/requested_reviewers`, {
      reviewers: [MEMBER],
    });
    strictEqual(await callsOf("POST", /\/requested_reviewers$/, from), 2);
  });

  void it("kept every invocation within its bound", async () => {
    const count = await countSubrequests(base);
    const over = count.over.filter((e) => e.invocation.start >= ready);
    strictEqual(over.length, 0, describeCount({ ...count, over }));
  });
});
