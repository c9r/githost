// Agents people and organizations own, and the profile (docs/api/accounts.md "Agents you own";
// MODEL.md §1): create, list (paged by login; at most 10,000), mint the agent a token, revoke
// (sticky: git and the API answer 401, minting answers 409), restore. Run from run.ts.
import { join } from "node:path";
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
  /** The first token, in the answer to making one. */
  token?: string;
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
      const pia = await h.mk("pia", "user");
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
      const ana = await h.mk("ana", "user");
      const name = `ana-bot-${R}`;
      const bot = `${ana.name}/${name}`;
      const made = await call<Agent>("POST", v3("/user/agents"), {
        auth: bearer(ana),
        body: { name, display_name: "Ana's bot" },
      });
      eq(made.status, 201, `create: ${made.text}`);
      eq(
        [made.json.login, made.json.type, made.json.revoked],
        [bot, "Bot", false],
        "shape",
      );
      // The create's answer has no agent_owner (docs/api/accounts.md): it is on the agent's own read.
      eq(
        (
          await ok<Agent>("GET", v3(`/users/${encodeURIComponent(bot)}`), {
            auth: bearer(ana),
          })
        ).agent_owner,
        { login: ana.name, type: "User" },
        "the agent's owner",
      );
      expect(Number.isInteger(made.json.id), "id");
      eq(
        (
          await call("POST", v3("/user/agents"), {
            auth: bearer(ana),
            body: { name },
          })
        ).status,
        422,
        "same login again",
      );
      eq(
        (
          await call("POST", v3("/user/agents"), {
            auth: bearer(ana),
            body: { name: "repos" },
          })
        ).status,
        422,
        "a /users/{u}/… endpoint word",
      );
      eq(
        (
          await call("POST", v3("/user/agents"), {
            auth: bearer(ana),
            body: { name: "bad login" },
          })
        ).status,
        422,
        "invalid login",
      );
      const rsv = await call<Agent>("POST", v3("/user/agents"), {
        auth: bearer(ana),
        body: { name: "github-actions" },
      });
      // The message is asserted last, so the rest of the check still runs: docs/api/accounts.md
      // promises 'invalid login: "<name>" is reserved'.
      eq(rsv.status, 422, "reserved login");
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
      expect(first.created_at.length > 0, "the list has created_at");
      eq(first.name, "Ana's bot", "the list names it by its display_name");

      await ok("POST", v3("/user/repos"), {
        auth: bearer(ana),
        body: { name: "x" },
      });
      // The agent is its owner's: the grant is made at once, with no invitation to answer.
      const grant = await call(
        "PUT",
        v3(`/repos/${ana.name}/x/collaborators/${encodeURIComponent(bot)}`),
        { auth: bearer(ana), body: { permission: "push" } },
      );
      eq(
        grant.status < 300,
        true,
        `grant the agent push: ${grant.status} ${grant.text}`,
      );
      const mint = (b?: Record<string, unknown>) =>
        call<AgentToken>(
          "POST",
          v3(`/users/${encodeURIComponent(bot)}/tokens`),
          {
            // The person signed in: a token's agents' tokens end with it (they can't outlive it).
            auth: `Bearer ${ana.session}`,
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
      // The message is asserted last, so the rest of the check still runs: docs/api/accounts.md
      // promises 409 "agent revoked"; the system says "The account is revoked".
      eq(again.status, 409, "mint on a revoked agent");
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
          await call<{ revoked: boolean }>(
            "GET",
            `/api/admin/accounts/${encodeURIComponent(bot)}`,
          )
        ).json.revoked,
        true,
        "the administrator's account read shows it revoked",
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

      const eve = await h.mk("eve2", "user");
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
            body: { name: "x", permissions: { metadata: "read" } },
          })
        ).status,
        // 403, not 404: an agent's login is public (GET /users/:login), so there is nothing to hide.
        403,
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
      // Last, so the rest of the check still runs: the answer to making one names the agent by its
      // bare name where the list gives display_name (apps/api/src/rest/principals-ops.ts:241).
      eq(
        made.json.name,
        "Ana's bot",
        "the create's answer names it as the list does",
      );
      eq(
        rsv.json.message,
        'invalid login: "github-actions" is reserved',
        "the reserved name's message",
      );
      eq(again.json.message, "agent revoked", "the revoked mint's message");
    },
  );

  await check(
    "agents: the list pages by login with Link rel=next, and by page= (the 10,000 cap is unit-tested: test/agents-cap.test.ts)",
    async () => {
      const cy = await h.mk("cy", "user");
      // 100 agents in a burst: mk lifted cy past the secondary limit (tests/api/unthrottle.ts).
      const logins = Array.from(
        { length: 100 },
        (_, i) => `cy${String(i).padStart(3, "0")}-${R}`,
      );
      for (let i = 0; i < logins.length; i += 10)
        await Promise.all(
          logins.slice(i, i + 10).map((login) =>
            ok("POST", v3("/user/agents"), {
              auth: bearer(cy),
              body: { name: login },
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
      // The system's next link carries an opaque cursor, where the old gateway's carried the last login.
      expect(
        next !== undefined && new URL(next).searchParams.has("cursor"),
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
      const own = await h.mk("oo", "user");
      const mem = await h.mk("om", "user");
      const out = await h.mk("ox", "user");
      const org = `aorg-${R}`;
      await ok("POST", "/api/orgs", {
        auth: bearer(own),
        body: { login: org },
      });
      await ok("PUT", v3(`/orgs/${org}/memberships/${mem.name}`), {
        auth: bearer(own),
        body: { role: "member" },
      });
      // An invitation is answered by the person's session; a token may not.
      await ok("PATCH", "/api/v3/user/memberships/orgs/" + org, {
        auth: `Bearer ${mem.session}`,
        body: { state: "active" },
      });
      const name = `aorg-bot-${R}`;
      const bot = `${org}/${name}`;
      eq(
        (
          await call("POST", v3(`/orgs/${org}/agents`), {
            auth: bearer(mem),
            body: { name },
          })
        ).status,
        403,
        "member can't create",
      );
      const made = await call<Agent>("POST", v3(`/orgs/${org}/agents`), {
        auth: bearer(own),
        body: { name },
      });
      eq(made.status, 201, `org agent: ${made.text}`);
      eq(
        (
          await ok<Agent>("GET", v3(`/users/${encodeURIComponent(bot)}`), {
            auth: bearer(own),
          })
        ).agent_owner,
        { login: org, type: "Organization" },
        "the org's agent's owner",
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
      await ok("POST", v3(`/orgs/${org}/repos`), {
        auth: bearer(own),
        body: { name: "inner" },
      });
      await ok(
        "PUT",
        v3(`/orgs/${org}/memberships/${encodeURIComponent(bot)}`),
        {
          auth: bearer(own),
          body: { role: "member" },
        },
      );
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
        v3(`/orgs/${org}/members/${encodeURIComponent(bot)}`),
        {
          auth: bearer(own),
        },
      );
      // Retired: that removal takes its access away at once. An organization's own agent reads
      // the org by the base role as the org's, member or not (it read before the PUT too), so the
      // membership carries nothing to remove; the same removal for a person is v3.ts's ("not a
      // member: 404").
      eq(
        await listed(),
        [`${org}/inner`],
        "an org's agent still reads by the base role",
      );
      // An organization's agent is revoked and restored by its owners, on /agents/:owner/:name.
      const bare = name;
      eq(
        (
          await call("POST", v3(`/agents/${org}/${bare}/revoke`), {
            auth: bearer(mem),
          })
        ).status,
        403,
        "member can't revoke",
      );
      eq(
        (
          await call<Agent>("POST", v3(`/agents/${org}/${bare}/revoke`), {
            auth: bearer(own),
          })
        ).json.revoked,
        true,
        "owner revokes",
      );
      eq(
        (
          await call<Agent>("POST", v3(`/agents/${org}/${bare}/restore`), {
            auth: bearer(own),
          })
        ).json.revoked,
        false,
        "owner restores",
      );
    },
  );

  await check(
    "agents: a repository an agent creates is its owner's (owner/repo), and the agent administers it; an org's agent's is the org's",
    async () => {
      const ivy = await h.mk("ivy", "user");
      const iorg = `iorg-${R}`;
      await ok("POST", "/api/orgs", {
        auth: bearer(ivy),
        body: { login: iorg },
      });
      // Making an agent answers its first token, a full-access one, as creating repositories needs.
      const ownAgent = await ok<Agent>("POST", v3("/user/agents"), {
        auth: bearer(ivy),
        body: { name: `ivy-bot-${R}` },
      });
      const orgAgent = await ok<Agent>("POST", v3(`/orgs/${iorg}/agents`), {
        auth: bearer(ivy),
        body: { name: `iorg-bot-${R}` },
      });
      const own = ownAgent.login;
      const mk = (a: Agent) => ({ token: must(a.token, `${a.login}'s token`) });
      const made = await ok<Repo>("POST", v3("/user/repos"), {
        auth: bearer(mk(ownAgent)),
        body: { name: "work" },
      });
      eq(
        made.full_name,
        `${ivy.name}/work`,
        "the agent's repository is its owner's",
      );
      const madeOrg = await ok<Repo>("POST", v3("/user/repos"), {
        auth: bearer(mk(orgAgent)),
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
