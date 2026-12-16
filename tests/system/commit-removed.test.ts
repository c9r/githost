// Removing a commit for good, on the whole system with real credentials and the real engine
// (docs/api/archived-refs.md, "Removing a commit"; Repo packs/removal-ops.ts). A commit a branch
// holds is shown as in the way; once the branch is rewritten, what confirming lets go of (kept tips,
// a closed pull) is named; confirmed, it ends gone, and then nothing serves it to anyone by its id:
// git, the API, the web. Everything is read once before, signed out and in, so a cache that kept it
// would show (rev-authority's proof for open holes 16 and 28).
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { STRANGER_TTL_S } from "../../apps/web/src/lib/stranger-pages.ts";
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
const WRITER = "bob";
const REPO = OWNER + "/open";
const API = `/api/v3/repos/${REPO}`;
const SECRET = "hunter2-" + randomBytes(8).toString("hex");
const tmp = mkdtempSync(
  join(process.env.TMPDIR ?? tmpdir(), "system-removal-"),
);
const run = promisify(execFile);

/** Each place `servedById` looks: the removed commit's file and tree by their own ids. */
// Not raw: its ref names a commit, and a file's id there isn't a way to read the file (a blob id as
// the ref answers 500 today, reported apart).
const BY_ID = ["file by id", "tree by id", "git fetch by id"];

/** Each place `served` looks. */
const EVERYWHERE = [
  "commit",
  "tree",
  "file",
  "history",
  "archive",
  "commit page",
  "file page",
  "raw file",
  "git fetch",
];

