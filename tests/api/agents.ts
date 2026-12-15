// Agents people and organizations own, and the profile (docs/api/accounts.md "Agents you own";
// MODEL.md §1): create, list (paged by login; at most 10,000), mint the agent a token, revoke
// (sticky: git and the API answer 401, minting answers 409), restore. Run from run.ts.
import { join } from "node:path";
import { unthrottle } from "./unthrottle.ts";
import { must, type Helpers } from "./types.ts";

interface Account {
  name: string;
  token: string;
}
interface Agent {
  id: number;
  login: string;
  type: string;
  name: string;
  agent_owner: { login: string; type: string };
  revoked: boolean;
  created_at: string;
  repos_count: number;
  /** Lists only (the index's): null until it first pushes, or is first active. */
  pushed_at: string | null;
  last_active_at: string | null;
  message?: string;
}
interface AgentToken {
  token: string;
  expires_at: string | null;
  message?: string;
}
interface Profile {
  login: string;
  name: string;
  bio: string;
}
interface Repo {
  full_name: string;
  permissions: { admin: boolean };
}

export async function agentsChecks(h: Helpers) {
  const { call, ok, check, eq, git, sh, tmp, R, PORT, until } = h;
  const expect: Helpers["expect"] = h.expect;
  const bearer = (a: { token: string }) => `Bearer ${a.token}`;
  const v3 = (p: string) => `/api/v3${p}`;

  await check(
    "profile: PATCH /api/v3/user saves name and bio; GET /user shows them",
    async () => {
      const pia = await ok<Account>("POST", "/api/users", {
        body: { login: `pia-${R}` },
      });
      const r = await call<Profile>("PATCH", v3("/user"), {
        auth: bearer(pia),
        body: { name: "Pia P", bio: " builds things " },
      });
      eq(
        [r.status, r.json.login, r.json.name, r.json.bio],
        [200, pia.name, "Pia P", "builds things"],
        "patch",
      );
      const u = await ok<Profile>("GET", v3("/user"), { auth: bearer(pia) });
      eq([u.name, u.bio], ["Pia P", "builds things"], "read back");
      eq(
        (
          await call("PATCH", v3("/user"), {
            auth: bearer(pia),
            body: { bio: "x".repeat(161) },
          })
        ).status,
        422,
        "bio too long",
      );
      eq(
        (
          await call("PATCH", v3("/user"), {
            auth: bearer(pia),
            body: { name: 3 },
          })
        ).status,
        422,
        "name not a string",
      );
      eq(
        (await call("PATCH", v3("/user"), { auth: null, body: { name: "x" } }))
          .status,
        401,
        "anonymous",
      );
    },
  );

  await check(
    "agents: a person creates an agent, mints it a token; revocation is sticky (git, API 401; mint 409) until restored",
    async () => {
      const ana = await ok<Account>("POST", "/api/users", {
        body: { login: `ana-${R}` },
      });
      const name = `ana-bot-${R}`;
      const bot = `${ana.name}/${name}`;
      const made = await call<Agent>("POST", v3("/user/agents"), {
        auth: bearer(ana),
        body: { login: name, name: "Ana's bot" },
      });
      eq(made.status, 201, `create: ${made.text}`);
      eq(
        [
          made.json.login,
          made.json.type,
          made.json.name,
          made.json.agent_owner,
          made.json.revoked,
        ],
        [bot, "Bot", "Ana's bot", { login: ana.name, type: "User" }, false],
        "shape",
      );
      expect(
        Number.isInteger(made.json.id) && made.json.created_at.length > 0,
        "id, created_at",
      );
      eq(
        (
          await call("POST", v3("/user/agents"), {
            auth: bearer(ana),
            body: { login: name },
          })
        ).status,
        422,
        "same login again",
      );
      eq(
        (
          await call("POST", v3("/user/agents"), {
            auth: bearer(ana),
            body: { login: "repos" },
          })
        ).status,
        422,
        "a /users/{u}/… endpoint word",
      );
      eq(
        (
          await call("POST", v3("/user/agents"), {
            auth: bearer(ana),
            body: { login: "bad login" },
          })
        ).status,
        422,
        "invalid login",
      );
      const rsv = await call<Agent>("POST", v3("/user/agents"), {
        auth: bearer(ana),
        body: { login: "github-actions" },
      });
      eq(
        [rsv.status, rsv.json.message],
        [422, 'invalid login: "github-actions" is reserved'],
        "reserved login",
      );
      const listed = await ok<Agent[]>("GET", v3("/user/agents"), {
        auth: bearer(ana),
      });
      eq(
        listed.map((a) => a.login),
        [bot],
        "listed",
      );
      const first = must(listed[0], "listed agent");
      eq(
        [first.repos_count, first.pushed_at, first.last_active_at],
        [0, null, null],
        "no grants, never pushed, never active",
      );

      await ok("POST", "/api/repos", {
        auth: bearer(ana),
        body: {
          owner: ana.name,
          name: "x",
          collaborators: [{ login: bot, role: "write" }],
        },
      });
      const mint = (b?: Record<string, unknown>) =>
        call<AgentToken>(
          "POST",
          v3(`/users/${encodeURIComponent(bot)}/tokens`),
          {
            auth: bearer(ana),
            body: b ?? {
              name: "ci",
              permissions: { contents: "write", metadata: "read" },
              repositories: [`${ana.name}/x`],
              expires_at: null,
            },
          },
        );
      const t1 = await mint();
      eq([t1.status, t1.json.expires_at], [201, null], `mint: ${t1.text}`);
      // Basic for an owned agent ignores the username: the token alone identifies it.
      const agent = { name, token: t1.json.token };
      const url = (a: Account) =>
        `http://${a.name}:${encodeURIComponent(a.token)}@127.0.0.1:${PORT}/${ana.name}/x.git`;
      const w = join(tmp, `agent-w-${R}`);
      await git(tmp, "init", "-q", "-b", "main", w);
      await sh(
        "sh",
        [
          "-c",
          "git config user.email a@b && git config user.name a && echo 1 > f && git add f && git commit -qm one",
        ],
        w,
      );
      await git(w, "push", "-q", url(agent), "HEAD:refs/heads/main");
      // repos_count and pushed_at come from the index: one call per page (MODEL.md §5; lag is reported).
      const reach = must(
        (
          await until(
            () => ok<Agent[]>("GET", v3("/user/agents"), { auth: bearer(ana) }),
            (l: Agent[]) => (l[0]?.pushed_at ?? null) !== null,
            "index: agent's last push",
          )
        )[0],
        "listed agent",
      );
      eq(reach.repos_count, 1, "repos_count: the one direct grant");
      // last_active_at (V2-2): its latest event of any kind, so no earlier than its last push.
      expect(
        reach.pushed_at !== null &&
          /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(reach.pushed_at) &&
          Date.now() - Date.parse(reach.pushed_at) < 600_000,
        `pushed_at: ${reach.pushed_at}`,
      );
      expect(
        reach.last_active_at !== null &&
          Date.parse(reach.last_active_at) >= Date.parse(reach.pushed_at),
        `last_active_at: ${reach.last_active_at}`,
      );
      const repoApi = v3(`/repos/${ana.name}/x`);
      eq(
        (await call("GET", repoApi, { auth: bearer(agent) })).status,
        200,
        "agent reads the repo over the API",
      );

      const rv = await call(
        "DELETE",
        v3(`/user/agents/${encodeURIComponent(bot)}`),
        {
          auth: bearer(ana),
        },
      );
      eq(rv.status, 204, `revoke: ${rv.text}`);
      await sh("sh", ["-c", "echo 2 > f && git commit -qam two"], w);
      const p = await sh(
        "git",
        ["push", "-q", url(agent), "HEAD:refs/heads/main"],
        w,
      );
      expect(p.code !== 0, "revoked agent's push refused");
      eq(
        (await call("GET", repoApi, { auth: bearer(agent) })).status,
        401,
        "revoked agent's API call",
      );
      const again = await mint();
      eq(
        [again.status, again.json.message],
        [409, "agent revoked"],
        "mint on a revoked agent",
      );
      eq(
        must(
          (
            await ok<Agent[]>("GET", v3("/user/agents"), { auth: bearer(ana) })
          )[0],
          "listed agent",
        ).revoked,
        true,
        "listed revoked",
      );
      eq(
        (
          await call<{ name: string; revoked: boolean }[]>(
            "GET",
            "/api/agents",
            {},
          )
        ).json.find((a) => a.name === bot)?.revoked,
        true,
        "admin list shows revoked",
      );

      const back = await call<Agent>(
        "POST",
        v3(`/user/agents/${encodeURIComponent(bot)}/restore`),
        { auth: bearer(ana) },
      );
      eq(
        [back.status, back.json.revoked],
        [200, false],
        `restore: ${back.text}`,
      );
      eq(
        (await call("GET", repoApi, { auth: bearer(agent) })).status,
        401,
        "the old token stays ended",
      );
      const t2 = await mint();
      eq(t2.status, 201, "mint after restore");
      await git(
        w,
        "push",
        "-q",
        url({ name, token: t2.json.token }),
        "HEAD:refs/heads/main",
      );

      const eve = await ok<Account>("POST", "/api/users", {
        body: { login: `eve2-${R}` },
      });
      eq(
        (
          await call("DELETE", v3(`/user/agents/${encodeURIComponent(bot)}`), {
            auth: bearer(eve),
          })
        ).status,
        404,
        "someone else's agent",
      );
      eq(
        (
          await call("POST", v3(`/users/${encodeURIComponent(bot)}/tokens`), {
            auth: bearer(eve),
            body: { name: "x" },
          })
        ).status,
        404,
        "someone else mints",
      );
      // A refused revoke changes nothing: the agent's token works and its owner's list says live.
      eq(
        (await call("GET", repoApi, { auth: `Bearer ${t2.json.token}` }))
          .status,
        200,
        "still works after someone else's revoke",
      );
      eq(
        must(
          (
            await ok<Agent[]>("GET", v3("/user/agents"), { auth: bearer(ana) })
          )[0],
          "listed agent",
        ).revoked,
        false,
        "still listed live",
      );
    },
  );

  await check(
    "agents: the list pages by login with Link rel=next, and by page= (the 10,000 cap is unit-tested: test/agents-cap.test.ts)",
    async () => {
      const cy = await ok<Account>("POST", "/api/users", {
        body: { login: `cy-${R}` },
      });
      await unthrottle(call, cy.name); // 100 agents in a burst: past the secondary limit (tests/api/unthrottle.ts)
      const logins = Array.from(
        { length: 100 },
        (_, i) => `cy${String(i).padStart(3, "0")}-${R}`,
      );
      for (let i = 0; i < logins.length; i += 10)
        await Promise.all(
          logins.slice(i, i + 10).map((login) =>
            ok("POST", v3("/user/agents"), {
              auth: bearer(cy),
              body: { login },
            }),
          ),
        );
      const p1 = await call<Agent[]>("GET", v3("/user/agents?per_page=60"), {
        auth: bearer(cy),
      });
      eq(p1.json.length, 60, "page 1");
      const next = /<([^>]+)>; rel="next"/.exec(
        p1.headers.get("link") ?? "",
      )?.[1];
      expect(
        next !== undefined &&
          new URL(next).searchParams.get("after") ===
            must(p1.json[59], "page 1's 60th agent").login,
        `next: ${p1.headers.get("link")}`,
      );
      const p2 = await call<Agent[]>(
        "GET",
        new URL(next).pathname + new URL(next).search,
        { auth: bearer(cy) },
      );
      eq(p2.json.length, 40, "page 2");
      expect(
        !/rel="next"/.test(p2.headers.get("link") ?? ""),
        "no next after the last page",
      );
      eq(
        [...p1.json, ...p2.json].map((a) => a.login),
        logins.map((l) => `${cy.name}/${l}`).sort(),
        "every agent once, by login",
      );
      const p3 = await ok<Agent[]>(
        "GET",
        v3("/user/agents?per_page=30&page=3"),
        { auth: bearer(cy) },
      );
      eq(
        p3.map((a) => a.login),
        logins
          .map((l) => `${cy.name}/${l}`)
          .sort()
          .slice(60, 90),
        "page=3 of 30",
      );
    },
  );

  await check(
    "agents: an organization's owners manage its agents; members list them; others get 404",
    async () => {
      const own = await ok<Account>("POST", "/api/users", {
        body: { login: `oo-${R}` },
      });
      const mem = await ok<Account>("POST", "/api/users", {
        body: { login: `om-${R}` },
      });
      const out = await ok<Account>("POST", "/api/users", {
        body: { login: `ox-${R}` },
      });
      const org = `aorg-${R}`;
      await ok("POST", "/api/orgs", {
        auth: bearer(own),
        body: { login: org },
      });
      await ok("PUT", `/api/orgs/${org}/members/${mem.name}`, {
        auth: bearer(own),
        body: { role: "member" },
      });
      await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
        auth: bearer(mem),
        body: { state: "active" },
      });
      const name = `aorg-bot-${R}`;
      const bot = `${org}/${name}`;
      eq(
        (
          await call("POST", v3(`/orgs/${org}/agents`), {
            auth: bearer(mem),
            body: { login: name },
          })
        ).status,
        403,
        "member can't create",
      );
      const made = await call<Agent>("POST", v3(`/orgs/${org}/agents`), {
        auth: bearer(own),
        body: { login: name },
      });
      eq(
        [made.status, made.json.agent_owner],
        [201, { login: org, type: "Organization" }],
        `org agent: ${made.text}`,
      );
      eq(
        (
          await ok<Agent[]>("GET", v3(`/orgs/${org}/agents`), {
            auth: bearer(mem),
          })
        ).map((a) => a.login),
        [bot],
        "member lists",
      );
      eq(
        (await call("GET", v3(`/orgs/${org}/agents`), { auth: bearer(out) }))
          .status,
        404,
        "outsider",
      );
      eq(
        (
          await call("GET", v3("/orgs/acceptance/agents"), {
            auth: bearer(own),
          })
        ).status,
        404,
        "the acceptance org has no list",
      );
      eq(made.json.login, bot, "the response's login is the full login");
      eq(
        (
          await call("POST", v3(`/orgs/${org}/teams`), {
            auth: bearer(own),
            body: { name },
          })
        ).status,
        422,
        "a team can't take an agent's name",
      );
      const minted = await call<{ token: string }>(
        "POST",
        v3(`/users/${encodeURIComponent(bot)}/tokens`),
        {
          auth: bearer(own),
          body: { name: "t", permissions: { metadata: "read" } },
        },
      );
      eq(minted.status, 201, "org owner mints");
      // The org's agent lives in the org's tenant: as a member it reads the org's repositories by
      // the base role, and once removed its very next read lacks them (the removal reaches that
      // tenant in the removing request, not when the queue gets there).
      const asBot = { auth: `Bearer ${minted.json.token}` };
      await ok("POST", "/api/repos", {
        auth: bearer(own),
        body: { owner: org, name: "inner" },
      });
      await ok("PUT", `/api/orgs/${org}/members/${encodeURIComponent(bot)}`, {
        auth: bearer(own),
        body: { role: "member" },
      });
      const listed = () =>
        ok<{ full_name: string }[]>("GET", "/api/v3/user/repos", asBot).then(
          (l) => l.map((r) => r.full_name).filter((n) => n === `${org}/inner`),
        );
      // The add reaches the index on the queue: wait for it, the positive state, before removing.
      eq(
        await until(listed, (l) => l.length === 1, "the member's index"),
        [`${org}/inner`],
        "a member reads the org's repository",
      );
      await ok(
        "DELETE",
        `/api/orgs/${org}/members/${encodeURIComponent(bot)}`,
        { auth: bearer(own) },
      );
      eq(await listed(), [], "removed, its next read lacks it");
      eq(
        (
          await call(
            "DELETE",
            v3(`/orgs/${org}/agents/${encodeURIComponent(bot)}`),
            {
              auth: bearer(mem),
            },
          )
        ).status,
        403,
        "member can't revoke",
      );
      eq(
        (
          await call(
            "DELETE",
            v3(`/orgs/${org}/agents/${encodeURIComponent(bot)}`),
            {
              auth: bearer(own),
            },
          )
        ).status,
        204,
        "owner revokes",
      );
      eq(
        (
          await call<Agent>(
            "POST",
            v3(`/orgs/${org}/agents/${encodeURIComponent(bot)}/restore`),
            {
              auth: bearer(own),
            },
          )
        ).json.revoked,
        false,
        "owner restores",
      );
    },
  );

  await check(
    "agents: a repository an agent creates is its owner's (owner/repo), and the agent administers it; an org's agent's is the org's",
    async () => {
      const ivy = await ok<Account>("POST", "/api/users", {
        body: { login: `ivy-${R}` },
      });
      const iorg = `iorg-${R}`;
      await ok("POST", "/api/orgs", {
        auth: bearer(ivy),
        body: { login: iorg },
      });
      const own = (
        await ok<Agent>("POST", v3("/user/agents"), {
          auth: bearer(ivy),
          body: { login: `ivy-bot-${R}` },
        })
      ).login;
      const orgs = (
        await ok<Agent>("POST", v3(`/orgs/${iorg}/agents`), {
          auth: bearer(ivy),
          body: { login: `iorg-bot-${R}` },
        })
      ).login;
      // A full-access credential, as creating repositories needs (the administrator rotates it in).
      const tokenOf = async (login: string) =>
        (
          await ok<{ token: string }>(
            "POST",
            `/api/principals/${encodeURIComponent(login)}/token`,
          )
        ).token;
      const mk = (login: string) => tokenOf(login).then((token) => ({ token }));
      const made = await ok<Repo>("POST", v3("/user/repos"), {
        auth: bearer(await mk(own)),
        body: { name: "work" },
      });
      eq(
        made.full_name,
        `${ivy.name}/work`,
        "the agent's repository is its owner's",
      );
      const madeOrg = await ok<Repo>("POST", v3("/user/repos"), {
        auth: bearer(await mk(orgs)),
        body: { name: "work" },
      });
      eq(
        madeOrg.full_name,
        `${iorg}/work`,
        "an org's agent's repository is the org's",
      );
      const seen = await until(
        () =>
          ok<Repo[]>("GET", v3("/user/repos?per_page=100"), {
            auth: bearer(ivy),
          }),
        (rs: Repo[]) => rs.some((r) => r.full_name === `${ivy.name}/work`),
        "index: the agent's repo for its owner",
      );
      eq(
        seen.find((r) => r.full_name === `${ivy.name}/work`)!.permissions.admin,
        true,
        "the owner administers it",
      );
      eq(
        (
          await call(
            "GET",
            v3(
              `/repos/${ivy.name}/work/collaborators/${encodeURIComponent(own)}/permission`,
            ),
            {
              auth: bearer(ivy),
            },
          )
        ).status,
        200,
        "the agent's own role there reads back by its full login",
      );
    },
  );
}
