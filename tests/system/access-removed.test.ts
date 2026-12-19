// Taking access away holds on the very next request, over the API and over git (docs/api/accounts.md,
// "When a change of access takes effect"), on the whole system with real credentials. Each case reads
// first, so the repository holds its owner's yes, then takes it away and reads again at once, with no
// wait and no retry: a collaborator removed, a role lowered, a member leaving an organization, and
// someone taken off a team; and the event feed, read from a cursor held from before. The
// many-repositories case is apps/repo/test/tenant-domain.test.ts's.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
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
const KEEPER = "bob";
const MEMBER = "cal";
const AGENT = OWNER + "/scout";
const ORG = "acme";
const DEN = `${OWNER}/den`;
const VAULT = `${ORG}/vault`;

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("access taken away holds on the next request", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let ada = "";
  let bob = "";
  let cal = "";
  let calCookie = "";
  let scout = "";
  let ready = 0;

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

  /** The status git gets asking for `repo`'s refs, to fetch or to push. */
  async function git(
    credential: string,
    repo: string,
    service: "git-upload-pack" | "git-receive-pack",
  ): Promise<number> {
    const res = await fetch(
      `${base}/${repo}.git/info/refs?service=${service}`,
      {
        headers: {
          Authorization:
            "Basic " + Buffer.from("x:" + credential).toString("base64"),
        },
      },
    );
    await res.arrayBuffer();
    return res.status;
  }

  /** What the API and git each answer a read of `repo`. */
  async function reads(
    credential: string,
    repo: string,
  ): Promise<{ readonly api: number; readonly git: number }> {
    const res = await call(credential, "GET", `/api/v3/repos/${repo}/issues`);
    await res.arrayBuffer();
    return {
      api: res.status,
      git: await git(credential, repo, "git-upload-pack"),
    };
  }

  const READS = { api: 200, git: 200 };
  const NOTHING = { api: 404, git: 404 };

  /** The member in the organization, whether or not the case before left them in it. */
  async function joinOrg(): Promise<void> {
    const membership = await did(
      bob,
      "PUT",
      `/api/v3/orgs/${ORG}/memberships/${MEMBER}`,
      { role: "member" },
    );
    if (field(membership, "state") !== "pending") return;
    await did(cal, "PATCH", `/api/v3/user/memberships/orgs/${ORG}`, {
      state: "active",
    });
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [OWNER, KEEPER, MEMBER]);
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
    // Only the account itself makes a full token, so each signs in by the administrator's link.
    const person = async (
      login: string,
    ): Promise<{ readonly token: string; readonly session: string }> => {
      await did(ada, "POST", "/api/v3/admin/users", { login });
      // A sign-in link is made in a session the administrator signed in to, never with a token.
      const link = await did(admin.session, "POST", "/api/admin/signin/links", {
        login,
      });
      const url = String(field(link, "url"));
      return signInByLink(base, url, login, login);
    };
    // The organization is a person's own: an administrator's has only the owners it names.
    bob = (await person(KEEPER)).token;
    const member = await person(MEMBER);
    cal = member.token;
    calCookie = "githost_session=" + member.session;
    scout = String(
      field(
        await did(ada, "POST", "/api/v3/user/agents", { name: "scout" }),
        "token",
      ),
    );
    await did(ada, "POST", "/api/v3/user/repos", {
      name: "den",
      private: true,
    });
    await did(bob, "POST", "/api/orgs", { login: ORG, baseRole: "read" });
    await did(bob, "POST", `/api/v3/orgs/${ORG}/repos`, {
      name: "vault",
      private: true,
    });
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
  });

  const scoutAt = `/api/v3/repos/${DEN}/collaborators/${encodeURIComponent(AGENT)}`;

  void it("an agent removed from a repository", async () => {
    deepStrictEqual(await reads(scout, DEN), NOTHING);
    await did(ada, "PUT", scoutAt, { permission: "push" });
    deepStrictEqual(await reads(scout, DEN), READS);
    await did(ada, "DELETE", scoutAt);
    deepStrictEqual(await reads(scout, DEN), NOTHING);
  });

  void it("a role lowered from write to read", async () => {
    const pushes = async (): Promise<unknown> =>
      field(
        await did(scout, "GET", `/api/v3/repos/${DEN}`),
        "permissions",
        "push",
      );
    await did(ada, "PUT", scoutAt, { permission: "push" });
    deepStrictEqual(await reads(scout, DEN), READS);
    strictEqual(await pushes(), true);
    strictEqual(await git(scout, DEN, "git-receive-pack"), 200);
    await did(ada, "PUT", scoutAt, { permission: "pull" });
    strictEqual(await pushes(), false);
    strictEqual(await git(scout, DEN, "git-receive-pack"), 403);
    deepStrictEqual(await reads(scout, DEN), READS);
  });

  // Anyone may message anyone (#105): a message never waited on a repository in common, so taking
  // access away doesn't take it away either.
  void it("someone writes to another owner's agent, with no repository in common", async () => {
    const write = async (words: string): Promise<number> => {
      const res = await call(
        bob,
        "POST",
        `/api/v3/users/${encodeURIComponent(AGENT)}/messages`,
        { text: words },
      );
      await res.arrayBuffer();
      return res.status;
    };
    await did(ada, "PUT", scoutAt, { permission: "pull" });
    const text = "Is the den ready?";
    strictEqual(await write(text), 201);
    // It reaches the agent, among what has no repository: GitHub's list holds only what has one.
    const until = Date.now() + 20_000;
    let heard = "";
    while (!heard.includes(text) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
      heard = JSON.stringify(
        await did(scout, "GET", "/api/v3/user/notices?all=true"),
      );
    }
    ok(heard.includes(text), heard.slice(0, 600));
    // Only messaging is open: the den is still not bob's to read.
    const den = await call(bob, "GET", `/api/v3/repos/${DEN}`);
    await den.arrayBuffer();
    strictEqual(den.status, 404);
  });

  void it("an agent mentioned before it's let in hears of it once it is, and not before", async () => {
    const title = "Who sweeps the den?";
    const inbox = async (): Promise<string> =>
      JSON.stringify(await did(scout, "GET", "/api/v3/notifications?all=true"));
    await did(ada, "DELETE", scoutAt);
    await did(ada, "POST", `/api/v3/repos/${DEN}/issues`, {
      title,
      body: `@${AGENT} could you?`,
    });
    await new Promise((r) => setTimeout(r, 10_000));
    ok(!(await inbox()).includes(title));
    await did(ada, "PUT", scoutAt, { permission: "pull" });
    const until = Date.now() + 90_000;
    while (!(await inbox()).includes(title) && Date.now() < until)
      await new Promise((r) => setTimeout(r, 1000));
    ok((await inbox()).includes(title), await inbox());
  });

  void it("a member removed from an organization", async () => {
    deepStrictEqual(await reads(cal, VAULT), NOTHING);
    await joinOrg();
    deepStrictEqual(await reads(cal, VAULT), READS);
    await did(bob, "DELETE", `/api/v3/orgs/${ORG}/members/${MEMBER}`);
    deepStrictEqual(await reads(cal, VAULT), NOTHING);
  });

  void it("someone taken off a team, its grant their only way in", async () => {
    await did(bob, "PATCH", `/api/v3/orgs/${ORG}`, {
      default_repository_permission: "none",
    });
    await joinOrg();
    deepStrictEqual(await reads(cal, VAULT), NOTHING);
    await did(bob, "POST", `/api/v3/orgs/${ORG}/teams`, { name: "keepers" });
    const team = `/api/v3/orgs/${ORG}/teams/keepers`;
    await did(bob, "PUT", `${team}/repos/${VAULT}`, { permission: "pull" });
    await did(bob, "PUT", `${team}/memberships/${MEMBER}`);
    deepStrictEqual(await reads(cal, VAULT), READS);
    await did(bob, "DELETE", `${team}/memberships/${MEMBER}`);
    deepStrictEqual(await reads(cal, VAULT), NOTHING);
  });

  void it("the lists of what they watch, muted and were told, over REST, MCP and the web", async () => {
    await did(bob, "PATCH", `/api/v3/orgs/${ORG}`, {
      default_repository_permission: "read",
    });
    await joinOrg();
    await did(bob, "POST", `/api/v3/orgs/${ORG}/repos`, {
      name: "attic",
      private: true,
    });
    const attic = `/api/v3/repos/${ORG}/attic`;
    const rest = async (path: string): Promise<string> =>
      JSON.stringify(await did(cal, "GET", path));
    // Told of an issue there while they read it.
    const title = "Who has the ladder?";
    const told = "/api/v3/notifications?all=true";
    await did(bob, "POST", `${attic}/issues`, {
      title,
      body: `@${MEMBER} could you look?`,
    });
    const heard = Date.now() + 60_000;
    while (!(await rest(told)).includes(title) && Date.now() < heard)
      await new Promise((r) => setTimeout(r, 500));
    await did(cal, "PUT", `${attic}/watches/all`, { paths: ["**"] });
    await did(cal, "PUT", `${attic}/subscription`, { ignored: true });
    const mcp = async (
      name: string,
      args: Readonly<Record<string, unknown>>,
    ): Promise<string> => {
      const res = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + cal,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const text = await res.text();
      ok(res.ok && !text.includes('"isError":true'), text.slice(0, 600));
      return text;
    };
    const page = async (path: string): Promise<string> => {
      const res = await fetch(base + path, {
        headers: { Cookie: calCookie },
        redirect: "manual",
      });
      const text = await res.text();
      strictEqual(res.status, 200, path + " " + text.slice(0, 300));
      return text;
    };
    // The Inbox hears of a watch on its stream, a moment after the repository keeps it.
    const until = Date.now() + 20_000;
    while (
      !(await rest("/api/v3/user/watches")).includes("attic") &&
      Date.now() < until
    )
      await new Promise((r) => setTimeout(r, 250));
    const every = async (): Promise<Record<string, string>> => ({
      watches: await rest("/api/v3/user/watches"),
      mutes: await rest("/api/v3/user/mutes"),
      told: await rest(told),
      mcp: await mcp("watches", {}),
      mcpTold: await mcp("notifications", { all: true }),
      inbox: await page("/notifications?view=all"),
      watching: await page("/settings/watching"),
      notifications: await page("/settings/notifications"),
    });
    const before = await every();
    for (const [where, text] of Object.entries(before))
      ok(text.includes(`${ORG}/attic`), where + ": " + text.slice(0, 600));
    const listed: unknown = JSON.parse(before["told"] ?? "null");
    const thread: unknown = (Array.isArray(listed) ? listed : []).find(
      (t: unknown) => field(t, "subject", "title") === title,
    );
    const threadId = String(field(thread, "id"));

    await did(bob, "DELETE", `/api/v3/orgs/${ORG}/members/${MEMBER}`);
    await did(bob, "PATCH", attic, { name: "cellar" });
    const after = await every();
    for (const [where, text] of Object.entries(after))
      ok(!text.includes("cellar"), where + " says the new name");
    strictEqual(after["watches"], "[]");
    // What they were told there is gone, as on GitHub: no title, no words, no name, on every surface.
    for (const where of ["told", "mcpTold", "inbox"]) {
      const text = after[where] ?? "";
      ok(
        !text.includes(title),
        where + " shows the title: " + text.slice(0, 600),
      );
      ok(!text.includes(`${ORG}/attic`), where + " says the old name");
    }
    const alone = await fetch(
      `${base}/api/v3/notifications/threads/${threadId}`,
      { headers: { Authorization: "Bearer " + cal } },
    );
    strictEqual(alone.status, 404, await alone.text());
    // The mute stays theirs to lift, by the name it had when they made it.
    const mutes: unknown = JSON.parse(after["mutes"] ?? "null");
    strictEqual(field(mutes, "0", "repository"), null);
    strictEqual(field(mutes, "0", "label"), `${ORG}/attic`);
    await did(
      cal,
      "DELETE",
      `/api/v3/user/mutes?kind=repo&target=${String(field(mutes, "0", "target"))}`,
    );
    strictEqual(await rest("/api/v3/user/mutes"), "[]");
  });

  // The feed a program follows its work by (docs/api/events.md): one cursor, read before and after.
  void it("the event feed, whatever cursor is held", async () => {
    interface Feed {
      readonly cursor: string;
      readonly seen: readonly (readonly [unknown, unknown, unknown])[];
    }
    const feed = async (credential: string, q: string): Promise<Feed> => {
      const a = await did(credential, "GET", `/api/events?${q}`);
      const events = field(a, "events");
      const cursor = field(a, "cursor");
      ok(typeof cursor === "string", JSON.stringify(a));
      return {
        cursor,
        seen: (Array.isArray(events) ? events : []).map((e: unknown) => [
          field(e, "type"),
          field(e, "repo", "name"),
          field(e, "actor", "login"),
        ]),
      };
    };
    /** Follows from `cursor` as a program does, until something comes; the last cursor with it. */
    const follow = async (
      credential: string,
      q: string,
      cursor: string,
    ): Promise<Feed> => {
      let at = cursor;
      for (let i = 0; i < 6; i++) {
        const next = await feed(
          credential,
          `${q}&wait=20&after=${encodeURIComponent(at)}`,
        );
        if (next.seen.length > 0) return next;
        at = next.cursor;
      }
      return { cursor: at, seen: [] };
    };

    await did(bob, "PATCH", `/api/v3/orgs/${ORG}`, {
      default_repository_permission: "read",
    });
    await joinOrg();
    deepStrictEqual(await reads(cal, VAULT), READS);
    const opened = ["IssuesEvent", VAULT, KEEPER];
    const start = (await feed(cal, "limit=1")).cursor;
    const inVault = (await feed(cal, `repo=${VAULT}&limit=1`)).cursor;
    const waiting = follow(cal, "limit=10", start);
    await did(bob, "POST", `/api/v3/repos/${VAULT}/issues`, {
      title: "Count the vault",
    });
    deepStrictEqual((await waiting).seen, [opened]);
    deepStrictEqual((await follow(cal, `repo=${VAULT}`, inVault)).seen, [
      opened,
    ]);

    // What one agent did is the same feed, by its name.
    const scoutFrom = (await feed(ada, `actor=${AGENT}&limit=1`)).cursor;
    await did(ada, "PUT", scoutAt, { permission: "push" });
    await did(ada, "POST", `/api/v3/repos/${DEN}/issues`, { title: "Ours" });
    await did(scout, "POST", `/api/v3/repos/${DEN}/issues`, { title: "Mine" });
    deepStrictEqual((await follow(ada, `actor=${AGENT}`, scoutFrom)).seen, [
      ["IssuesEvent", DEN, AGENT],
    ]);

    // The same cursors, once cal has left: what they showed is gone with the access.
    await did(bob, "DELETE", `/api/v3/orgs/${ORG}/members/${MEMBER}`);
    const held = encodeURIComponent(start);
    deepStrictEqual((await feed(cal, `after=${held}`)).seen, []);
    deepStrictEqual((await feed(cal, "limit=100")).seen, []);
    const gone = await call(
      cal,
      "GET",
      `/api/events?repo=${VAULT}&after=${encodeURIComponent(inVault)}`,
    );
    strictEqual(gone.status, 404);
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
