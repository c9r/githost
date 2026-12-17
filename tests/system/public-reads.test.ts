// A credential never sees less than a visitor with none (docs/api/auth.md), on the whole system with
// real credentials: an owner's fine-grained token and an agent's grant, each made for another
// repository, against a public one. Every repository read in api's route table that a visitor gets,
// each credential gets too, the same answer; then git, GraphQL and MCP; and nothing is written.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { forStranger } from "../../apps/api/src/rest/strangers.ts";
import { API_ROUTES } from "../../apps/api/src/routes.ts";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { countSubrequests, describeCount } from "./subrequests.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
// A site administrator and the repositories' owner: what their own full credential reads is the most
// there is, so anything a narrow one borrowed from it would show.
const OWNER = "ada";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-public-"));
const run = promisify(execFile);

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

/**
 * An answer as api gives it to a request that isn't signed in: who owns an agent and whom one acted
 * for are kept for anyone signed in, on every repository (strangers.ts), whatever their credential
 * reaches. Past that, a credential's answer is the visitor's, to the byte.
 */
function asStranger(res: Response, text: string): string {
  if (!(res.headers.get("content-type") ?? "").includes("application/json"))
    return text;
  const body: unknown = JSON.parse(text);
  return JSON.stringify(forStranger(body));
}

