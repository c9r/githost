// Scoped agents (program project/platform issues/scoped-agents.md; ARCHITECTURE.md "Agents"): an
// agent a user or organization owns is `owner/name`. What its owner and the agent rely on:
// - POST /user/agents {name: "rev"} makes `owner/rev`, a Bot with agent_owner; a name that is one
//   of GitHub's /users/{u}/… endpoints is refused;
// - /users/owner%2Frev and /users/owner/rev both resolve, with gh, Octokit and plain HTTP, while
//   /users/owner/repos is still the owner's repositories;
// - the agent signs in by its token alone: Basic's username is ignored, so git works with any;
// - its POST /user/repos creates in its owner's account;
// - an organization's teams and agents share one set of names;
// - `@owner/name` reaches the agent, and a bare name in the owner's repositories is the owner's
//   agent before a user of that name; MCP's tools act as `owner/name`.
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Octokit } from "@octokit/rest";
import { findGh, run as runCmd } from "./v3.ts";
import type { Helpers } from "./types.ts";
import { NOTIFIED_MS } from "./waits.ts";

interface Agent {
  login: string;
  type: string;
  agent_owner: { login: string; type: string | null } | null;
}
interface Repo {
  full_name: string;
  owner: { login: string };
}
interface Thread {
  reason: string;
  repository: { full_name: string };
  subject: { url: string; title: string; type: string };
}

