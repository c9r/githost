#!/usr/bin/env node
// A grant's limits, asked for through the API and met by git: the refs and paths a collaborator, an
// invitation or a token is given are the ones its pushes are held to, and a request with a limit
// the API doesn't know is refused, and gives nothing.
//   node tests/api/limits-of-grants.ts --serve     (its own serve:system on a free port)
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type Account, type System } from "./system.ts";
import { obj, str, type ShResult } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error(
    "usage: [PORT=<port>] node tests/api/limits-of-grants.ts --serve",
  );
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-grants-"));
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
  const send = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ) => {
    const r = await fetch(`${system.base}/api/v3${path}`, {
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
  const pia = await system.person("pia");
  const gus = await system.person("gus");
  const repo = await system.repo(pia, "r");
  const seed = join(tmp, "seed");
  await git(tmp, "init", "-q", "-b", "main", seed);
  mkdirSync(join(seed, "docs"));
  writeFileSync(join(seed, "docs/a.md"), "a\n");
  writeFileSync(join(seed, "code.txt"), "a\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-qm", "seed");
  await git(seed, "push", "-q", system.remote(repo, pia), "main");

  /** Push one commit changing `file` to `branch`, as `who`: did it land? */
  let n = 0;
  const pushes = async (who: Account, branch: string, file = "docs/a.md") => {
    const dir = join(tmp, `w${String(n++)}`);
    await git(tmp, "clone", "-q", system.remote(repo, who), dir);
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), `${who.login} ${String(n)}\n`);
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", `change ${file}`);
    const r = await sh(["push", "-q", "origin", `HEAD:${branch}`], dir);
    const tip = await git(
      tmp,
      "ls-remote",
      system.remote(repo, pia),
      `refs/heads/${branch}`,
    );
    const landed = tip.startsWith(await git(dir, "rev-parse", "HEAD"));
    expect(
      landed === (r.code === 0),
      `git said ${String(r.code)}, but ${branch} ${landed ? "moved" : "didn't"}`,
    );
    return landed;
  };
  const give = (who: string, body: unknown) =>
    send(
      "PUT",
      `/repos/${repo}/collaborators/${encodeURIComponent(who)}`,
      pia.token,
      body,
    );

  /** `give`, answered with what its writes are held to: 204 when it's nothing. */
  const limitsAfter = async (who: string, body: unknown) => {
    const r = await give(who, body);
    expect(r.status < 300, `given: ${String(r.status)} ${r.text}`);
    if (r.status === 204) return "none";
    const { ref_patterns, paths } = obj(r.json);
    return JSON.stringify([ref_patterns, paths]);
  };

  for (const field of ["refs", "ref_patterns"])
    await check(
      `an agent given ${field} pushes to those branches and no other`,
      async () => {
        const bot = await system.agentOf(pia, "by-" + field.replace("_", "-"));
        const branch = "by-" + field.replace("_", "-");
        const said = await limitsAfter(bot.login, {
          permission: "push",
          [field]: [`refs/heads/${branch}/**`],
        });
        expect(said === `[["refs/heads/${branch}/**"],null]`, `said ${said}`);
        expect(await pushes(bot, `${branch}/x`), "its own branch is refused");
        expect(!(await pushes(bot, "main")), "it pushed to main");
        expect(!(await pushes(bot, "other")), "it made another branch");
      },
    );

  await check("an agent given paths changes those and no other", async () => {
    const bot = await system.agentOf(pia, "writer");
    const said = await limitsAfter(bot.login, {
      permission: "push",
      paths: ["docs/"],
    });
    expect(said === `[null,["docs/"]]`, `said ${said}`);
    expect(await pushes(bot, "main", "docs/b.md"), "docs/ is refused");
    expect(!(await pushes(bot, "main", "code.txt")), "it changed code.txt");
  });

  await check(
    "a change of role alone keeps the limits; null lifts them",
    async () => {
      const bot = await system.agentOf(pia, "kept");
      const limits = { refs: ["refs/heads/kept/**"], paths: ["docs/"] };
      const want = JSON.stringify([limits.refs, limits.paths]);
      await limitsAfter(bot.login, { permission: "pull", ...limits });
      const said = await limitsAfter(bot.login, { permission: "maintain" });
      expect(said === want, `after the role alone: ${said}, not ${want}`);
      expect(await pushes(bot, "kept/x"), "its own branch is refused");
      expect(!(await pushes(bot, "main")), "it pushed to main");
      expect(!(await pushes(bot, "kept/y", "code.txt")), "it changed code.txt");
      const lifted = await limitsAfter(bot.login, {
        permission: "maintain",
        refs: null,
        paths: null,
      });
      expect(lifted === "none", `after null: ${lifted}`);
      expect(await pushes(bot, "main", "code.txt"), "it's still limited");
    },
  );

  await check(
    "a collaborator's permission shows the limits beside the role",
    async () => {
      const bot = await system.agentOf(pia, "shown");
      const shown = async () => {
        const r = await send(
          "GET",
          `/repos/${repo}/collaborators/${encodeURIComponent(bot.login)}/permission`,
          pia.token,
        );
        expect(r.status === 200, `read: ${String(r.status)} ${r.text}`);
        const { permission, limits } = obj(r.json);
        return JSON.stringify([permission, limits]);
      };
      const refs = ["refs/heads/shown/**"];
      await give(bot.login, { permission: "push", refs, paths: ["docs/"] });
      const limited = await shown();
      const want = JSON.stringify([
        "write",
        [{ login: bot.login, ref_patterns: refs, paths: ["docs/"] }],
      ]);
      expect(limited === want, `said ${limited}, not ${want}`);
      await give(bot.login, { permission: "push", refs: null, paths: null });
      const lifted = await shown();
      expect(lifted === `["write",[]]`, `after null: ${lifted}`);
    },
  );

  await check("an invitation's limits hold once it's accepted", async () => {
    const r = await give(gus.login, {
      permission: "push",
      refs: ["refs/heads/gus/**"],
    });
    expect(r.status === 201, `invited: ${String(r.status)} ${r.text}`);
    const accepted = await send(
      "PATCH",
      `/user/repository_invitations/${String(obj(r.json)["id"])}`,
      gus.session,
    );
    expect(accepted.status === 204, `accepted: ${accepted.text}`);
    expect(await pushes(gus, "gus/x"), "their own branch is refused");
    expect(!(await pushes(gus, "main")), "they pushed to main");
  });

  await check("a token's refs hold, its owner unlimited", async () => {
    // Signed in: a token can't make another.
    const r = await send("POST", "/user/tokens", pia.session, {
      name: "one branch",
      permissions: { contents: "write", metadata: "read" },
      repositories: [repo],
      refs: ["refs/heads/token/**"],
    });
    expect(r.status === 201, `minted: ${String(r.status)} ${r.text}`);
    const limited = {
      login: pia.login,
      token: str(obj(r.json)["token"], "the token"),
    };
    expect(await pushes(limited, "token/x"), "its own branch is refused");
    expect(!(await pushes(limited, "main")), "it pushed to main");
    expect(await pushes(pia, "main"), "its owner is limited too");
  });

  await check(
    "a limit the API doesn't know is refused, and gives nothing",
    async () => {
      const bot = await system.agentOf(pia, "typo");
      for (const limit of [
        { branches: ["bot/**"] },
        { path: ["docs/"] },
        { refs: ["a"], ref_patterns: ["b"] },
      ]) {
        const r = await give(bot.login, { permission: "push", ...limit });
        expect(
          r.status === 422,
          `${JSON.stringify(limit)}: ${String(r.status)} ${r.text}`,
        );
      }
      const read = await send("GET", `/repos/${repo}`, bot.token);
      expect(read.status === 404, `it reads the repository: ${read.text}`);
      const token = await send("POST", "/user/tokens", pia.session, {
        name: "typo",
        permissions: { contents: "write" },
        ref_patterns: ["bot/**"],
      });
      expect(token.status === 422, `a token: ${String(token.status)}`);
      const agent = await send("POST", "/user/agents", pia.token, {
        name: "limited",
        grant: { permissions: { contents: "read" } },
      });
      expect(agent.status === 422, `an agent: ${String(agent.status)}`);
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
