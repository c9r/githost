// What a force push took back, on the whole system with real credentials and the real engine
// (docs/api/archived-refs.md). The list of it is for who can write there, on a public repository too;
// and once the repository's administrator removes a kept tip, its commit stops being served to anyone,
// by git, the API and the web, as soon as reclaim has rewritten the packs. Everything is read once
// before, signed out and in, so a cache that kept it would show.
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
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
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-kept-"));
const run = promisify(execFile);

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

void describe("a kept tip removed for good", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let ada = "";
  let bob = "";
  let secret = "";
  let later = "";
  let clean = "";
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
   * `blob`, named in a new tree by a writer, is answered exactly as an id nothing here holds: the
   * same status, and the same words with the id in them.
   */
  async function absent(credential: string, blob: string): Promise<void> {
    const named = async (sha: string): Promise<string> => {
      const res = await call(credential, "POST", `${API}/git/trees`, {
        tree: [{ path: "f", mode: "100644", type: "blob", sha }],
      });
      return `${String(res.status)} ${(await res.text()).replaceAll(sha, "<sha>")}`;
    };
    const nowhere = await named("1".repeat(40));
    ok(nowhere.startsWith("422 "), nowhere);
    strictEqual(await named(blob), nowhere);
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
    // A sign-in link is made in a session the administrator signed in to, never with a token.
    const link = await did(admin.session, "POST", "/api/admin/signin/links", {
      login: WRITER,
    });
    bob = (await signInByLink(base, String(field(link, "url")), WRITER, WRITER))
      .token;
    await did(ada, "POST", "/api/v3/user/repos", {
      name: "open",
      private: false,
    });

    // main holds a secret for two commits, then is rewritten without it.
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
    const first = await commit("README.md", "# open\n");
    await git(work, "push", "-q", "origin", "main");
    secret = await commit("password.txt", SECRET + "\n");
    await git(work, "push", "-q", "origin", "main");
    later = await commit("notes.txt", "notes\n");
    await git(work, "push", "-q", "origin", "main");
    await git(work, "reset", "-q", "--hard", first);
    clean = await commit("clean.txt", "clean\n");
    await git(work, "push", "-q", "-f", "origin", "main");
    // A branch deleted with nothing of its own.
    await git(work, "push", "-q", "origin", first + ":refs/heads/old-idea");
    await git(work, "push", "-q", "origin", ":refs/heads/old-idea");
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

  const list = API + "/archived-refs";

  void it("lists what was taken back only for who can write", async () => {
    for (const q of ["", "?deleted=1", "?ref=refs/heads/main"]) {
      strictEqual((await call(null, "GET", list + q)).status, 401, q);
      strictEqual((await call(bob, "GET", list + q)).status, 403, q);
    }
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
    const branches = await (
      await call(null, "GET", `/${REPO}/branches`)
    ).text();
    ok(branches.includes(">main<"), "the branches page");
    ok(
      !/old-idea|Deleted branches/.test(branches),
      "nothing of what's deleted",
    );
    const kept = await did(bob, "GET", list + "?ref=refs/heads/main");
    deepStrictEqual(
      [field(kept, 0, "sha"), field(kept, 0, "reason"), field(kept, 1)],
      [later, "force_push", undefined],
    );
  });

  void it("advertises nothing a force push took back while it's kept, sets it apart once reclaim looks, and gives a restored commit to every clone", async () => {
    // Before reclaim looks: every pack listed at the force push is marked as a move's, and what a
    // kept tip reaches may be read by id by any reader (archived-refs.md, access.md "What a reader
    // can be sent"), so a clone may stream the packs whole and contain the kept commits. No ref
    // names them, and the clone is whole.
    const first = join(tmp, "kept-first");
    await git(tmp, "clone", "-q", gitUrl(null), first);
    await git(first, "fsck", "--strict");
    const advertised = await git(first, "ls-remote", "origin");
    for (const sha of [secret, later])
      ok(!advertised.includes(sha), "advertised before reclaim: " + sha);

    // Reclaim scans and splits what only the kept tips reach into a hidden pack, and no pack is
    // marked any more: clones stream from the stored packs again.
    const state = `/api/admin/repos/${encodeURIComponent(REPO)}/reclaim`;
    const settled = async (): Promise<unknown> => {
      const asked = Date.now();
      for (;;) {
        const s = await did(ada, "GET", state);
        const packs = field(s, "packs");
        if (
          Array.isArray(packs) &&
          field(s, "job") === null &&
          packs.some((p) => field(p, "hidden") === true) &&
          packs.every((p) => field(p, "marked") === false)
        )
          return s;
        ok(
          Date.now() - asked < 180_000,
          "not split three minutes on: " + JSON.stringify(s),
        );
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    await settled();
    const split = join(tmp, "kept-split");
    await git(tmp, "clone", "-q", gitUrl(null), split);
    await git(split, "fsck", "--strict");
    for (const sha of [secret, later])
      await rejects(git(split, "cat-file", "-e", sha), "after the split");
    await git(split, "fetch", "-q", "origin");
    for (const sha of [secret, later])
      await rejects(git(split, "cat-file", "-e", sha), "in a fetch");
    // Kept, it's still served by its id, to be restored.
    strictEqual(
      (await call(ada, "GET", `${API}/commits/${later}`)).status,
      200,
    );
    // Named in a tree it's made, as a read by id gives it, and a ref at a commit of that tree reaches
    // into the hidden pack: the write marks it, so every clone still gets the whole of what it reaches.
    const notes = await git(old, "rev-parse", later + ":notes.txt");
    const tree = await did(bob, "POST", `${API}/git/trees`, {
      tree: [{ path: "notes.txt", mode: "100644", type: "blob", sha: notes }],
    });
    const made = await did(bob, "POST", `${API}/git/commits`, {
      message: "notes again",
      tree: field(tree, "sha"),
      parents: [clean],
    });
    const pointed = await call(bob, "POST", `${API}/git/refs`, {
      ref: "refs/heads/notes",
      sha: field(made, "sha"),
    });
    strictEqual(pointed.status, 201, await pointed.text());
    const marked = await did(ada, "GET", state);
    const packs = field(marked, "packs");
    ok(
      Array.isArray(packs) &&
        packs.some(
          (p) => field(p, "hidden") === true && field(p, "marked") === true,
        ),
      "a hidden pack marked: " + JSON.stringify(marked),
    );
    const named = join(tmp, "kept-named");
    await git(tmp, "clone", "-q", gitUrl(null), named);
    await git(named, "fsck", "--strict");
    await git(named, "cat-file", "-e", notes);
    await git(named, "push", "-q", gitUrl(ada), ":refs/heads/notes");
    const notesKept = await did(ada, "GET", list + "?ref=refs/heads/notes");
    deepStrictEqual(
      await did(
        ada,
        "DELETE",
        `${list}?archive=${encodeURIComponent(String(field(notesKept, 0, "name")))}`,
      ),
      { removed: 1 },
    );

    // Restored to a branch: the hidden packs are marked, so the engine builds the clone, whole. (The
    // scan that re-splits it comes on reclaim's ten-minute cadence: the engine's split test and
    // reclaimPick's cover that part.)
    const kept = await did(ada, "GET", list + "?ref=refs/heads/main");
    const archive = String(field(kept, 0, "name"));
    await did(ada, "POST", list + "/restore", {
      archive,
      ref: "refs/heads/rescued",
    });
    const restored = join(tmp, "kept-restored");
    await git(tmp, "clone", "-q", gitUrl(null), restored);
    await git(restored, "fsck", "--strict");
    await git(restored, "cat-file", "-e", later);
    // Deleted again, and its own kept tip removed, so main's is the one the next case removes.
    await git(first, "push", "-q", gitUrl(ada), ":refs/heads/rescued");
    const rescued = await did(ada, "GET", list + "?ref=refs/heads/rescued");
    deepStrictEqual(
      await did(
        ada,
        "DELETE",
        `${list}?archive=${encodeURIComponent(String(field(rescued, 0, "name")))}`,
      ),
      { removed: 1 },
    );
  });

  void it("is served until removed, then by nothing, to anyone", async () => {
    for (const who of [null, ada])
      for (const sha of [secret, later])
        deepStrictEqual(await served(who, sha, "password.txt"), EVERYWHERE);
    const ofMain = await did(ada, "GET", list + "?ref=refs/heads/main");
    const name = String(field(ofMain, 0, "name"));
    const at = `${list}?archive=${encodeURIComponent(name)}`;
    strictEqual((await call(null, "DELETE", at)).status, 401);
    strictEqual((await call(bob, "DELETE", at)).status, 403, "a writer");
    deepStrictEqual(await did(ada, "DELETE", at), { removed: 1 });
    // Named by id once it's removed, it's answered as never stored, before the rewrite or after.
    const password = await git(old, "rev-parse", secret + ":password.txt");
    await absent(bob, password);
    deepStrictEqual(await did(ada, "GET", list + "?ref=refs/heads/main"), []);

    const asked = Date.now();
    while (await fetches(null, later)) {
      ok(Date.now() - asked < 120_000, "still fetched two minutes on");
      await new Promise((r) => setTimeout(r, 500));
    }
    console.log(`# gone ${String(Date.now() - asked)} ms after the removal`);
    // Past a signed-out page's copy, read just before.
    await new Promise((r) => setTimeout(r, (STRANGER_TTL_S + 1) * 1000));
    for (const who of [null, bob, ada])
      for (const sha of [later, secret])
        deepStrictEqual(
          await served(who, sha, "password.txt"),
          [],
          `${String(who)} ${sha}`,
        );

    // What stays is served in every one of those places, and whole.
    for (const who of [null, ada])
      deepStrictEqual(await served(who, clean, "clean.txt"), EVERYWHERE);
    const clone = join(tmp, "clone");
    await git(tmp, "clone", "-q", gitUrl(null), clone);
    await git(clone, "fsck", "--strict");
    strictEqual(
      await git(clone, "log", "--format=%s"),
      "Add clean.txt\nAdd README.md",
    );
  });

  void it("gives no clone or fetch a commit whose push was refused beside one that landed", async () => {
    const work = join(tmp, "half");
    await git(tmp, "clone", "-q", gitUrl(ada), work);
    const commit = async (file: string): Promise<string> => {
      await git(work, "switch", "-q", "-c", file, "origin/main");
      writeFileSync(join(work, file), file + "\n");
      await git(work, "add", file);
      await git(work, "commit", "-q", "-m", "Add " + file);
      return git(work, "rev-parse", "HEAD");
    };
    const [landed, turnedAway] = [await commit("landed"), await commit("not")];
    // One pack for both refs; nobody may write refs/archive/*.
    const pushed = git(
      work,
      "push",
      "-q",
      "origin",
      "landed",
      "not:refs/archive/not",
    );
    await rejects(pushed, "a ref was refused");
    // What only the refused ref reached is answered as never stored, to a writer naming it by id.
    await absent(ada, await git(work, "rev-parse", turnedAway + ":not"));
    const clone = join(tmp, "after-refusal");
    await git(tmp, "clone", "-q", gitUrl(null), clone);
    await git(clone, "cat-file", "-e", landed);
    await rejects(git(clone, "cat-file", "-e", turnedAway), "in a clone");
    // An update, from a client that had all but the push.
    await git(clone, "update-ref", "-d", "refs/remotes/origin/landed");
    await git(clone, "fetch", "-q", "origin");
    await rejects(git(clone, "cat-file", "-e", turnedAway), "in a fetch");
  });

  void it("answers a read by id of what nothing here reaches as it answers one never pushed", async () => {
    const work = join(tmp, "by-id");
    await git(tmp, "clone", "-q", gitUrl(ada), work);
    const commit = async (branch: string, file: string): Promise<string> => {
      await git(work, "switch", "-q", "-c", branch, "origin/main");
      writeFileSync(
        join(work, file),
        branch + " " + randomBytes(8).toString("hex") + "\n",
      );
      await git(work, "add", file);
      await git(work, "commit", "-q", "-m", "Add " + file);
      return git(work, "rev-parse", "HEAD");
    };
    // What landed whole: read by id like anything a ref reaches.
    const landed = await commit("by-id-landed", "landed.txt");
    await git(work, "push", "-q", "origin", "by-id-landed");
    // Then a push one of whose refs is refused, beside one that lands: its pack holds both.
    const beside = await commit("by-id-beside", "beside.txt");
    const away = await commit("by-id-away", "away.txt");
    const never = await commit("by-id-never", "never.txt");
    await rejects(
      git(
        work,
        "push",
        "-q",
        "origin",
        "by-id-beside",
        "by-id-away:refs/archive/away",
      ),
      "a ref was refused",
    );
    strictEqual(
      (await call(ada, "GET", `${API}/commits/${beside}`)).status,
      200,
      "the ref that landed beside it, by its tip",
    );
    const ids = async (sha: string, file: string) => ({
      commit: sha,
      tree: await git(work, "rev-parse", sha + "^{tree}"),
      blob: await git(work, "rev-parse", `${sha}:${file}`),
      file,
    });
    const [here, there, nowhere] = [
      await ids(landed, "landed.txt"),
      await ids(away, "away.txt"),
      await ids(never, "never.txt"),
    ];
    /** Every read by id, of `o`'s commit, its tree and its file. */
    const reads = (o: typeof here): readonly (readonly [string, string])[] => [
      ["commit", `${API}/commits/${o.commit}`],
      ["git commit", `${API}/git/commits/${o.commit}`],
      ["tree", `${API}/git/trees/${o.tree}`],
      ["commit's tree", `${API}/git/trees/${o.commit}`],
      ["blob", `${API}/git/blobs/${o.blob}`],
      ["file at it", `${API}/contents/${o.file}?ref=${o.commit}`],
      ["history from it", `${API}/commits?sha=${o.commit}`],
      ["commit page", `/${REPO}/commit/${o.commit}`],
      ["file page", `/${REPO}/blob?ref=${o.commit}&path=${o.file}`],
      ["raw file", `/${REPO}/raw?ref=${o.commit}&path=${o.file}`],
    ];
    /** What each read answers, its ids put back as the never-pushed one's. */
    const answers = async (credential: string | null, o: typeof here) => {
      const out: Record<string, string> = {};
      for (const [name, path] of reads(o)) {
        const res = await call(credential, "GET", path);
        let text = await res.text();
        ok(res.status < 500, `${name}: ${String(res.status)} ${text}`);
        for (const k of ["commit", "tree", "blob", "file"] as const)
          text = text.replaceAll(o[k], nowhere[k]);
        // A page carries its own nonces: its status is what's compared.
        out[name] = path.startsWith("/api/")
          ? `${String(res.status)} ${text}`
          : String(res.status);
      }
      return out;
    };
    for (const credential of [null, ada]) {
      const control = await answers(credential, here);
      deepStrictEqual(
        Object.entries(control)
          .filter(([, a]) => !a.startsWith("2"))
          .map(([name]) => name),
        [],
        "what landed is read by id",
      );
      const refused = await answers(credential, there);
      // Not served (GitHub's own 404, or its 422 for a commit), and in the very words an id never pushed gets.
      for (const [name, a] of Object.entries(refused))
        ok(a.startsWith("404") || a.startsWith("422"), `${name}: ${a}`);
      deepStrictEqual(refused, await answers(credential, nowhere));
    }
    ok(!(await fetches(null, there.commit)), "git fetch by its id");
    ok(await fetches(null, here.commit), "what landed, by its id");
    // A partial clone asks for each file by its id when it's read.
    const partial = join(tmp, "by-id-partial");
    await git(
      tmp,
      "clone",
      "-q",
      "--filter=blob:none",
      "--no-checkout",
      gitUrl(null),
      partial,
    );
    strictEqual(
      await git(partial, "cat-file", "-p", here.blob),
      await git(work, "cat-file", "-p", here.blob),
    );
    await rejects(
      git(partial, "cat-file", "-p", there.blob),
      "a file nothing here reaches",
    );
  });

  void it("removes every one at once when asked to", async () => {
    strictEqual(
      field(await did(ada, "GET", list), 0, "ref"),
      "refs/heads/old-idea",
    );
    strictEqual((await call(bob, "DELETE", list + "?all=1")).status, 403);
    strictEqual((await call(ada, "DELETE", list)).status, 422, "never assumed");
    deepStrictEqual(await did(ada, "DELETE", list + "?all=1"), { removed: 1 });
    const asked = Date.now();
    while (field(await did(ada, "GET", list), 0) !== undefined) {
      ok(Date.now() - asked < 60_000, "still listed a minute on");
      await new Promise((r) => setTimeout(r, 250));
    }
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