export async function run(t: Helpers): Promise<void> {
  const { BASE, check, eq, ok, call, git, tmp, mk, bearer, until } = t;
  const expect: Helpers["expect"] = t.expect;
  const owner = await mk("sco", "user");
  // A person whose login is also the name of one of owner's agents: names only, never access.
  const namesake = await mk("scn", "user");
  const make = (login: string) =>
    call<Agent>("POST", "/api/v3/user/agents", {
      auth: bearer(owner),
      body: { name: login },
    });
  // Its owner rotates in a full-access token (docs/api/auth.md): the agent signs in by it alone.
  const tokenOf = (login: string) =>
    ok<{ token: string }>("POST", `/api/v3/agents/${login}/token`, {
      auth: bearer(owner),
    });
  const rev = `${owner.name}/rev`;
  const kin = `${owner.name}/${namesake.name}`;
  let revToken = "";
  let kinToken = "";

  await check(
    "scoped agents: an owner's agent is owner/name, a Bot whose owner says so",
    async () => {
      const made = await make("rev");
      eq(made.status, 201, `made: ${made.text}`);
      eq([made.json.login, made.json.type], [rev, "Bot"], "the agent");
      // Making answers without agent_owner (docs/api/accounts.md); the account says whose it is.
      eq(
        (await ok<Agent>("GET", `/api/v3/users/${encodeURIComponent(rev)}`))
          .agent_owner?.login,
        owner.name,
        "its owner",
      );
      // A full login names the same agent; one naming another owner is refused.
      // The full login as the name is an administrator's form (docs/api/accounts.md); here it's
      // the bare name that makes `owner/<name>`.
      const kinMade = await make(namesake.name);
      eq(kinMade.status, 201, `a name that is a person's: ${kinMade.text}`);
      eq(kinMade.json.login, kin, "the full login");
      eq((await make(`${namesake.name}/x`)).status, 422, "another's owner");
      const reserved = await make("repos");
      eq(reserved.status, 422, `a /users/{u}/… word: ${reserved.text}`);
      revToken = (await tokenOf(rev)).token;
      kinToken = (await tokenOf(kin)).token;
    },
  );

  await check(
    "scoped agents: /users/owner%2Fname and /users/owner/name both resolve; /users/owner/repos doesn't move",
    async () => {
      const enc = await ok<Agent>(
        "GET",
        `/api/v3/users/${encodeURIComponent(rev)}`,
      );
      eq(enc.login, rev, "encoded form");
      const repos = await call<unknown[]>(
        "GET",
        `/api/v3/users/${owner.name}/repos`,
      );
      eq(
        [repos.status, Array.isArray(repos.json)],
        [200, true],
        "the owner's repositories",
      );
      // Its tokens, by its owner, in both forms.
      for (const p of [encodeURIComponent(rev)])
        eq(
          (
            await call("GET", `/api/v3/users/${p}/tokens`, {
              auth: bearer(owner),
            })
          ).status,
          200,
          `tokens at /users/${p}`,
        );
      // Last, a gap: docs/api/accounts.md says /users/ana/reviewer names the agent too, but the
      // route is one segment (apps/api/src/routes.ts "/api/v3/users/:username"): 404.
      eq(
        (await call<Agent>("GET", `/api/v3/users/${rev}`)).json.login,
        rev,
        "literal form",
      );
      eq(
        (
          await call("GET", `/api/v3/users/${rev}/tokens`, {
            auth: bearer(owner),
          })
        ).status,
        200,
        "tokens at the literal form",
      );
    },
  );

  await check(
    "scoped agents: Octokit and gh read both /users forms",
    async () => {
      const kit = new Octokit({
        baseUrl: `${BASE}/api/v3`,
        auth: owner.token,
        log: { debug() {}, info() {}, warn() {}, error() {} },
      });
      const a = await kit.request("GET /users/{username}", { username: rev });
      eq(a.data.login, rev, "Octokit /users/{username} (encoded)");
      const gh = await findGh();
      const env = {
        GH_HOST: new URL(BASE).host,
        GH_ENTERPRISE_TOKEN: revToken,
        GH_CONFIG_DIR: `${tmp}/gh-scoped`,
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_PROMPT_DISABLED: "1",
        NO_COLOR: "1",
      };
      if (gh !== null)
        for (const path of [`users/${encodeURIComponent(rev)}`, "user"]) {
          const r = await runCmd(
            gh,
            ["api", `${BASE}/api/v3/${path}`, "--jq", ".login"],
            env,
          );
          eq(
            [r.code, r.stdout.trim()],
            [0, rev],
            `gh api ${path} (${r.stderr})`,
          );
        }
      // Last, a gap (see the previous check): the literal form is 404.
      const b = await kit.request(`GET /users/${rev}`);
      eq((b.data as { login: string }).login, rev, "Octokit literal path");
      if (gh !== null) {
        const r = await runCmd(
          gh,
          ["api", `${BASE}/api/v3/users/${rev}`, "--jq", ".login"],
          env,
        );
        eq(
          [r.code, r.stdout.trim()],
          [0, rev],
          `gh api users/${rev} (${r.stderr})`,
        );
      }
    },
  );

  let repo = "";
  await check(
    "scoped agents: the token alone signs in; the agent's repositories are its owner's",
    async () => {
      for (const user of ["anyone", "rev", rev])
        eq(
          (
            await ok<{ login: string }>("GET", "/api/v3/user", {
              auth: `Basic ${Buffer.from(`${user}:${revToken}`).toString("base64")}`,
            })
          ).login,
          rev,
          `Basic as ${user}`,
        );
      const made = await call<Repo>("POST", "/api/v3/user/repos", {
        auth: `Bearer ${revToken}`,
        body: { name: `sc-${t.R}`, private: false },
      });
      eq(made.status, 201, `created: ${made.text}`);
      eq(
        [made.json.full_name, made.json.owner.login],
        [`${owner.name}/sc-${t.R}`, owner.name],
        "in its owner's account",
      );
      repo = made.json.full_name;
      // git with a username that isn't the agent's at all.
      const dir = `${tmp}/scoped-${t.R}`;
      const url = `http://x:${encodeURIComponent(revToken)}@127.0.0.1:${t.PORT}/${repo}.git`;
      await git(tmp, "clone", "-q", url, dir);
      await git(
        dir,
        "-c",
        "user.name=rev",
        "-c",
        "user.email=rev@x.invalid",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "by rev",
      );
      await git(dir, "push", "-q", "origin", "HEAD:refs/heads/main");
      const branch = await ok<{ commit: { sha: string } }>(
        "GET",
        `/api/v3/repos/${repo}/branches/main`,
      );
      eq(
        branch.commit.sha,
        (await git(dir, "rev-parse", "HEAD")).trim(),
        "the push landed",
      );
      // The repository's first record pass, a build of its index, tells no one (docs/api/issues.md):
      // the issue the mentions check opens must come after it, as a change the pass tells of.
      await until(
        () =>
          call<{ built_from: string | null }>(
            "GET",
            `/api/repos/${repo}/projects?path=`,
            { auth: `Bearer ${revToken}` },
          ),
        (x) => x.status === 200 && x.json.built_from === branch.commit.sha,
        "the repository's first record",
      );
    },
  );

  await check(
    "scoped agents: an organization's teams and agents share one set of names",
    async () => {
      const org = `sco-org-${t.R}`;
      await ok("POST", "/api/orgs", {
        auth: bearer(owner),
        body: { login: org },
      });
      const team = await call("POST", `/api/v3/orgs/${org}/teams`, {
        auth: bearer(owner),
        body: { name: "devs" },
      });
      eq(team.status, 201, `team: ${team.text}`);
      const agent = await call<Agent>("POST", `/api/v3/orgs/${org}/agents`, {
        auth: bearer(owner),
        body: { name: "devs" },
      });
      eq(agent.status, 422, `an agent named as a team: ${agent.text}`);
      const ok2 = await call<Agent>("POST", `/api/v3/orgs/${org}/agents`, {
        auth: bearer(owner),
        body: { name: "ops" },
      });
      eq([ok2.status, ok2.json.login], [201, `${org}/ops`], ok2.text);
      const team2 = await call("POST", `/api/v3/orgs/${org}/teams`, {
        auth: bearer(owner),
        body: { name: "ops" },
      });
      eq(team2.status, 422, `a team named as an agent: ${team2.text}`);
    },
  );

  await check(
    "scoped agents: @owner/name and a bare name in the owner's repository reach the owner's agent (MCP)",
    async () => {
      const c = new Client({ name: "githost-tests", version: "1" });
      await c.connect(
        new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${revToken}` } },
        }),
      );
      try {
        const opened = (await c.callTool({
          name: "open_issue",
          arguments: {
            repo,
            title: "Mentions",
            markdown: `For @${namesake.name} and @${owner.name}/rev.`,
          },
        })) as {
          isError?: boolean;
          structuredContent: { number?: number; url?: string };
        };
        expect(opened.isError !== true, JSON.stringify(opened));
      } finally {
        await c.close();
      }
      // An issue file: the record pass numbers it after the commit (docs/api/issues.md), as the
      // pusher's, which is the agent that opened it.
      const issues = await until(
        () =>
          ok<{ number: number; title: string; user: { login: string } }[]>(
            "GET",
            `/api/v3/repos/${repo}/issues`,
          ),
        (l) => l.some((i) => i.title === "Mentions"),
        "the opened issue, numbered",
      );
      const issue = issues.find(
        (i) => i.title === "Mentions" && i.user.login === rev,
      );
      expect(
        issue !== undefined,
        `opened as ${rev}: ${JSON.stringify(issues)}`,
      );
      // The issue file's thread: its subject is the file (type File), not a number.
      const on = (l: Thread[]) =>
        l.find(
          (x) =>
            x.repository.full_name === repo && x.subject.title === "Mentions",
        );
      // The bare name is owner's agent here, not the person of that name.
      const kinInbox = await until(
        () =>
          ok<Thread[]>("GET", "/api/v3/notifications?all=true", {
            auth: `Bearer ${kinToken}`,
          }),
        (l) => on(l) !== undefined,
        "the owner's agent of the bare name hears of it",
        NOTIFIED_MS,
      );
      eq(on(kinInbox)?.reason, "mention", "as a mention");
      const person = await ok<Thread[]>(
        "GET",
        "/api/v3/notifications?all=true",
        { auth: bearer(namesake) },
      );
      eq(on(person), undefined, "the person of that name doesn't");
      // `@owner/name`, from its owner: the agent hears of it.
      const byOwner = await ok<{ number: number }>(
        "POST",
        `/api/v3/repos/${repo}/issues`,
        {
          auth: bearer(owner),
          body: { title: "For rev", body: `Over to @${rev}.` },
        },
      );
      const revInbox = await until(
        () =>
          ok<Thread[]>("GET", "/api/v3/notifications?all=true", {
            auth: `Bearer ${revToken}`,
          }),
        (l) =>
          l.some(
            (x) =>
              x.repository.full_name === repo &&
              x.subject.url.endsWith(`/${byOwner.number}`),
          ),
        "@owner/name reaches the agent",
        NOTIFIED_MS,
      );
      eq(
        revInbox.find((x) => x.subject.url.endsWith(`/${byOwner.number}`))
          ?.reason,
        "mention",
        "as a mention",
      );
      // The old check that the issue's HTML links the agents' pages read /api/repos/R/issues/N/page,
      // which the system doesn't serve (G-464's shapes); agents' pages aren't API.
    },
  );
}