function field(v: unknown, ...keys: readonly (string | number)[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("a commit removed for good", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let ada = "";
  let bob = "";
  let first = "";
  let secret = "";
  /** The secret's file in `secret`, and `secret`'s tree, by their own ids. */
  let blob = "";
  let tree = "";
  let later = "";
  let clean = "";
  let pullNumber = 0;
  /** The clone the commits were made in, which still has the removed ones. */
  let old = "";
  let ready = 0;
  /** A visitor's address, a new one each request: strangers are limited by address. */
  let address = 0;

  const call = (
    credential: string | null,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> =>
    fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        ...(credential === null
          ? {
              "CF-Connecting-IP": `10.2.${String(++address >> 8)}.${String(address & 255)}`,
            }
          : { Authorization: "Bearer " + credential }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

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

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, {
      cwd,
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
      timeout: 120_000,
    });
    return stdout.trim();
  }

  const gitUrl = (credential: string | null): string =>
    (credential === null ? base : base.replace("://", `://x:${credential}@`)) +
    `/${REPO}.git`;

  /**
   * Whether `sha` arrives in a new repository that fetches it by its id. What git says when it
   * doesn't is the engine's to word; that nothing came is what's checked, and that a clone still
   * works shows a refusal is of the commit, not of the repository.
   */
  async function fetches(
    credential: string | null,
    sha: string,
  ): Promise<boolean> {
    const dir = mkdtempSync(join(tmp, "fetch-"));
    await git(dir, "init", "-q");
    const took = (...args: string[]): Promise<boolean> =>
      git(dir, ...args).then(
        () => true,
        () => false,
      );
    const fetched = await took(
      "fetch",
      "-q",
      "--depth=1",
      gitUrl(credential),
      sha,
    );
    strictEqual(await took("cat-file", "-e", sha), fetched);
    return fetched;
  }

  /**
   * Where a commit is served: every place that answered it, by name. A commit that stays is asked for
   * in the same places after, as a control.
   */
  async function served(
    credential: string | null,
    sha: string,
    file: string,
  ): Promise<readonly string[]> {
    const at: readonly (readonly [string, string])[] = [
      ["commit", `${API}/commits/${sha}`],
      ["tree", `${API}/git/trees/${sha}`],
      ["file", `${API}/contents/${file}?ref=${sha}`],
      ["history", `${API}/commits?sha=${sha}`],
      ["archive", `${API}/tarball/${sha}`],
      ["commit page", `/${REPO}/commit/${sha}`],
      ["file page", `/${REPO}/blob?ref=${sha}&path=${file}`],
      ["raw file", `/${REPO}/raw?ref=${sha}&path=${file}`],
    ];
    const found: string[] = [];
    for (const [name, path] of at) {
      const res = await call(credential, "GET", path);
      const text = await res.text();
      ok(res.status < 500, `${name}: ${String(res.status)} ${text}`);
      if (res.status < 400 || text.includes(SECRET)) found.push(name);
    }
    if (await fetches(credential, sha)) found.push("git fetch");
    return found;
  }

  /**
   * Where the commit's file (`blob`) and tree are served by their own ids: anyone who saw an id once
   * (a push's output, an old clone, a review comment) can ask for it so.
   */
  async function servedById(
    credential: string | null,
    blob: string,
    tree: string,
  ): Promise<readonly string[]> {
    const at: readonly (readonly [string, string])[] = [
      ["file by id", `${API}/git/blobs/${blob}`],
      ["tree by id", `${API}/git/trees/${tree}`],
    ];
    const found: string[] = [];
    for (const [name, path] of at) {
      const res = await call(credential, "GET", path);
      const text = await res.text();
      ok(res.status < 500, `${name}: ${String(res.status)} ${text}`);
      if (res.status < 400 || text.includes(SECRET)) found.push(name);
    }
    if (await fetches(credential, blob)) found.push("git fetch by id");
    return found;
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [OWNER, WRITER]);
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
    const admin = await claimFirstAdminSession(base, CODE, OWNER);
    ada = admin.token;
    await did(ada, "POST", "/api/v3/admin/users", { login: WRITER });
    const link = await did(admin.session, "POST", "/api/admin/signin/links", {
      login: WRITER,
    });
    bob = (await signInByLink(base, String(field(link, "url")), WRITER, WRITER))
      .token;
    await did(ada, "POST", "/api/v3/user/repos", {
      name: "open",
      private: false,
    });
    await did(ada, "PUT", `${API}/collaborators/${WRITER}`, {
      permission: "push",
    });
    const invited = await did(
      bob,
      "GET",
      "/api/v3/user/repository_invitations",
    );
    const id = field(invited, 0, "id");
    if (id !== undefined)
      await did(
        bob,
        "PATCH",
        `/api/v3/user/repository_invitations/${JSON.stringify(id)}`,
      );

    // main gets a secret, then a commit on top; a pull from a branch at the secret is closed.
    const work = mkdtempSync(join(tmp, "work-"));
    old = work;
    await git(work, "init", "-q", "-b", "main");
    await git(work, "remote", "add", "origin", gitUrl(ada));
    const commit = async (file: string, text: string): Promise<string> => {
      writeFileSync(join(work, file), text);
      await git(work, "add", file);
      await git(work, "commit", "-q", "-m", "Add " + file);
      return git(work, "rev-parse", "HEAD");
    };
    first = await commit("README.md", "# open\n");
    await git(work, "push", "-q", "origin", "main");
    secret = await commit("password.txt", SECRET + "\n");
    later = await commit("notes.txt", "notes\n");
    await git(work, "push", "-q", "origin", "HEAD:refs/heads/topic");
    const pull = await did(ada, "POST", `${API}/pulls`, {
      title: "Notes",
      head: "topic",
      base: "main",
    });
    pullNumber = Number(field(pull, "number"));
    await did(ada, "PATCH", `${API}/pulls/${String(pullNumber)}`, {
      state: "closed",
    });
    // Then main takes them anyway, by a push.
    await git(work, "push", "-q", "origin", "main");
    await git(work, "reset", "-q", "--hard", first);
    clean = await commit("clean.txt", "clean\n");
    await git(work, "push", "-q", "origin", "HEAD:refs/heads/fix");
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

  const removals = API + "/archived-refs/removals";

  /** The removal `id` once it's past `states`, read every 250 ms for at most `ms`. */
  async function settled(
    id: unknown,
    states: readonly string[],
    ms: number,
  ): Promise<unknown> {
    const asked = Date.now();
    for (;;) {
      const r = await did(ada, "GET", `${removals}/${String(id)}`);
      if (!states.includes(String(field(r, "state")))) return r;
      ok(Date.now() - asked < ms, `still ${String(field(r, "state"))}`);
      await new Promise((res) => setTimeout(res, 250));
    }
  }

  void it("shows a branch that holds it as in the way, and changes nothing", async () => {
    for (const who of [null, ada])
      deepStrictEqual(await served(who, secret, "password.txt"), EVERYWHERE);
    // The control for the reads by id after the removal: each answers while the commit is held.
    blob = (await git(old, "rev-parse", secret + ":password.txt")).trim();
    tree = (await git(old, "rev-parse", secret + "^{tree}")).trim();
    for (const who of [null, ada])
      deepStrictEqual(await servedById(who, blob, tree), BY_ID);
    strictEqual(
      (await call(null, "POST", removals, { commit: secret })).status,
      401,
    );
    const byWriter = await call(bob, "POST", removals, { commit: secret });
    ok([403, 404].includes(byWriter.status), String(byWriter.status));
    const asked = await call(ada, "POST", removals, { commit: secret });
    strictEqual(asked.status, 202);
    const id = field(await asked.json(), "id");
    const shown = await settled(id, ["looking"], 120_000);
    strictEqual(field(shown, "state"), "shown");
    deepStrictEqual(
      new Set(
        (field(shown, "look", "in_the_way") as { ref?: string }[]).map(
          (b) => b.ref,
        ),
      ),
      new Set(["refs/heads/main", "refs/heads/topic"]),
    );
    const confirm = await call(
      ada,
      "POST",
      `${removals}/${String(id)}/confirm`,
    );
    strictEqual(confirm.status, 409, "a shown removal can't be confirmed");
    deepStrictEqual(await served(null, secret, "password.txt"), EVERYWHERE);
  });

  void it("names what it lets go of, and once confirmed, is served by nothing, to anyone", async () => {
    // Clear what's in the way: main rewritten without it, topic deleted. Both tips are kept.
    await git(old, "push", "-q", "-f", "origin", clean + ":refs/heads/main");
    await git(old, "push", "-q", "origin", ":refs/heads/topic");
    const asked = await did(ada, "POST", removals, { commit: secret });
    const id = field(asked, "id");
    const counted = await settled(id, ["looking", "counting"], 120_000);
    strictEqual(field(counted, "state"), "ready", JSON.stringify(counted));
    deepStrictEqual(field(counted, "look", "in_the_way"), []);
    const named = field(counted, "lets_go", "named") as {
      kind: string;
      ref?: string;
      number?: number;
    }[];
    deepStrictEqual(
      new Set(named.map((h) => h.kind + ":" + String(h.ref ?? h.number))),
      new Set([
        "archived-ref:refs/heads/main",
        "archived-ref:refs/heads/topic",
        "pull:" + String(pullNumber),
      ]),
    );
    strictEqual(
      (await call(bob, "POST", `${removals}/${String(id)}/confirm`)).status >=
        403,
      true,
    );
    const confirmed = await did(
      ada,
      "POST",
      `${removals}/${String(id)}/confirm`,
    );
    strictEqual(field(confirmed, "confirmed_by", "login"), OWNER);
    const at = Date.now();
    const end = await settled(id, ["confirmed", "removing"], 300_000);
    strictEqual(field(end, "state"), "gone", JSON.stringify(end));
    console.log(`# gone ${String(Date.now() - at)} ms after confirming`);

    // Past a signed-out page's copy, read before.
    await new Promise((r) => setTimeout(r, (STRANGER_TTL_S + 1) * 1000));
    for (const who of [null, bob, ada])
      for (const sha of [secret, later])
        deepStrictEqual(
          await served(who, sha, "password.txt"),
          [],
          `${String(who)} ${sha}`,
        );
    // Its file and tree by their own ids, once the scan after the removal is in force (at gone).
    for (const who of [null, bob, ada])
      deepStrictEqual(
        await servedById(who, blob, tree),
        [],
        `${String(who)} by id`,
      );
    for (const sha of [secret, later]) {
      const compare = await call(
        ada,
        "GET",
        `${API}/compare/${first}...${sha}`,
      );
      const text = await compare.text();
      ok(compare.status >= 400 && compare.status < 500, `compare ${text}`);
      ok(!text.includes(SECRET), "compare");
    }
    // What stays is served, and whole.
    for (const who of [null, ada])
      deepStrictEqual(await served(who, clean, "clean.txt"), EVERYWHERE);
    const clone = join(tmp, "clone");
    await git(tmp, "clone", "-q", gitUrl(null), clone);
    await git(clone, "fsck", "--strict");

    // The pull it let go of stays closed.
    const reopen = await call(
      ada,
      "PATCH",
      `${API}/pulls/${String(pullNumber)}`,
      {
        state: "open",
      },
    );
    strictEqual(reopen.status, 422, await reopen.text());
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