void describe("a credential on a public repository it leaves out", () => {
  let serve: ChildProcess | undefined;
  let base = "";
  const owner = OWNER;
  let idp: { close: () => Promise<unknown> } | undefined;
  let tip = "";
  let token = "";
  /** Each credential that leaves `open` out, by what it is. */
  const outside = new Map<string, string>();

  /** When the setup was done: the calls counted are the ones made after it. */
  let ready = 0;
  /** A visitor's address, a new one each request: strangers are limited by address. */
  let address = 0;

  const call = (
    path: string,
    credential: string | null,
    init: { readonly method?: string; readonly body?: unknown } = {},
  ): Promise<Response> =>
    fetch(base + path, {
      method: init.method ?? "GET",
      redirect: "manual",
      headers: {
        ...(credential === null
          ? {
              "CF-Connecting-IP": `10.1.${String(++address >> 8)}.${String(address & 255)}`,
            }
          : { Authorization: "Bearer " + credential }),
        ...(init.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });

  async function made(
    path: string,
    credential: string,
    body: unknown,
  ): Promise<unknown> {
    const res = await call(path, credential, { method: "POST", body });
    const text = await res.text();
    strictEqual(res.status, 201, path + ": " + text);
    return JSON.parse(text);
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
    return stdout;
  }

  const gitUrl = (name: string, credential: string): string =>
    `${base.replace("://", `://x:${credential}@`)}/${owner}/${name}.git`;

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [OWNER]);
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
    token = admin.token;
    for (const [name, isPrivate] of [
      ["open", false],
      ["listed", true],
      ["closed", true],
    ] as const) {
      await made("/api/v3/user/repos", token, { name, private: isPrivate });
    }
    const work = join(tmp, "work");
    await git(tmp, "init", "-b", "main", work);
    writeFileSync(join(work, "README.md"), "# open\n");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "first");
    for (const name of ["open", "closed"])
      await git(work, "push", gitUrl(name, token), "HEAD:refs/heads/main");
    tip = (await git(work, "rev-parse", "HEAD")).trim();
    await made(`/api/v3/repos/${owner}/open/issues`, token, { title: "one" });

    const listed = [owner + "/listed"];
    const permissions = { contents: "write", issues: "write" };
    outside.set(
      "the owner's token",
      String(
        field(
          // From their session: a token can't make another.
          await made("/api/v3/user/tokens", admin.session, {
            name: "narrow",
            permissions,
            repositories: listed,
          }),
          "token",
        ),
      ),
    );
    // An agent whose grant is set as a restore sets it: the API's way to give one a list.
    const agent = OWNER + "/granted";
    const bot = await made("/api/principals", token, {
      name: agent,
      kind: "agent",
      owner: OWNER,
      restore: { creator: OWNER, grant: "empty" },
    });
    const set = await call(
      `/api/admin/accounts/${encodeURIComponent(agent)}/grant`,
      token,
      {
        method: "PUT",
        body: { grant: { permissions, repositories: listed } },
      },
    );
    strictEqual(set.status, 200, await set.text());
    outside.set("an agent's grant", String(field(bot, "token")));
    // An admin of both: the grant still leaves `open` out, and that role isn't this credential's.
    for (const name of ["listed", "open"]) {
      const added = await call(
        `/api/v3/repos/${owner}/${name}/collaborators/${encodeURIComponent(agent)}`,
        token,
        { method: "PUT", body: { permission: "admin" } },
      );
      ok(added.ok, `${name}: ${String(added.status)} ${await added.text()}`);
    }
    // Both credentials work where they're meant to, so what they read of `open` isn't a stranger's
    // answer to a bad one.
    for (const [who, credential] of outside) {
      const res = await call(`/api/v3/repos/${owner}/listed`, credential);
      strictEqual(res.status, 200, who + ": " + (await res.text()));
    }
    ready = Date.now();
  });

  after(async () => {
    if (serve !== undefined && serve.exitCode === null) {
      const child = serve;
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await idp?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  void it("answers every repository read a visitor gets, the same", async (t) => {
    const fill = (path: string): string =>
      path
        .replace(/:owner\b/, owner)
        .replace(/^(\/api\/repos\/):repo\b/, "$1" + owner + "%2Fopen")
        .replace(/:repo\b/, "open")
        .replace(/:(sha|oid|commit_sha|tree_sha)\b(\([^)]*\))?/g, tip)
        .replace(/:(ref|branch|base)\b(\([^)]*\))?/g, "main")
        .replace(/\*(branch|ref)$/, "main")
        .replace(/\*basehead$/, "main...main")
        .replace(/\*\w+$/, "README.md")
        .replace(/:\w+(\([^)]*\))?/g, "1");
    const paths = API_ROUTES.filter(
      (r) =>
        r.method === "GET" &&
        /^\/api\/(v3\/)?repos\/:(owner|repo)\b/.test(r.path),
    ).map((r) => fill(r.path));
    ok(paths.length > 50, String(paths.length));
    let same = 0;
    const less: string[] = [];
    for (const path of paths) {
      const visitor = await call(path, null);
      const expected = await visitor.text();
      strictEqual(
        visitor.status === 429,
        false,
        "a visitor was limited: " + path,
      );
      if (visitor.status >= 400) continue;
      for (const [who, credential] of outside) {
        const res = await call(path, credential);
        const text = await res.text();
        if (res.status === visitor.status && asStranger(res, text) === expected)
          same++;
        else
          less.push(
            `${who} GET ${path}: ${String(res.status)}, a visitor ${String(visitor.status)}\n    ${text.slice(0, 300)}\n    ${expected.slice(0, 300)}`,
          );
      }
    }
    t.diagnostic(`${String(same)} answers the same as a visitor's`);
    strictEqual(less.join("\n"), "");
    ok(same >= 100, String(same));
  });

  void it("lists an owner's public repositories as a visitor's list does, and the one it's given", async () => {
    const list = async (credential: string | null): Promise<string[]> => {
      const res = await call(`/api/v3/users/${owner}/repos`, credential);
      const body: unknown = await res.json();
      ok(Array.isArray(body), JSON.stringify(body));
      return body.map((r: unknown) => String(field(r, "name"))).sort();
    };
    deepStrictEqual(await list(null), ["open"]);
    for (const [who, credential] of outside)
      deepStrictEqual(await list(credential), ["listed", "open"], who);
  });

  void it("clones and fetches it over git, and is refused a push without a prompt for another credential", async () => {
    for (const [who, credential] of outside) {
      const copy = join(tmp, who.replace(/\W/g, ""));
      await git(tmp, "clone", gitUrl("open", credential), copy);
      strictEqual((await git(copy, "rev-parse", "HEAD")).trim(), tip, who);
      const push = await fetch(
        `${base}/${owner}/open.git/info/refs?service=git-receive-pack`,
        {
          headers: {
            Authorization:
              "Basic " + Buffer.from("x:" + credential).toString("base64"),
          },
        },
      );
      await push.text();
      strictEqual(push.status, 403, who);
    }
  });

  void it("reads it in GraphQL and MCP", async () => {
    for (const [who, credential] of outside) {
      const gql = await call("/api/graphql", credential, {
        method: "POST",
        body: {
          query:
            "query($o: String!, $n: String!) { repository(owner: $o, name: $n) { name issue(number: 1) { title } } }",
          variables: { o: owner, n: "open" },
        },
      });
      const answer: unknown = await gql.json();
      strictEqual(
        field(answer, "data", "repository", "issue", "title"),
        "one",
        who + ": " + JSON.stringify(answer),
      );
      const mcp = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + credential,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "read_file",
            arguments: { repo: owner + "/open", path: "README.md" },
          },
        }),
      });
      const text = await mcp.text();
      strictEqual(mcp.status, 200, who + ": " + text);
      ok(text.includes("# open"), who + ": " + text);
    }
  });

  void it("writes nothing there, and finds no private repository it leaves out", async () => {
    const open = `/api/v3/repos/${owner}/open`;
    for (const [who, credential] of outside) {
      for (const [method, path, body] of [
        ["POST", "/issues", { title: "no" }],
        ["PATCH", "", { description: "no" }],
        ["PUT", "/subscription", { ignored: true }],
        ["PUT", "/notifications", {}],
      ] as const) {
        const res = await call(open + path, credential, { method, body });
        strictEqual(
          res.status,
          403,
          `${who} ${method} ${path}: ${await res.text()}`,
        );
      }
      for (const path of ["", "/issues", "/readme"])
        strictEqual(
          (await call(`/api/v3/repos/${owner}/closed${path}`, credential))
            .status,
          404,
          who + path,
        );
      await git(tmp, "ls-remote", gitUrl("closed", credential)).then(
        () => {
          throw new Error(who + " read a private repository over git");
        },
        () => undefined,
      );
    }
  });

  void it("kept every invocation within its route's subrequest bound", async () => {
    const count = await countSubrequests(base);
    const mine = <T>(of: readonly T[], at: (v: T) => number): T[] =>
      of.filter((v) => at(v) >= ready);
    ok(mine(count.invocations, (i) => i.start).length > 100);
    strictEqual(
      describeCount({
        ...count,
        over: mine(count.over, (e) => e.invocation.start),
        unrouted: mine(count.unrouted, (i) => i.start),
      }),
      "",
    );
  });
});
