// The /api/v3 router and platform's endpoints (docs/api/v3.md, "REST API v3"), driven by real
// GitHub clients: @octokit/rest with baseUrl <host>/api/v3, and the `gh` CLI (`gh api`).
// Run from run.ts.
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  rmSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { arch, platform } from "node:os";
import { fileURLToPath } from "node:url";
import { Octokit } from "@octokit/rest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { must, obj, str, type Helpers } from "./types.ts";
import { defaultOrder } from "./order.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const GH_VERSION = "2.106.1";

interface RunResult {
  code: number | string;
  stdout: string;
  stderr: string;
}
/** What a failed Octokit call carries (status, GitHub's body). */
interface Failed {
  status?: number;
  message: string;
  response?: { data?: { message?: string; documentation_url?: string } };
}
/** GitHub's error body. */
interface GhError {
  message?: string | undefined;
  documentation_url?: string | undefined;
}
interface TokenRow {
  id: number;
  token?: string;
}
interface AgentRow {
  login: string;
  repos_count: number;
  pushed_at: string | null;
}

export function run(
  cmd: string,
  args: string[],
  env: Record<string, string> = {},
) {
  return new Promise<RunResult>((resolve) =>
    execFile(
      cmd,
      args,
      { env: { ...process.env, ...env }, maxBuffer: 16 << 20 },
      (err, stdout, stderr) =>
        resolve({ code: err !== null ? (err.code ?? 1) : 0, stdout, stderr }),
    ),
  );
}

/**
 * A `gh` binary: $GH_BIN, else `gh` on PATH, else GitHub's release download of GH_VERSION into
 * node_modules/.cache (checksum verified). null if none can be had (the gh checks then skip).
 */
export async function findGh() {
  const ghBin = process.env.GH_BIN ?? "";
  if (ghBin !== "") return existsSync(ghBin) ? ghBin : null;
  const onPath = await run("gh", ["--version"]);
  if (onPath.code === 0) return "gh";
  const os =
    platform() === "darwin" ? "macOS" : platform() === "linux" ? "linux" : null;
  const cpu = arch() === "arm64" ? "arm64" : arch() === "x64" ? "amd64" : null;
  if (os === null || cpu === null) return null;
  const name = `gh_${GH_VERSION}_${os}_${cpu}`;
  const dir = join(root, "node_modules/.cache/githost-gh", GH_VERSION);
  const bin = join(dir, name, "bin/gh");
  if (existsSync(bin)) return bin;
  const ext = os === "macOS" ? "zip" : "tar.gz";
  const base = `https://github.com/cli/cli/releases/download/v${GH_VERSION}`;
  try {
    const [archive, sums] = await Promise.all([
      fetch(`${base}/${name}.${ext}`).then((r) =>
        r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${r.status}`)),
      ),
      fetch(`${base}/gh_${GH_VERSION}_checksums.txt`).then((r) =>
        r.ok ? r.text() : Promise.reject(new Error(`${r.status}`)),
      ),
    ]);
    const want = sums
      .split("\n")
      .find((l) => l.endsWith(`${name}.${ext}`))
      ?.split(/\s+/)[0];
    const got = createHash("sha256").update(Buffer.from(archive)).digest("hex");
    if (want === undefined || want !== got)
      throw new Error("checksum mismatch");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${name}.${ext}`);
    writeFileSync(file, Buffer.from(archive));
    const x =
      ext === "zip"
        ? await run("unzip", ["-q", "-o", file, "-d", dir])
        : await run("tar", ["-xzf", file, "-C", dir]);
    rmSync(file, { force: true });
    if (x.code !== 0) throw new Error(x.stderr);
    chmodSync(bin, 0o755);
    return bin;
  } catch (e) {
    console.log(
      `note: no gh binary (${(e as Error).message}); the gh checks are skipped`,
    );
    return null;
  }
}

export async function v3Checks(t: Helpers) {
  const { BASE, call, ok, eq, mk, mkRepo, git, R: stamp, TOKEN } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `v3${stamp}`;
  const alice = await mk("v3-alice"); // writer
  const rita = await mk("v3-rita"); // reader
  // People, who answer invitations with their own session (a token may not); an outsider.
  const olga = await mk("v3-olga", "user");
  // The repository's administrator: the site administrator has no role on acceptance's repositories.
  const vadm = await mk("v3-adm");
  const RF = await mkRepo(R, {
    admins: [vadm.name],
    writers: [alice.name],
    readers: [rita.name],
  });
  const baseUrl = `${BASE}/api/v3`;
  const kit = (token: string | null) => {
    const o = new Octokit({
      baseUrl,
      ...(token !== null ? { auth: token } : {}),
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    // Name the request a failure came from: Octokit's message is only the server's.
    o.hook.error("request", (e, opts) => {
      if (e instanceof Error) e.message += ` [${opts.method} ${opts.url}]`;
      throw e;
    });
    return o;
  };
  const asAlice = kit(alice.token);
  const asRita = kit(rita.token);
  const asOlga = kit(olga.token);
  const asAdmin = kit(TOKEN);
  const asRepoAdmin = kit(vadm.token);
  // A person's session answers invitations; their token may not.
  const asOlgaS = kit(olga.session ?? "");
  // A gap is a check the system fails: it is asserted at the end of its check (settle), so the
  // assertions after it still run.
  const gaps: string[] = [];
  const check: Helpers["check"] = (name, fn) =>
    t.check(name, async () => {
      gaps.length = 0;
      await fn();
    });
  const gap = (got: unknown, want: unknown, what: string) => {
    if (JSON.stringify(got) !== JSON.stringify(want))
      gaps.push(
        `${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`,
      );
  };
  const settle = () => {
    const found = gaps.splice(0);
    expect(found.length === 0, `gaps: ${found.join("; ")}`);
  };
  const status = async (p: Promise<{ status: number }>) => {
    try {
      return (await p).status;
    } catch (e) {
      return (e as Failed).status ?? `error ${(e as Failed).message}`;
    }
  };

  await check(
    "v3: octokit users.getAuthenticated is the token's agent, a Bot",
    async () => {
      const { data } = await asAlice.rest.users.getAuthenticated();
      eq(
        [data.login, data.type, data.site_admin],
        [alice.name, "Bot", false],
        "user",
      );
      expect(
        data.url === `${baseUrl}/users/${encodeURIComponent(alice.name)}`,
        `url ${data.url}`,
      );
      const admin = (await asAdmin.rest.users.getAuthenticated()).data;
      eq(admin.site_admin, true, "admin");
    },
  );

  await check(
    "v3: GET /user refuses anonymous (401) and bad tokens (401 Bad credentials)",
    async () => {
      eq(
        await status(kit(null).rest.users.getAuthenticated()),
        401,
        "anonymous",
      );
      const r = await call<GhError>("GET", "/api/v3/user", {
        auth: "Bearer nope",
      });
      eq([r.status, r.json.message], [401, "Bad credentials"], "bad token");
      expect(typeof r.json.documentation_url === "string", "documentation_url");
    },
  );

  await check(
    "v3: octokit repos.get answers GitHub's repository with the viewer's permissions",
    async () => {
      const { data } = await asAlice.rest.repos.get({
        owner: "acceptance",
        repo: R,
      });
      eq(
        [
          data.full_name,
          data.name,
          data.private,
          data.visibility,
          data.owner.login,
          data.owner.type,
        ],
        [`acceptance/${R}`, R, true, "private", "acceptance", "Organization"],
        "repo",
      );
      eq(
        data.permissions,
        { admin: false, maintain: false, push: true, triage: true, pull: true },
        "writer permissions",
      );
      eq(data.clone_url, `${BASE}/acceptance/${R}.git`, "clone_url");
      expect(
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(data.created_at),
        `created_at ${data.created_at}`,
      );
      eq(
        (await asRita.rest.repos.get({ owner: "acceptance", repo: R })).data
          .permissions,
        {
          admin: false,
          maintain: false,
          push: false,
          triage: false,
          pull: true,
        },
        "reader permissions",
      );
      eq(
        (await asRepoAdmin.rest.repos.get({ owner: "acceptance", repo: R }))
          .data.permissions!.admin,
        true,
        "admin",
      );
    },
  );

  await check(
    "v3: outsiders and anonymous callers get 404 for a private repository (it never leaks)",
    async () => {
      eq(
        await status(asOlga.rest.repos.get({ owner: "acceptance", repo: R })),
        404,
        "outsider",
      );
      eq(
        await status(asOlga.rest.repos.get({ owner: "nobody", repo: R })),
        404,
        "unknown owner",
      );
      eq(
        await status(
          kit(null).rest.repos.get({ owner: "acceptance", repo: R }),
        ),
        404,
        "anonymous: 404 as an outsider (docs/api/v3.md: 404 for anything you can't read)",
      );
      const r = await call<GhError>("GET", `/api/v3/repos/acceptance/${R}`, {
        auth: `Bearer ${olga.token}`,
      });
      eq(r.json.message, "Not Found", "message");
    },
  );

  await check(
    "v3: CI and search routes go through the router (readers read, can't write)",
    async () => {
      eq(
        await status(
          asRita.rest.actions.listWorkflowRunsForRepo({
            owner: "acceptance",
            repo: R,
          }),
        ),
        200,
        "reader lists runs",
      );
      const w = await call<GhError>(
        "POST",
        `/api/v3/repos/acceptance/${R}/statuses/${"a".repeat(40)}`,
        {
          auth: `Bearer ${rita.token}`,
          body: { state: "success", context: "x" },
        },
      );
      eq(w.status, 403, "reader can't write a status");
      expect(
        (w.json.message ?? "") !== "" &&
          (w.json.documentation_url ?? "") !== "",
        `shape ${w.text}`,
      );
      eq(
        await status(
          asOlga.rest.actions.listWorkflowRunsForRepo({
            owner: "acceptance",
            repo: R,
          }),
        ),
        404,
        "outsider",
      );
      eq(
        await status(
          asRita.rest.actions.listRepoSecrets({ owner: "acceptance", repo: R }),
        ),
        403,
        "secrets need write",
      );
      const s = await call(
        "GET",
        `/api/v3/search/code?q=hello+repo:acceptance/${R}`,
        { auth: `Bearer ${alice.token}` },
      );
      expect(
        s.status === 200 || s.status === 422,
        `search ${s.status} ${s.text}`,
      );
    },
  );

  await check(
    "v3: unknown paths 404 and wrong methods 405, GitHub-shaped",
    async () => {
      const r = await call<GhError>("GET", "/api/v3/no/such/thing", {
        auth: `Bearer ${alice.token}`,
      });
      eq([r.status, r.json.message], [404, "Not Found"], "404");
      const m = await call("DELETE", "/api/v3/user", {
        auth: `Bearer ${alice.token}`,
      });
      eq(m.status, 405, "405");
      expect(m.headers.get("allow")?.includes("GET") === true, "allow header");
    },
  );

  // Profiles and organizations, read side: an owner (uma), a member (mo) on base role read, and
  // an outsider (olga); three org repositories and one of uma's own.
  const uma = await mk("v3-uma", "user");
  const mo = await mk("v3-mo", "user");
  const org = `v3-org-${stamp}`;
  const asUma = kit(uma.token);
  const asMo = kit(mo.token);
  const asMoS = kit(mo.session ?? "");
  const asUmaS = kit(uma.session ?? "");
  const anon = kit(null);
  await check(
    "v3: setup an org with members, a team and repositories",
    async () => {
      await ok("POST", "/api/orgs", {
        auth: `Bearer ${uma.token}`,
        body: { login: org, baseRole: "read" },
      });
      await ok("PUT", `/api/v3/orgs/${org}/memberships/${mo.name}`, {
        auth: `Bearer ${uma.token}`,
        body: { role: "member" },
      });
      await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
        auth: `Bearer ${mo.session}`,
        body: { state: "active" },
      });
      await asUma.rest.teams.create({ org, name: "Core" });
      for (const name of ["a1", "a2", "a3"])
        await asUma.rest.repos.createInOrg({ org, name });
      await asUma.rest.repos.createForAuthenticatedUser({
        name: "own",
        private: true,
      });
      await asUma.rest.repos.createForAuthenticatedUser({
        name: "pub",
        private: false,
      });
      // Lists read the cross-repository index, which the repositories reach through a queue.
      await t.until(
        async () =>
          (await asUma.rest.repos.listForOrg({ org })).data.length +
          (await asUma.rest.repos.listForUser({ username: uma.name })).data
            .length,
        (n) => n === 5,
        "index: v3 repos",
      );
    },
  );

  await check(
    "v3: users.getByUsername for a User, a Bot (agent_owner) and an Organization",
    async () => {
      const u = (await anon.rest.users.getByUsername({ username: uma.name }))
        .data;
      eq(
        [u.login, u.type, u.site_admin, typeof u.id],
        [uma.name, "User", false, "number"],
        "user",
      );
      expect(
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(u.created_at),
        `created_at ${u.created_at}`,
      );
      const b = (
        await asOlga.rest.users.getByUsername({ username: alice.name })
      ).data;
      eq(
        [b.login, b.type, (b as { agent_owner?: unknown }).agent_owner],
        [alice.name, "Bot", { login: "acceptance-agents", type: "User" }],
        "bot (an acceptance agent: owned by the acceptance interface's account)",
      );
      // A stranger reads an agent's public face, as the web's profile shows it: who and whose,
      // without its tree.
      const ab = (await anon.rest.users.getByUsername({ username: alice.name }))
        .data as { login: string; type: string; agent_owner?: unknown };
      eq(
        [ab.login, ab.type, ab.agent_owner, "chain" in ab],
        [
          alice.name,
          "Bot",
          { login: "acceptance-agents", type: "User" },
          false,
        ],
        "bot, to a stranger",
      );
      const o = (await anon.rest.users.getByUsername({ username: org })).data;
      eq([o.login, o.type], [org, "Organization"], "org");
      eq(
        await status(
          anon.rest.users.getByUsername({ username: `nobody-${stamp}` }),
        ),
        404,
        "unknown",
      );
    },
  );

  await check(
    "v3: orgs.get: anyone sees the org; members also their role and the base permission",
    async () => {
      const m = (await asMo.rest.orgs.get({ org })).data;
      eq(
        [
          m.login,
          m.type,
          (m as { viewer_role?: string }).viewer_role,
          m.default_repository_permission,
        ],
        [org, "Organization", "member", "read"],
        "member",
      );
      eq(
        ((await asUma.rest.orgs.get({ org })).data as { viewer_role?: string })
          .viewer_role,
        "owner",
        "owner",
      );
      // Gap: anyone sees an organization (docs/api/v3.md), but a signed-in non-member, the site
      // administrator included, gets 404 where anonymous gets 200 (GET /orgs/io1 as olga and as admin).
      gap(
        await status(asOlga.rest.orgs.get({ org })),
        200,
        "a signed-in outsider sees the org",
      );
      const o = (await anon.rest.orgs.get({ org })).data;
      eq(
        [o.login, "viewer_role" in o, "default_repository_permission" in o],
        [org, false, false],
        "outsider",
      );
      eq((await anon.rest.orgs.get({ org })).status, 200, "anonymous");
      eq(
        await status(anon.rest.orgs.get({ org: uma.name })),
        404,
        "a user is not an org",
      );
      settle();
    },
  );

  await check(
    "v3: org and user repositories, paged with Link, only what the viewer reads",
    async () => {
      const first = await asMo.rest.repos.listForOrg({ org, per_page: 2 });
      eq(
        first.data.map((r) => r.name),
        ["a1", "a2"],
        "page 1",
      );
      expect(
        /rel="next"/.test(first.headers.link ?? "") &&
          /cursor=/.test(first.headers.link!),
        `link ${first.headers.link}`,
      );
      const firstRepo = must(first.data[0], "page 1's first repository");
      eq(
        firstRepo.permissions,
        {
          admin: false,
          maintain: false,
          push: false,
          triage: false,
          pull: true,
        },
        "member: base role read",
      );
      eq(firstRepo.full_name, `${org}/a1`, "full_name");
      const all = await asMo.paginate(asMo.rest.repos.listForOrg, {
        org,
        per_page: 2,
      });
      eq(
        all.map((r) => r.name),
        ["a1", "a2", "a3"],
        "paginate",
      );
      eq(
        must(
          (await asUma.rest.repos.listForOrg({ org })).data[0],
          "the owner's first repository",
        ).permissions!.admin,
        true,
        "owner: admin",
      );
      eq(
        (await asOlga.rest.repos.listForOrg({ org })).data,
        [],
        "outsider sees none",
      );
      eq(
        (await anon.rest.repos.listForOrg({ org })).data,
        [],
        "anonymous sees none",
      );
      eq(
        (await asUma.rest.repos.listForUser({ username: uma.name })).data.map(
          (r) => [r.full_name, r.visibility],
        ),
        [
          [`${uma.name}/own`, "private"],
          [`${uma.name}/pub`, "public"],
        ],
        "own repos",
      );
      const others = (await asMo.rest.repos.listForUser({ username: uma.name }))
        .data;
      eq(
        others.map((r) => [r.name, r.permissions!.pull, r.permissions!.push]),
        [["pub", true, false]],
        "someone else's: the public one only",
      );
      eq(
        (await anon.rest.repos.listForUser({ username: uma.name })).data.map(
          (r) => r.name,
        ),
        ["pub"],
        "anonymous: public only",
      );
      eq(
        (await asMo.rest.repos.listForUser({ username: org })).data.length,
        3,
        "users/:org/repos",
      );
      const mine = (
        await asUma.rest.repos.listForAuthenticatedUser({ per_page: 100 })
      ).data.map((r) => r.full_name);
      expect(
        mine.includes(`${uma.name}/own`),
        `user/repos ${JSON.stringify(mine)}`,
      );
    },
  );

  await check(
    "v3: org members (members see them all; others none) and teams (members only)",
    async () => {
      const ms = (await asMo.rest.orgs.listMembers({ org })).data;
      eq(ms.map((m) => m.login).sort(), [mo.name, uma.name].sort(), "members");
      eq(
        (await asMo.rest.orgs.listMembers({ org, role: "admin" })).data.map(
          (m) => m.login,
        ),
        [uma.name],
        "role=admin",
      );
      // Gap: others see the public members, and none is public: [] (docs/api/v3.md); a signed-in
      // non-member gets 404.
      gap(
        await asOlga.rest.orgs.listMembers({ org }).then(
          (r) => r.data,
          (e: Failed) => e.status,
        ),
        [],
        "outsider",
      );
      const ts = (await asMo.rest.teams.list({ org })).data;
      eq(
        ts.map((t) => [t.slug, t.name]),
        [["core", "Core"]],
        "teams",
      );
      eq(await status(asOlga.rest.teams.list({ org })), 404, "outsider teams");
      // Gap: docs/api/v3.md says anonymous 401; the system answers 404 as it does a non-member.
      gap(await status(anon.rest.teams.list({ org })), 401, "anonymous teams");
      settle();
    },
  );

  await check(
    "v3: ids are real and the same in every view (repositories, accounts, orgs, teams)",
    async () => {
      const own = (await asUma.rest.repos.get({ owner: uma.name, repo: "own" }))
        .data;
      const ownInList = (
        await asUma.rest.repos.listForUser({ username: uma.name })
      ).data.find((r) => r.name === "own");
      const ownInMine = (
        await asUma.rest.repos.listForAuthenticatedUser({ per_page: 100 })
      ).data.find((r) => r.name === "own");
      eq(
        [ownInList?.id, ownInMine?.id],
        [own.id, own.id],
        "repo id: /repos, /users/:u/repos, /user/repos",
      );
      const a1 = (await asMo.rest.repos.get({ owner: org, repo: "a1" })).data;
      eq(
        (await asMo.rest.repos.listForOrg({ org })).data.find(
          (r) => r.name === "a1",
        )?.id,
        a1.id,
        "repo id: /repos, /orgs/:org/repos",
      );
      const umaUser = (
        await anon.rest.users.getByUsername({ username: uma.name })
      ).data;
      eq(
        [own.owner.id, ownInMine?.owner.id],
        [umaUser.id, umaUser.id],
        "owner id",
      );
      const moUser = (
        await anon.rest.users.getByUsername({ username: mo.name })
      ).data;
      const members = (await asMo.rest.orgs.listMembers({ org })).data;
      eq(
        members.find((m) => m.login === mo.name)?.id,
        moUser.id,
        "account id: /users/:u, /orgs/:org/members",
      );
      const o = (await anon.rest.orgs.get({ org })).data;
      eq(
        [
          (await anon.rest.users.getByUsername({ username: org })).data.id,
          a1.owner.id,
        ],
        [o.id, o.id],
        "org id",
      );
      const t1 = must(
        (await asMo.rest.teams.list({ org })).data[0],
        "the member's first team",
      );
      const t2 = must(
        (await asUma.rest.teams.list({ org })).data[0],
        "the owner's first team",
      );
      expect(
        Number.isInteger(t1.id) && t1.id === t2.id,
        `team id ${t1.id} ${t2.id}`,
      );
    },
  );

  await check(
    "v3: GET /user/orgs lists the caller's organizations with their ids and role",
    async () => {
      const mine = (await asMo.rest.orgs.listForAuthenticatedUser()).data;
      const o = (await anon.rest.orgs.get({ org })).data;
      eq(
        mine.map((x) => [x.login, x.id, (x as { role?: string }).role]),
        [[org, o.id, "member"]],
        "member",
      );
      eq(
        (
          (await asUma.rest.orgs.listForAuthenticatedUser()).data.find(
            (x) => x.login === org,
          ) as { role?: string } | undefined
        )?.role,
        "admin",
        "owner is admin",
      );
      eq(
        (await asOlga.rest.orgs.listForAuthenticatedUser()).data,
        [],
        "outsider",
      );
      eq(
        await status(anon.rest.orgs.listForAuthenticatedUser()),
        401,
        "anonymous",
      );
    },
  );

  await check(
    "v3: org writes: base permission, memberships, teams, team members and team repo grants",
    async () => {
      // The base permission reaches every member at once.
      eq(
        (
          await asUma.rest.orgs.update({
            org,
            default_repository_permission: "write",
          })
        ).data.default_repository_permission,
        "write",
        "patch",
      );
      eq(
        (await asMo.rest.repos.get({ owner: org, repo: "a1" })).data
          .permissions!.push,
        true,
        "base write",
      );
      await asUma.rest.orgs.update({
        org,
        default_repository_permission: "read",
      });
      eq(
        await status(
          asMo.rest.orgs.update({
            org,
            default_repository_permission: "admin",
          }),
        ),
        403,
        "members can't",
      );
      eq(
        await status(
          asOlga.rest.orgs.update({
            org,
            default_repository_permission: "admin",
          }),
        ),
        404,
        "outsiders get 404",
      );
      // Memberships: owners add at once (no invitations); members can't; the role reads as GitHub's.
      eq(
        await status(
          asMo.rest.orgs.setMembershipForUser({
            org,
            username: olga.name,
            role: "member",
          }),
        ),
        403,
        "member adds",
      );
      const m = (
        await asUma.rest.orgs.setMembershipForUser({
          org,
          username: olga.name,
          role: "member",
        })
      ).data;
      eq(
        [m.state, m.role, m.user!.login, m.organization.login],
        ["pending", "member", olga.name, org],
        "membership: an invitation",
      );
      eq(
        (
          await asOlgaS.rest.orgs.updateMembershipForAuthenticatedUser({
            org,
            state: "active",
          })
        ).data.state,
        "active",
        "accepted",
      );
      eq(
        (
          await asMo.rest.orgs.checkMembershipForUser({
            org,
            username: olga.name,
          })
        ).status,
        204,
        "is a member",
      );
      eq(
        (
          await asOlga.rest.orgs.getMembershipForUser({
            org,
            username: uma.name,
          })
        ).data.role,
        "admin",
        "owner reads as admin",
      );
      // Teams: create, add a member, grant a repository; the member reads it through the team.
      const team = (
        await asUma.rest.teams.create({ org, name: "Platform Team" })
      ).data;
      eq(
        [team.slug, team.name, Number.isInteger(team.id)],
        ["platform-team", "Platform Team", true],
        "team",
      );
      eq(
        (await asMo.rest.teams.getByName({ org, team_slug: "platform-team" }))
          .data.id,
        team.id,
        "get team",
      );
      eq(
        await status(asUma.rest.teams.create({ org, name: "Platform Team" })),
        422,
        "duplicate team",
      );
      eq(
        (
          await asUma.rest.teams.addOrUpdateMembershipForUserInOrg({
            org,
            team_slug: "platform-team",
            username: olga.name,
          })
        ).data.state,
        "active",
        "team member",
      );
      eq(
        await status(
          asUma.rest.teams.addOrUpdateMembershipForUserInOrg({
            org,
            team_slug: "platform-team",
            username: alice.name,
          }),
        ),
        422,
        "non-member can't join a team",
      );
      eq(
        (
          await asMo.rest.teams.listMembersInOrg({
            org,
            team_slug: "platform-team",
          })
        ).data.map((u) => u.login),
        [olga.name],
        "team members",
      );
      eq(
        (
          await asMo.rest.teams.getMembershipForUserInOrg({
            org,
            team_slug: "platform-team",
            username: olga.name,
          })
        ).data.state,
        "active",
        "team membership",
      );
      eq(
        await status(
          asMo.rest.teams.getMembershipForUserInOrg({
            org,
            team_slug: "platform-team",
            username: mo.name,
          }),
        ),
        404,
        "not on the team",
      );
      eq(
        (
          await asUma.rest.teams.addOrUpdateRepoPermissionsInOrg({
            org,
            team_slug: "platform-team",
            owner: org,
            repo: "a2",
            permission: "push",
          })
        ).status,
        204,
        "team repo grant",
      );
      eq(
        (await asOlga.rest.repos.get({ owner: org, repo: "a2" })).data
          .permissions!.push,
        true,
        "push through the team",
      );
      // Leaving: the team grant goes with the membership.
      eq(
        (
          await asUma.rest.teams.removeMembershipForUserInOrg({
            org,
            team_slug: "platform-team",
            username: olga.name,
          })
        ).status,
        204,
        "off the team",
      );
      eq(
        (await asOlga.rest.repos.get({ owner: org, repo: "a2" })).data
          .permissions!.push,
        false,
        "team grant gone, base read left",
      );
      eq(
        (await asOlga.rest.orgs.removeMember({ org, username: olga.name }))
          .status,
        204,
        "a member leaves by themselves",
      );
      eq(
        await status(asOlga.rest.repos.get({ owner: org, repo: "a2" })),
        404,
        "not a member: 404",
      );
      eq(
        (
          await asUma.rest.teams.deleteInOrg({
            org,
            team_slug: "platform-team",
          })
        ).status,
        204,
        "team deleted",
      );
      eq(
        await status(
          asMo.rest.teams.getByName({ org, team_slug: "platform-team" }),
        ),
        404,
        "gone",
      );
    },
  );

  await check(
    "v3: creating repositories: POST /user/repos and /orgs/:org/repos (owners only)",
    async () => {
      const mine = await asMo.rest.repos.createForAuthenticatedUser({
        name: "made",
        private: true,
        description: "made by mo",
      });
      eq(
        [
          mine.data.description,
          (await asMo.rest.repos.get({ owner: mo.name, repo: "made" })).data
            .description,
        ],
        ["made by mo", "made by mo"],
        "created with a description",
      );
      eq(
        [
          mine.status,
          mine.data.full_name,
          mine.data.private,
          mine.data.permissions!.admin,
        ],
        [201, `${mo.name}/made`, true, true],
        "user repo",
      );
      eq(
        (await asMo.rest.repos.get({ owner: mo.name, repo: "made" })).data.id,
        mine.data.id,
        "same id",
      );
      eq(
        await status(
          asMo.rest.repos.createForAuthenticatedUser({ name: "made" }),
        ),
        422,
        "name taken",
      );
      eq(
        await status(asMo.rest.repos.createInOrg({ org, name: "nope" })),
        403,
        "members can't create in the org",
      );
      const made = await asUma.rest.repos.createInOrg({
        org,
        name: "made-in-org",
        visibility: "public",
      });
      eq(
        [
          made.status,
          made.data.full_name,
          made.data.visibility,
          made.data.owner.type,
        ],
        [201, `${org}/made-in-org`, "public", "Organization"],
        "org repo",
      );
      eq(
        await status(asUma.rest.repos.createInOrg({ org, name: "bad name!" })),
        422,
        "invalid name",
      );
    },
  );

  await check(
    "v3: collaborators: add (with ref patterns), list, check, permission, remove",
    async () => {
      const own = { owner: uma.name, repo: "own" };
      // Threat review H6: a person is invited, and has nothing until they accept.
      const added = await asUma.rest.repos.addCollaborator({
        ...own,
        username: mo.name,
        permission: "push",
        ref_patterns: ["refs/heads/feature/*"],
      });
      eq(
        [
          added.status,
          added.data.permissions,
          added.data.invitee!.login,
          added.data.inviter!.login,
          added.data.expired,
        ],
        [201, "write", mo.name, uma.name, false],
        "invited",
      );
      eq(
        await status(asMo.rest.repos.get(own)),
        404,
        "nothing before accepting",
      );
      const again = await asUma.rest.repos.addCollaborator({
        ...own,
        username: mo.name,
        permission: "push",
        ref_patterns: ["refs/heads/feature/*"],
      });
      eq(
        [again.status, again.data.id],
        [201, added.data.id],
        "again: the same invitation",
      );
      eq(
        (await asUma.rest.repos.listInvitations(own)).data.map((i) => [
          i.id,
          i.invitee!.login,
        ]),
        [[added.data.id, mo.name]],
        "the repository's invitations",
      );
      // Gap: the repository's invitations are for its admins, and an invitee is not one (docs/api/v3.md,
      // `members:admin`); the system answers 200 with their own (the Tenant decides, routes.ts:800).
      gap(
        await status(asMo.rest.repos.listInvitations(own)),
        404,
        "the invitee doesn't list the repository's",
      );
      // Gap: and a stranger to the private repository is answered 200 [], as the repository exists
      // and a missing one is 404.
      gap(
        await status(asOlga.rest.repos.listInvitations(own)),
        404,
        "a stranger doesn't list a private repository's invitations",
      );
      const mine = (await asMo.rest.repos.listInvitationsForAuthenticatedUser())
        .data;
      eq(
        mine.map((i) => [i.id, i.repository.full_name, i.permissions]),
        [[added.data.id, `${uma.name}/own`, "write"]],
        "the invitee's invitations",
      );
      eq(
        (await asOlga.rest.repos.listInvitationsForAuthenticatedUser()).data,
        [],
        "nobody else's",
      );
      eq(
        await status(
          asOlgaS.rest.repos.acceptInvitationForAuthenticatedUser({
            invitation_id: added.data.id,
          }),
        ),
        404,
        "someone else can't accept it",
      );
      // An Inbox line settles before it shows (an invitation, as an ask, in about 2 s): read it up to
      // 40 times, a quarter second apart.
      const notifications = async () =>
        (
          await asMo.rest.activity.listNotificationsForAuthenticatedUser({
            all: true,
          })
        ).data;
      const invited = (l: Awaited<ReturnType<typeof notifications>>) =>
        l.some(
          (n) =>
            n.subject.type === "RepositoryInvitation" &&
            n.reason === "invitation" &&
            n.repository.full_name === `${uma.name}/own`,
        );
      let inbox = await notifications();
      for (let i = 0; i < 40 && !invited(inbox); i++) {
        await new Promise((r) => setTimeout(r, 250));
        inbox = await notifications();
      }
      // Gap until plat-git's invites-1 lands (#7): an invitation never reached the invitee's inbox.
      gap(
        invited(inbox),
        true,
        `an invitation notification in ${JSON.stringify(inbox.map((n) => [n.subject.type, n.reason]))}`,
      );
      // A fine-grained token can't accept: it's the invitee's own act.
      const fine = await ok<{ token: string }>("POST", "/api/v3/user/tokens", {
        auth: `Bearer ${mo.session}`,
        body: {
          name: "fine",
          repositories: [`${org}/a1`],
          permissions: { contents: "read" },
        },
      });
      eq(
        await status(
          kit(fine.token).rest.repos.acceptInvitationForAuthenticatedUser({
            invitation_id: added.data.id,
          }),
        ),
        403,
        "a fine-grained token can't accept",
      );
      eq(
        (
          await asMoS.rest.repos.acceptInvitationForAuthenticatedUser({
            invitation_id: added.data.id,
          })
        ).status,
        204,
        "accepted",
      );
      const pending = async () =>
        (await asMo.rest.repos.listInvitationsForAuthenticatedUser()).data.map(
          (i) => [i.id, i.repository.full_name],
        );
      const right = await pending();
      // Gap: the invitee's list still holds the invitation they just accepted, until the index
      // catches up (the next lines wait for it, so the rest runs).
      gap(right, [], "accepted: no longer pending");
      if (right.length > 0)
        await t.until(pending, (l) => l.length === 0, "accepted: pending list");
      eq(
        await status(
          asMoS.rest.repos.acceptInvitationForAuthenticatedUser({
            invitation_id: added.data.id,
          }),
        ),
        404,
        "accepted once",
      );
      // A grant changed at once with limits in force answers 200 {role_name, ref_patterns, paths}, so
      // the limits it's held to show (docs/api/v3.md, the collaborator PUT); 204 is without limits.
      const changed = await asUma.rest.repos.addCollaborator({
        ...own,
        username: mo.name,
        permission: "push",
        ref_patterns: ["refs/heads/feature/*"],
      });
      eq(
        [
          changed.status,
          (changed.data as { ref_patterns?: unknown }).ref_patterns,
        ],
        [200, ["refs/heads/feature/*"]],
        "a collaborator: changed at once, with its limits",
      );
      // Declined and cancelled invitations grant nothing.
      const o1 = await asUma.rest.repos.addCollaborator({
        ...own,
        username: olga.name,
        permission: "pull",
      });
      eq(o1.status, 201, "olga invited");
      eq(
        (
          await asOlgaS.rest.repos.declineInvitationForAuthenticatedUser({
            invitation_id: o1.data.id,
          })
        ).status,
        204,
        "declined",
      );
      eq(
        await status(
          asOlgaS.rest.repos.acceptInvitationForAuthenticatedUser({
            invitation_id: o1.data.id,
          }),
        ),
        404,
        "declined: gone",
      );
      const o2 = await asUma.rest.repos.addCollaborator({
        ...own,
        username: olga.name,
        permission: "pull",
      });
      eq(
        (
          await asUma.rest.repos.deleteInvitation({
            ...own,
            invitation_id: o2.data.id,
          })
        ).status,
        204,
        "cancelled",
      );
      // Gap: the invitee's list can still hold a cancelled invitation for a while (the next
      // lines wait for it to go, so the rest runs).
      const olgasInvitations = async () =>
        (
          await asOlga.rest.repos.listInvitationsForAuthenticatedUser()
        ).data.map((i) => [i.id, i.repository.full_name]);
      const stale = await olgasInvitations();
      gap(stale, [], "cancelled: gone from the invitee's");
      if (stale.length > 0)
        await t.until(olgasInvitations, (l) => l.length === 0, "olga's list");
      eq(
        await status(
          asOlgaS.rest.repos.acceptInvitationForAuthenticatedUser({
            invitation_id: o2.data.id,
          }),
        ),
        404,
        "cancelled: can't accept",
      );
      eq(await status(asOlga.rest.repos.get(own)), 404, "olga has nothing");
      // Someone else's agent: its owner sees the invitation among their own, and answers for it.
      const moMade = await asMo.request("POST /user/agents", {
        name: `v3-mobot-${stamp}`,
      });
      eq(moMade.status, 201, "mo's agent");
      const moBot = str(obj(moMade.data).login, "the agent's login");
      eq(moBot, `${mo.name}/v3-mobot-${stamp}`, "its full login");
      const ib = await asUma.rest.repos.addCollaborator({
        ...own,
        username: moBot,
        permission: "pull",
      });
      eq(ib.status, 201, "mo's agent is invited, not added");
      // Gap: the caller's invitations include their agents' (docs/api/v3.md), but the list stays
      // empty (not even after 15 s of polling).
      const forMo = (
        await asMo.rest.repos.listInvitationsForAuthenticatedUser()
      ).data;
      gap(
        forMo.map((i) => [i.id, i.invitee!.login]),
        [[ib.data.id, moBot]],
        "its owner lists it, with the invitee",
      );
      eq(
        await status(
          asOlga.request("GET /users/{username}/repository_invitations", {
            username: moBot,
          }),
        ),
        404,
        "nobody else reads an agent's",
      );
      eq(
        (
          await asMoS.rest.repos.acceptInvitationForAuthenticatedUser({
            invitation_id: ib.data.id,
          })
        ).status,
        204,
        "its owner accepts for it",
      );
      eq(
        (
          await asUma.rest.repos.getCollaboratorPermissionLevel({
            ...own,
            username: moBot,
          })
        ).data.permission,
        "read",
        "the agent reads now",
      );
      eq(
        (await asMo.rest.repos.listInvitationsForAuthenticatedUser()).data,
        [],
        "and it's gone from the owner's list",
      );
      const list = (await asUma.rest.repos.listCollaborators(own)).data;
      const m = list.find((x) => x.login === mo.name);
      eq(
        [
          m?.role_name,
          m?.permissions!.push,
          (m as { ref_patterns?: unknown } | undefined)?.ref_patterns,
        ],
        ["write", true, ["refs/heads/feature/*"]],
        "listed",
      );
      eq(
        (await asMo.rest.repos.checkCollaborator({ ...own, username: mo.name }))
          .status,
        204,
        "check",
      );
      eq(
        await status(
          asMo.rest.repos.checkCollaborator({ ...own, username: olga.name }),
        ),
        404,
        "not one",
      );
      const perm = async (username: string) =>
        (
          await asMo.rest.repos.getCollaboratorPermissionLevel({
            ...own,
            username,
          })
        ).data;
      eq(
        [
          (await perm(mo.name)).permission,
          (await perm(uma.name)).permission,
          (await perm(olga.name)).permission,
        ],
        ["write", "admin", "none"],
        "permission",
      );
      eq(
        await status(
          asMo.rest.repos.addCollaborator({ ...own, username: olga.name }),
        ),
        403,
        "a writer can't add",
      );
      eq(
        await status(
          asOlga.rest.repos.addCollaborator({ ...own, username: olga.name }),
        ),
        404,
        "an outsider sees nothing",
      );
      eq(
        await status(
          asUma.rest.repos.addCollaborator({
            ...own,
            username: mo.name,
            permission: "owner",
          }),
        ),
        422,
        "bad permission",
      );
      eq(
        (
          await asUma.rest.repos.removeCollaborator({
            ...own,
            username: mo.name,
          })
        ).status,
        204,
        "removed",
      );
      eq(await status(asMo.rest.repos.get(own)), 404, "gone with it");
      settle();
    },
  );

  await check(
    "v3: org invitations: pending until accepted; listed, declined, cancelled; an org's agent joins at once",
    async () => {
      const io = `v3-io-${stamp}`;
      await ok("POST", "/api/orgs", {
        auth: `Bearer ${uma.token}`,
        body: { login: io },
      });
      const m = await asUma.rest.orgs.setMembershipForUser({
        org: io,
        username: olga.name,
        role: "member",
      });
      eq([m.data.state, m.data.role], ["pending", "member"], "invited");
      eq(
        await status(
          asUma.rest.orgs.checkMembershipForUser({
            org: io,
            username: olga.name,
          }),
        ),
        404,
        "not a member yet",
      );
      eq(
        (
          await asUma.request("GET /orgs/{org}/invitations", { org: io })
        ).data.map((i) => [i.login, i.role]),
        [[olga.name, "direct_member"]],
        "the org's invitations",
      );
      // Gap: the org's invitations are the owners', and others get 404 (routes.ts:782); a non-member
      // is answered 200 [].
      gap(
        await status(asMo.request("GET /orgs/{org}/invitations", { org: io })),
        404,
        "others don't see them",
      );
      eq(
        (await asOlga.rest.orgs.getMembershipForAuthenticatedUser({ org: io }))
          .data.state,
        "pending",
        "the invitee's: pending",
      );
      eq(
        (
          await asOlga.rest.orgs.listMembershipsForAuthenticatedUser({
            state: "pending",
          })
        ).data
          .map((x) => x.organization.login)
          .filter((l) => l === io),
        [io],
        "listed pending",
      );
      eq(
        await status(
          asMoS.rest.orgs.updateMembershipForAuthenticatedUser({
            org: io,
            state: "active",
          }),
        ),
        404,
        "someone else can't accept it",
      );
      eq(
        (
          await asOlgaS.rest.orgs.updateMembershipForAuthenticatedUser({
            org: io,
            state: "active",
          })
        ).data.state,
        "active",
        "accepted",
      );
      eq(
        (
          await asUma.rest.orgs.checkMembershipForUser({
            org: io,
            username: olga.name,
          })
        ).status,
        204,
        "a member now",
      );
      // Declined; cancelled.
      eq(
        (
          await asUma.rest.orgs.setMembershipForUser({
            org: io,
            username: mo.name,
          })
        ).data.state,
        "pending",
        "mo invited",
      );
      eq(
        (
          await asMoS.request("DELETE /user/memberships/orgs/{org}", {
            org: io,
          })
        ).status,
        204,
        "declined",
      );
      eq(
        await status(
          asMoS.rest.orgs.updateMembershipForAuthenticatedUser({
            org: io,
            state: "active",
          }),
        ),
        404,
        "declined: gone",
      );
      await asUma.rest.orgs.setMembershipForUser({
        org: io,
        username: mo.name,
      });
      const pend = must(
        (
          await asUma.request("GET /orgs/{org}/invitations", { org: io })
        ).data.find((i) => i.login === mo.name),
        "mo's pending invitation",
      );
      eq(
        (
          await asUma.request(
            "DELETE /orgs/{org}/invitations/{invitation_id}",
            { org: io, invitation_id: pend.id as number },
          )
        ).status,
        204,
        "cancelled",
      );
      // Gap: the invitee can still read a cancelled org invitation for a while.
      const moView = () =>
        status(asMo.rest.orgs.getMembershipForAuthenticatedUser({ org: io }));
      const moNow = await moView();
      gap(moNow, 404, "cancelled: gone");
      if (moNow !== 404)
        await t.until(moView, (c) => c === 404, "mo's membership view");
      // The org's own agent joins at once.
      const { login: bot } = await ok<{ login: string }>(
        "POST",
        `/api/v3/orgs/${io}/agents`,
        { auth: `Bearer ${uma.token}`, body: { name: `v3-iob-${stamp}` } },
      );
      eq(
        (await asUma.rest.orgs.setMembershipForUser({ org: io, username: bot }))
          .data.state,
        "active",
        "the org's agent: at once",
      );
      settle();
    },
  );

  await check(
    "v3: PATCH and DELETE a repository; its teams; its events, newest first with Link",
    async () => {
      const own = { owner: uma.name, repo: "own" };
      eq(
        (await asUma.rest.repos.update({ ...own, visibility: "public" })).data
          .visibility,
        "public",
        "made public",
      );
      eq(
        (await anon.rest.repos.get(own)).data.permissions!.pull,
        true,
        "anonymous reads it",
      );
      eq(
        (await asUma.rest.repos.update({ ...own, private: true })).data.private,
        true,
        "private again",
      );
      eq(await status(anon.rest.repos.get(own)), 404, "anonymous: 404 again");
      eq(
        await status(
          asUma.request("PATCH /repos/{owner}/{repo}", { ...own, bogus: 1 }),
        ),
        422,
        "an unknown field is refused, and named",
      );
      // A rename is supported now (docs/api/v3.md): the old name redirects; and back.
      eq(
        (await asUma.rest.repos.update({ ...own, name: "renamed" })).data
          .full_name,
        `${uma.name}/renamed`,
        "renamed",
      );
      eq(
        (await asUma.rest.repos.get(own)).data.full_name,
        `${uma.name}/renamed`,
        "the old name redirects",
      );
      eq(
        (
          await asUma.rest.repos.update({
            owner: uma.name,
            repo: "renamed",
            name: own.repo,
          })
        ).data.full_name,
        `${uma.name}/own`,
        "renamed back",
      );
      // Description: set, read back, cleared with "".
      eq(
        (await asUma.rest.repos.update({ ...own, description: "uma's own" }))
          .data.description,
        "uma's own",
        "description set",
      );
      eq(
        (await asUma.rest.repos.get(own)).data.description,
        "uma's own",
        "description read back",
      );
      eq(
        (await asUma.rest.repos.update({ ...own, description: "" })).data
          .description,
        null,
        "description cleared",
      );
      eq(
        await status(
          asUma.rest.repos.update({ ...own, description: 5 as never }),
        ),
        422,
        "description must be a string",
      ); // deliberately not a string: the 422 is the point
      // Default branch: must exist; HEAD follows it. The acceptance repository has main and bob/x.
      const acc = { owner: "acceptance", repo: R };
      // The repository's own branches and pushes: main, and a branch to make the default.
      const w = join(t.tmp, `v3-${R}`);
      await git(t.tmp, "init", "-q", "-b", "main", w);
      writeFileSync(join(w, "a.txt"), "one\n");
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "first");
      await git(w, "push", "-q", t.remote(RF, alice), "HEAD:refs/heads/main");
      await git(w, "push", "-q", t.remote(RF, alice), "HEAD:refs/heads/bob/x");
      // A push that moves a branch is a PushEvent; one that makes it is a CreateEvent.
      writeFileSync(join(w, "a.txt"), "two\n");
      await git(w, "commit", "-qam", "second");
      await git(w, "push", "-q", t.remote(RF, alice), "HEAD:refs/heads/main");
      eq(
        await status(
          asRepoAdmin.rest.repos.update({
            ...acc,
            default_branch: "no-such-branch",
          }),
        ),
        422,
        "default_branch must exist",
      );
      eq(
        (
          await asRepoAdmin.rest.repos.update({
            ...acc,
            default_branch: "bob/x",
          })
        ).data.default_branch,
        "bob/x",
        "default_branch set",
      );
      eq(
        (await asRepoAdmin.rest.repos.get(acc)).data.default_branch,
        "bob/x",
        "default_branch read back",
      );
      eq(
        (
          await asRepoAdmin.rest.repos.update({
            ...acc,
            default_branch: "main",
          })
        ).data.default_branch,
        "main",
        "default_branch back to main",
      );
      eq(
        await status(
          asMo.rest.repos.update({
            owner: org,
            repo: "a1",
            visibility: "public",
          }),
        ),
        403,
        "a reader can't",
      );
      // Teams granted a repository.
      await asUma.rest.teams.create({ org, name: "Ops" });
      await asUma.rest.teams.addOrUpdateRepoPermissionsInOrg({
        org,
        team_slug: "ops",
        owner: org,
        repo: "a1",
        permission: "maintain",
      });
      // Listing a repository's teams is for its maintainers and admins, else 403 (routes.ts:1338).
      eq(
        await status(asMo.rest.repos.listTeams({ owner: org, repo: "a1" })),
        403,
        "a reader can't list the teams",
      );
      const ts = (await asUma.rest.repos.listTeams({ owner: org, repo: "a1" }))
        .data;
      eq(
        ts.map((t) => [t.slug, t.permission, Number.isInteger(t.id)]),
        [["ops", "maintain", true]],
        "repo teams",
      );
      // Gap: a repository the caller can't read is 404, but its teams are answered 200 [] (routes.ts:1338).
      gap(
        (
          await asMo.rest.repos
            .listTeams(own)
            .catch((e: { status: number }) => ({ data: e.status }))
        ).data,
        404,
        "not readable: 404",
      );
      // A team's repositories: by name, the team's role, real ids, paged by Link.
      await asUma.rest.teams.addOrUpdateRepoPermissionsInOrg({
        org,
        team_slug: "ops",
        owner: org,
        repo: "A2",
        permission: "pull",
      });
      const p1 = await asMo.rest.teams.listReposInOrg({
        org,
        team_slug: "ops",
        per_page: 1,
      });
      expect(
        /rel="next"/.test(p1.headers.link ?? ""),
        `team repos link ${p1.headers.link}`,
      );
      const trs = await asMo.paginate(asMo.rest.teams.listReposInOrg, {
        org,
        team_slug: "ops",
        per_page: 1,
      });
      eq(
        trs.map((r) => [
          r.full_name,
          r.role_name,
          r.permissions!.maintain,
          r.permissions!.push,
        ]),
        [
          [`${org}/a1`, "maintain", true, true],
          [`${org}/a2`, "read", false, false],
        ],
        "team repos",
      );
      eq(
        must(trs[0], "the team's first repository").id,
        (await asMo.rest.repos.get({ owner: org, repo: "a1" })).data.id,
        "team repo id is the repository's",
      );
      eq(
        await status(
          asOlga.rest.teams.listReposInOrg({ org, team_slug: "ops" }),
        ),
        404,
        "outsider: 404",
      );
      eq(
        await status(
          asMo.rest.teams.listReposInOrg({ org, team_slug: "nope" }),
        ),
        404,
        "no such team",
      );
      // Events: the acceptance repository the other checks pushed to and reviewed in.
      const ev = await asRepoAdmin.rest.activity.listRepoEvents({
        owner: "acceptance",
        repo: R,
        per_page: 2,
      });
      eq(ev.data.length, 2, "a page");
      expect(
        /rel="next"/.test(ev.headers.link ?? ""),
        `link ${ev.headers.link}`,
      );
      const all = await t.until(
        () =>
          asRepoAdmin.paginate(asRepoAdmin.rest.activity.listRepoEvents, {
            owner: "acceptance",
            repo: R,
            per_page: 100,
          }),
        (l) => l.some((e) => e.type === "PushEvent"),
        "index: the repository's events",
      );
      expect(
        all.some(
          (e) =>
            e.type === "PushEvent" &&
            (e.payload as { ref?: string }).ref?.startsWith("refs/") === true,
        ),
        `no PushEvent in ${[...new Set(all.map((e) => e.type))].join(",")}`,
      );
      expect(
        all.every((e, i) => {
          const prev = all[i - 1];
          return (
            prev === undefined ||
            Date.parse(prev.created_at!) >= Date.parse(e.created_at!)
          );
        }),
        "newest first",
      );
      eq(
        await status(
          asOlga.rest.activity.listRepoEvents({
            owner: "acceptance",
            repo: R,
          }),
        ),
        404,
        "outsider",
      );
      // Deleting: admins only; the acceptance repositories never.
      eq(
        await status(asMo.rest.repos.delete({ owner: org, repo: "a3" })),
        403,
        "a reader can't delete",
      );
      eq(
        await status(
          asRepoAdmin.rest.repos.delete({ owner: "acceptance", repo: R }),
        ),
        422,
        "acceptance repositories stay",
      );
      const del = await t.until(
        () => status(asMo.rest.repos.delete({ owner: mo.name, repo: "made" })),
        (s) => s !== 503,
        "events sent before delete",
      );
      eq(del, 204, "deleted");
      eq(
        await status(asMo.rest.repos.get({ owner: mo.name, repo: "made" })),
        404,
        "gone",
      );
      settle();
    },
  );

  // ---- Octokit over every platform endpoint the checks above don't reach (docs/API.md) ----
  // The error a call fails with: status plus GitHub's body ({message, documentation_url}).
  const failure = async (p: Promise<unknown>) => {
    try {
      await p;
      return null;
    } catch (e) {
      return {
        status: (e as Failed).status,
        message: (e as Failed).response?.data?.message,
        doc: (e as Failed).response?.data?.documentation_url,
      };
    }
  };

  await check(
    "v3 (octokit): errors are GitHub's: status, message and documentation_url on 401, 403, 404 and 422",
    async () => {
      for (const [what, p, want] of [
        ["401 anonymous /user", () => anon.rest.users.getAuthenticated(), 401],
        [
          "403 a member patches the org",
          () =>
            asMo.rest.orgs.update({
              org,
              default_repository_permission: "write",
            }),
          403,
        ],
        [
          "404 an outsider's repository",
          () => asOlga.rest.repos.get({ owner: org, repo: "a1" }),
          404,
        ],
        [
          "404 an unknown user",
          () => anon.rest.users.getByUsername({ username: `nobody-${stamp}` }),
          404,
        ],
        [
          "422 an invalid repository name",
          () => asUma.rest.repos.createInOrg({ org, name: "bad name!" }),
          422,
        ],
        [
          "422 an unknown default branch",
          () =>
            asUma.rest.repos.update({
              owner: org,
              repo: "a1",
              default_branch: "nope",
            }),
          422,
        ],
      ] as const) {
        const f = await failure(p());
        expect(
          f !== null &&
            f.status === want &&
            typeof f.message === "string" &&
            f.message.length > 0 &&
            /^https?:\/\/[^/]+\/docs\//.test(f.doc ?? ""),
          `${what}: ${JSON.stringify(f)}`,
        );
      }
    },
  );

  await check(
    "v3 (octokit): paginate gives the same list at per_page 1 and 100 on every platform list; the last page links no next",
    async () => {
      await asUma.rest.teams.addOrUpdateMembershipForUserInOrg({
        org,
        team_slug: "ops",
        username: mo.name,
      });
      // A second collaborator, so the list pages: a person, who answers with their session.
      const pat = await t.mk("v3-pat", "user");
      const inv = await asUma.rest.repos.addCollaborator({
        owner: org,
        repo: "a1",
        username: pat.name,
        permission: "pull",
      });
      await kit(
        pat.session ?? "",
      ).rest.repos.acceptInvitationForAuthenticatedUser({
        invitation_id: inv.data.id,
      });
      const lists = [
        ["repos.listForOrg", asMo.rest.repos.listForOrg, { org }],
        ["repos.listForUser", asMo.rest.repos.listForUser, { username: org }],
        [
          "repos.listForAuthenticatedUser",
          asUma.rest.repos.listForAuthenticatedUser,
          {},
        ],
        [
          "orgs.listForAuthenticatedUser",
          asMo.rest.orgs.listForAuthenticatedUser,
          {},
        ],
        ["orgs.listMembers", asMo.rest.orgs.listMembers, { org }],
        ["teams.list", asMo.rest.teams.list, { org }],
        [
          "teams.listMembersInOrg",
          asMo.rest.teams.listMembersInOrg,
          { org, team_slug: "ops" },
        ],
        [
          "teams.listReposInOrg",
          asMo.rest.teams.listReposInOrg,
          { org, team_slug: "ops" },
        ],
        [
          "repos.listCollaborators",
          asUma.rest.repos.listCollaborators,
          { owner: org, repo: "a1" },
        ],
        [
          "repos.listTeams",
          asUma.rest.repos.listTeams,
          { owner: org, repo: "a1" },
        ],
        [
          "activity.listRepoEvents",
          asRepoAdmin.rest.activity.listRepoEvents,
          { owner: "acceptance", repo: R },
        ],
      ] as const;
      const key = (x: {
        id?: unknown;
        login?: unknown;
        full_name?: unknown;
        slug?: unknown;
      }) => x.id ?? x.login ?? x.full_name ?? x.slug;
      for (const [what, fn, params] of lists) {
        const whole = (
          await asAdmin.paginate(fn, { ...params, per_page: 100 })
        ).map(key);
        const paged = (
          await asAdmin.paginate(fn, { ...params, per_page: 1 })
        ).map(key);
        eq(paged, whole, `${what}: paginate at per_page=1 vs per_page=100`);
        expect(whole.length > 0, `${what}: empty`);
      }
      // A known total: members (uma, mo) at per_page=1, page 2 is the last, so no next (docs/api/v3.md
      // promises next on a numbered page; prev and first are GitHub's extras, not promised here).
      const p2 = await asMo.rest.orgs.listMembers({
        org,
        per_page: 1,
        page: 2,
      });
      const rels = [...(p2.headers.link ?? "").matchAll(/rel="(\w+)"/g)]
        .map((m) => m[1])
        .sort(defaultOrder);
      eq(
        (
          await asUma.rest.repos.removeCollaborator({
            owner: org,
            repo: "a1",
            username: pat.name,
          })
        ).status,
        204,
        "collaborator removed",
      );
      expect(
        p2.data.length === 1 && !rels.includes("next"),
        `members page 2 link: ${p2.headers.link}`,
      );
    },
  );

  await check(
    "v3 (octokit): membership and team-repo removals; tokens through octokit.request",
    async () => {
      // An org membership removed by DELETE /memberships (orgs.removeMember is the members form).
      await asUma.rest.orgs.setMembershipForUser({
        org,
        username: olga.name,
        role: "member",
      });
      await asOlgaS.rest.orgs.updateMembershipForAuthenticatedUser({
        org,
        state: "active",
      });
      eq(
        (
          await asUma.rest.orgs.removeMembershipForUser({
            org,
            username: olga.name,
          })
        ).status,
        204,
        "membership removed",
      );
      eq(
        await status(
          asMo.rest.orgs.checkMembershipForUser({ org, username: olga.name }),
        ),
        404,
        "no longer a member",
      );
      // A team's repository grant removed.
      await asUma.rest.teams.addOrUpdateRepoPermissionsInOrg({
        org,
        team_slug: "ops",
        owner: org,
        repo: "a3",
        permission: "push",
      });
      eq(
        (
          await asUma.rest.teams.removeRepoInOrg({
            org,
            team_slug: "ops",
            owner: org,
            repo: "a3",
          })
        ).status,
        204,
        "team repo removed",
      );
      const left = await asMo.paginate(asMo.rest.teams.listReposInOrg, {
        org,
        team_slug: "ops",
        per_page: 100,
      });
      expect(
        !left.some((r) => r.name === "a3"),
        `a3 still on ops: ${left.map((r) => r.name).join(",")}`,
      );
      // Fine-grained tokens (ours: no Octokit method, so octokit.request with the route).
      const made = (
        await asUmaS.request("POST /user/tokens", {
          name: "octo",
          permissions: { metadata: "read" },
          repositories: [`${org}/a1`],
        })
      ).data as TokenRow & { repositories: string[] };
      expect(
        typeof made.token === "string" && made.repositories[0] === `${org}/a1`,
        `token ${JSON.stringify(made)}`,
      );
      const viaToken = new Octokit({
        baseUrl,
        auth: made.token,
        log: { debug() {}, info() {}, warn() {}, error() {} },
      });
      eq(
        (await viaToken.rest.repos.get({ owner: org, repo: "a1" })).data
          .full_name,
        `${org}/a1`,
        "the token reads its repository",
      );
      eq(
        await status(viaToken.rest.repos.get({ owner: org, repo: "a2" })),
        404,
        "and not another",
      );
      const mine = (await asUmaS.request("GET /user/tokens"))
        .data as TokenRow[];
      expect(
        mine.some((t) => t.id === made.id && !("token" in t)),
        "listed, secret not shown",
      );
      eq(
        (
          (
            await asAdmin.request("GET /users/{login}/tokens", {
              login: uma.name,
            })
          ).data as TokenRow[]
        ).some((t) => t.id === made.id),
        true,
        "an admin lists them",
      );
      eq(
        (await asUmaS.request("DELETE /user/tokens/{id}", { id: made.id }))
          .status,
        204,
        "revoked",
      );
      eq(
        await status(viaToken.rest.users.getAuthenticated()),
        401,
        "a revoked token is refused",
      );
    },
  );

  await check(
    "v3 (octokit): agents: repos_count and pushed_at on the list, paged by after",
    async () => {
      // Two of uma's agents; one is a collaborator on a1. Neither has pushed.
      const made = await Promise.all(
        [`uma-b1-${R}`, `uma-b2-${R}`].map(async (login) => {
          const r = await asUma.request("POST /user/agents", { name: login });
          eq(r.status, 201, `created ${login}`);
          return str(obj(r.data).login, "the agent's login");
        }),
      );
      const b1 = must(made[0], "the first agent");
      const b2 = must(made[1], "the second agent");
      await asUma.rest.repos.addCollaborator({
        owner: org,
        repo: "a1",
        username: b1,
        permission: "push",
      });
      const all = await t.until(
        async () =>
          await asUma.paginate<AgentRow>("GET /user/agents", {
            per_page: 1,
          }),
        (l) => l.find((a) => a.login === b1)?.repos_count === 1,
        "index: agent grants",
      );
      const [x1, x2] = [
        all.find((a) => a.login === b1)!,
        all.find((a) => a.login === b2)!,
      ];
      eq(
        [x1.repos_count, x1.pushed_at, x2.repos_count, x2.pushed_at],
        [1, null, 0, null],
        "per agent, across pages",
      );
      await asUma.rest.repos.removeCollaborator({
        owner: org,
        repo: "a1",
        username: b1,
      });
    },
  );

  await check(
    "v3 (octokit): notifications: list, thread, mark read and done, per repository, count",
    async () => {
      // uma mentions mo in an issue on a1 (mo reads it through the org's base role).
      await asUma.rest.issues.create({
        owner: org,
        repo: "a1",
        title: "ping",
        body: `@${mo.name} please look`,
      });
      const list = await t.until(
        async () =>
          (
            await asMo.rest.activity.listNotificationsForAuthenticatedUser({
              all: true,
              per_page: 50,
            })
          ).data,
        (l) => l.some((n) => n.repository.full_name === `${org}/a1`),
        "inbox: octokit",
      );
      const n = list.find((x) => x.repository.full_name === `${org}/a1`)!;
      eq(
        [n.reason, n.unread, n.subject.title],
        ["mention", true, "ping"],
        "the thread",
      );
      eq(
        (await asMo.rest.activity.getThread({ thread_id: Number(n.id) })).data
          .id,
        n.id,
        "getThread",
      );
      const repoList = (
        await asMo.rest.activity.listRepoNotificationsForAuthenticatedUser({
          owner: org,
          repo: "a1",
          all: true,
        })
      ).data;
      expect(
        repoList.some((x) => x.id === n.id),
        "listed for the repository",
      );
      const count = async () =>
        // The route isn't in Octokit's catalog: its data is `any`, typed here once.
        (
          (await asMo.request("GET /notifications/count")).data as {
            unread: number;
          }
        ).unread;
      const before = await count();
      eq(
        (await asMo.rest.activity.markThreadAsRead({ thread_id: Number(n.id) }))
          .status,
        205,
        "markThreadAsRead",
      );
      eq(await count(), before - 1, "count after read");
      eq(
        (await asMo.rest.activity.getThread({ thread_id: Number(n.id) })).data
          .unread,
        false,
        "read",
      );
      // Either answer is right: the types say 202 or 205 as a whole, and the check says which.
      const rr: { status: number } =
        await asMo.rest.activity.markRepoNotificationsAsRead({
          owner: org,
          repo: "a1",
        });
      expect(
        rr.status === 202 || rr.status === 205,
        `markRepoNotificationsAsRead ${rr.status}`,
      );
      const ra: { status: number } =
        await asMo.rest.activity.markNotificationsAsRead();
      expect(
        ra.status === 202 || ra.status === 205,
        `markNotificationsAsRead ${ra.status}`,
      );
      eq(await count(), 0, "all read");
      eq(
        (await asMo.rest.activity.markThreadAsDone({ thread_id: Number(n.id) }))
          .status,
        204,
        "markThreadAsDone",
      );
      eq(
        await status(
          asOlga.rest.activity.getThread({ thread_id: Number(n.id) }),
        ),
        404,
        "someone else's thread",
      );
    },
  );

  await check(
    "v3 (octokit): repository webhooks: create, list, get, update, config, ping, deliveries, redeliver, delete",
    async () => {
      const own = { owner: uma.name, repo: "own" };
      // A receiver that answers 200 (pings are delivered at once).
      const got: (string | string[] | undefined)[] = [];
      const recv = createServer((req, res) => {
        got.push(req.headers["x-github-event"]);
        req.resume();
        req.on("end", () => res.end("ok"));
      });
      await new Promise<void>((r) => recv.listen(0, "127.0.0.1", r));
      // Reached through scripts/serve-system.ts testReceivers: delivery refuses loopback.
      const url = `http://r${(recv.address() as AddressInfo).port}.receiver.test`;
      try {
        const hook = (
          await asUma.rest.repos.createWebhook({
            ...own,
            config: { url: `${url}/hook`, content_type: "json" },
            events: ["push"],
          })
        ).data;
        expect(
          Number.isInteger(hook.id) && hook.active === true,
          `hook ${JSON.stringify(hook)}`,
        );
        eq(
          (await asUma.rest.repos.listWebhooks(own)).data.map((h) => h.id),
          [hook.id],
          "listWebhooks",
        );
        eq(
          (await asUma.rest.repos.getWebhook({ ...own, hook_id: hook.id })).data
            .events,
          ["push"],
          "getWebhook",
        );
        eq(
          (
            await asUma.rest.repos.updateWebhook({
              ...own,
              hook_id: hook.id,
              events: ["push", "issues"],
            })
          ).data.events.sort(),
          ["issues", "push"],
          "updateWebhook",
        );
        eq(
          (
            await asUma.rest.repos.getWebhookConfigForRepo({
              ...own,
              hook_id: hook.id,
            })
          ).data.url,
          `${url}/hook`,
          "config",
        );
        // Octokit takes a `url` parameter as the request's own URL (updateWebhookConfigForRepo({url})
        // goes to that URL), so the body goes in `data`, as GitHub's docs show for this endpoint.
        const cfg = await asUma.request(
          "PATCH /repos/{owner}/{repo}/hooks/{hook_id}/config",
          { ...own, hook_id: hook.id, data: { url: `${url}/other` } },
        );
        eq(
          cfg.data.url,
          `${url}/other`,
          `config updated (${cfg.status} ${JSON.stringify(cfg.data)})`,
        );
        eq(
          (await asUma.rest.repos.pingWebhook({ ...own, hook_id: hook.id }))
            .status,
          204,
          "ping",
        );
        const ds = await t.until(
          async () =>
            (
              await asUma.rest.repos.listWebhookDeliveries({
                ...own,
                hook_id: hook.id,
              })
            ).data,
          (d) => d.length > 0,
          "hook delivery",
        );
        const d0 = must(ds[0], "the hook's first delivery");
        eq(
          (
            await asUma.rest.repos.getWebhookDelivery({
              ...own,
              hook_id: hook.id,
              delivery_id: d0.id,
            })
          ).data.id,
          d0.id,
          "getWebhookDelivery",
        );
        eq(
          (
            await asUma.rest.repos.redeliverWebhookDelivery({
              ...own,
              hook_id: hook.id,
              delivery_id: d0.id,
            })
          ).status,
          202,
          "redeliver",
        );
        eq(
          await status(asMo.rest.repos.listWebhooks(own)),
          404,
          "not readable: 404",
        );
        eq(
          (await asUma.rest.repos.deleteWebhook({ ...own, hook_id: hook.id }))
            .status,
          204,
          "deleteWebhook",
        );
        eq(
          await status(
            asUma.rest.repos.getWebhook({ ...own, hook_id: hook.id }),
          ),
          404,
          "gone",
        );
        const seen = ds.map((d) => [d.event, d.status_code, d.status]);
        expect(
          got.includes("ping"),
          `the receiver saw ${got.join(",")}; deliveries ${JSON.stringify(seen)}`,
        );
      } finally {
        recv.close();
      }
    },
  );

  // ---- Conditional requests (docs/api/v3.md, "Conditional requests") ----
  await check(
    "v3 (octokit): conditional requests: ETag, If-None-Match → 304 when unchanged, 200 after a change",
    async () => {
      const own = { owner: uma.name, repo: "own" };
      const notModified = async (p: Promise<{ status: number }>) => {
        try {
          const r = await p;
          return r.status;
        } catch (e) {
          return (e as Failed).status;
        }
      };
      // Representative routes, each twice back to back: the second, with the first's ETag, is a 304.
      for (const [what, call1] of [
        [
          "users.getAuthenticated",
          (h: Record<string, string>) =>
            asUma.rest.users.getAuthenticated({ headers: h }),
        ],
        [
          "users.getByUsername",
          (h: Record<string, string>) =>
            asUma.rest.users.getByUsername({ username: mo.name, headers: h }),
        ],
        [
          "orgs.get",
          (h: Record<string, string>) =>
            asMo.rest.orgs.get({ org, headers: h }),
        ],
        [
          "repos.listForOrg",
          (h: Record<string, string>) =>
            asMo.rest.repos.listForOrg({ org, per_page: 2, headers: h }),
        ],
        [
          "repos.get",
          (h: Record<string, string>) =>
            asUma.rest.repos.get({ ...own, headers: h }),
        ],
        [
          "teams.list",
          (h: Record<string, string>) =>
            asMo.rest.teams.list({ org, headers: h }),
        ],
        [
          "repos.listCollaborators",
          (h: Record<string, string>) =>
            asUma.rest.repos.listCollaborators({
              owner: org,
              repo: "a1",
              headers: h,
            }),
        ],
        [
          "activity.listRepoEvents",
          (h: Record<string, string>) =>
            asRepoAdmin.rest.activity.listRepoEvents({
              owner: "acceptance",
              repo: R,
              per_page: 5,
              headers: h,
            }),
        ],
        [
          "activity.listNotificationsForAuthenticatedUser",
          (h: Record<string, string>) =>
            asMo.rest.activity.listNotificationsForAuthenticatedUser({
              all: true,
              headers: h,
            }),
        ],
        [
          "issues.listForRepo (collab's)",
          (h: Record<string, string>) =>
            asMo.rest.issues.listForRepo({
              owner: org,
              repo: "a1",
              state: "all",
              headers: h,
            }),
        ],
      ] as const) {
        const first = await call1({});
        const tag = first.headers.etag;
        // A repository is tagged by its version, `"<n>"` (docs/api/v3.md); the rest by their body.
        expect(
          what === "repos.get"
            ? /^"\d+"$/.test(tag ?? "")
            : /^W\/"[A-Za-z0-9_-]{22}"$/.test(tag ?? ""),
          `${what}: etag ${tag}`,
        );
        expect(
          /private/.test(first.headers["cache-control"] ?? "") &&
            /Authorization/.test(first.headers.vary ?? ""),
          `${what}: cache-control ${first.headers["cache-control"]}, vary ${first.headers.vary}`,
        );
        eq(
          await notModified(call1({ "if-none-match": tag! })),
          304,
          `${what}: unchanged → 304`,
        );
        eq(
          await notModified(call1({ "if-none-match": `W/"other", ${tag}` })),
          304,
          `${what}: a list of tags`,
        );
        eq(
          await notModified(call1({ "if-none-match": 'W/"other"' })),
          200,
          `${what}: another tag → 200`,
        );
      }
      // A 304 on a page of a list keeps its Link; HEAD answers as GET does, without a body.
      const page1 = await asMo.rest.repos.listForOrg({ org, per_page: 1 });
      expect(
        /rel="next"/.test(page1.headers.link ?? ""),
        `link ${page1.headers.link}`,
      );
      const p304 = await fetch(`${BASE}/api/v3/orgs/${org}/repos?per_page=1`, {
        headers: {
          authorization: `Bearer ${mo.token}`,
          "if-none-match": page1.headers.etag!,
        },
      });
      eq(
        [p304.status, p304.headers.get("link"), await p304.text()],
        [304, page1.headers.link, ""],
        "a 304 keeps the Link",
      );
      const head = await fetch(`${BASE}/api/v3/repos/${org}/a1`, {
        method: "HEAD",
        headers: { authorization: `Bearer ${mo.token}` },
      });
      const get = await asMo.rest.repos.get({ owner: org, repo: "a1" });
      eq(
        [head.status, head.headers.get("etag"), await head.text()],
        [200, get.headers.etag, ""],
        "HEAD: GET's status and tag, no body",
      );
      const head304 = await fetch(`${BASE}/api/v3/repos/${org}/a1`, {
        method: "HEAD",
        headers: {
          authorization: `Bearer ${mo.token}`,
          "if-none-match": get.headers.etag!,
        },
      });
      eq(head304.status, 304, "HEAD with a matching tag");
      eq(
        (await fetch(`${BASE}/api/v3/repos/${org}/a1`, { method: "HEAD" }))
          .status,
        404,
        "HEAD anonymous: as GET (404, a private repository)",
      );
      // After a change, the old tag gets the new answer.
      const before = await asUma.rest.repos.get(own);
      await asUma.rest.repos.update({
        ...own,
        description: `etag ${Date.now()}`,
      });
      const after: { status: number; headers: { etag?: string | undefined } } =
        await asUma.rest.repos.get({
          ...own,
          headers: { "if-none-match": before.headers.etag },
        });
      expect(
        after.status === 200 && after.headers.etag !== before.headers.etag,
        `after a change: ${after.status} ${after.headers.etag}`,
      );
      // The tag is the caller's: another caller's request with it is checked against their own body.
      const otherTag = (await asMo.rest.orgs.get({ org })).headers.etag;
      // Gap: a signed-in non-member is answered 404 for the org (see orgs.get), not their own view.
      const outsider = await notModified(
        asOlga.rest.orgs.get({ org, headers: { "if-none-match": otherTag } }),
      );
      eq(outsider === 304, false, "an outsider's view differs: not a 304");
      gap(outsider, 200, "an outsider's view of the org");
      // Writes and errors never get validators.
      const r404 = await call("GET", `/api/v3/repos/${org}/nope`, {
        auth: `Bearer ${uma.token}`,
        headers: { "if-none-match": "*" },
      });
      eq(
        [r404.status, r404.headers.get("etag")],
        [404, null],
        "a 404 is not conditional",
      );
      settle();
    },
  );

  await check(
    "v3 (octokit): polling: notifications and repo events answer If-None-Match from their version, with X-Poll-Interval; there is no Last-Modified",
    async () => {
      const raw = (
        path: string,
        who: { token: string },
        h: Record<string, string> = {},
      ) =>
        fetch(`${BASE}/api/v3${path}`, {
          headers: { authorization: `Bearer ${who.token}`, ...h },
        });
      // The system has no Last-Modified, and If-Modified-Since never answers 304 (docs/api/v3.md,
      // "Conditional requests"): the tag alone is the version.
      const first = await raw("/notifications?all=true", mo);
      const tag = first.headers.get("etag");
      eq(first.headers.get("last-modified"), null, "no Last-Modified");
      eq(first.headers.get("x-poll-interval"), "60", "X-Poll-Interval");
      eq(
        (
          await raw("/notifications?all=true", mo, {
            "if-modified-since": new Date(Date.now() + 60_000).toUTCString(),
          })
        ).status,
        200,
        "If-Modified-Since: never 304",
      );
      eq(
        (await raw("/notifications?all=true", mo, { "if-none-match": tag! }))
          .status,
        304,
        "If-None-Match: unchanged",
      );
      const viaOcto = await asMo.rest.activity
        .listNotificationsForAuthenticatedUser({
          all: true,
          headers: { "if-none-match": tag! },
        })
        .catch((e: Failed) => e);
      eq(viaOcto.status, 304, "Octokit with If-None-Match");
      // A new mention changes the inbox: the old validators get the new list.
      await asUma.rest.issues.create({
        owner: org,
        repo: "a1",
        title: "ping again",
        body: `@${mo.name}`,
      });
      const changed = await t.until(
        () => raw("/notifications?all=true", mo, { "if-none-match": tag! }),
        (r) => r.status === 200,
        "inbox changed",
      );
      expect(
        ((await changed.json()) as { subject: { title: string } }[]).some(
          (n) => n.subject.title === "ping again",
        ),
        "the new thread",
      );
      eq(
        (await raw("/notifications?all=true", mo, { "if-none-match": tag! }))
          .status,
        200,
        "the old tag: 200",
      );
      // Repo events: the newest event is the version; a 304 skips the actors' D1 call.
      const ev = await raw(`/repos/acceptance/${R}/events?per_page=5`, {
        token: vadm.token,
      });
      const evTag = ev.headers.get("etag");
      const ev304 = await raw(
        `/repos/acceptance/${R}/events?per_page=5`,
        { token: vadm.token },
        { "if-none-match": evTag! },
      );
      eq(ev304.status, 304, "events: unchanged");
      // Retired: that the 304 costs fewer subrequests than the 200 (x-githost-subrequests, the old
      // gateway's counter; the system's per-route ceilings are tests/api/budget.ts's).
      // Events made since actor ids were kept carry them.
      const a1 = await raw(`/repos/${org}/a1/events?per_page=5`, uma);
      const a1j = (await a1.json()) as { actor: { id: number } }[];
      expect(
        a1j.length > 0 &&
          a1j.every((e) => Number.isInteger(e.actor.id) && e.actor.id > 0),
        `actor ids: ${JSON.stringify(a1j.map((e) => e.actor))}`,
      );
      const a1304 = await raw(`/repos/${org}/a1/events?per_page=5`, uma, {
        "if-none-match": a1.headers.get("etag")!,
      });
      eq(a1304.status, 304, "a1 events: unchanged");
      eq(
        must(a1j[0], "a1's first event").actor.id,
        (await asUma.rest.users.getByUsername({ username: uma.name })).data.id,
        "the actor's id is the account's",
      );
    },
  );

  // Routes whose body changes between two identical GETs can never answer 304: report them (a
  // time-relative field belongs to its route's owner to fix), don't hide them from the hash.
  await check(
    "v3: conditional requests: which GETs answer two identical requests with the same ETag",
    async () => {
      const paths = [
        ["/user", uma],
        [`/users/${uma.name}`, uma],
        [`/users/${uma.name}/repos`, uma],
        ["/user/repos", uma],
        ["/user/orgs", mo],
        [`/orgs/${org}`, mo],
        [`/orgs/${org}/repos`, mo],
        [`/orgs/${org}/members`, mo],
        [`/orgs/${org}/teams`, mo],
        [`/orgs/${org}/teams/ops`, mo],
        [`/orgs/${org}/teams/ops/members`, mo],
        [`/orgs/${org}/teams/ops/repos`, mo],
        [`/repos/${org}/a1`, mo],
        [`/repos/${org}/a1/collaborators`, uma],
        [`/repos/${org}/a1/teams`, uma],
        [`/repos/${org}/a1/collaborators/${mo.name}/permission`, uma],
        [`/repos/${org}/a1/events`, uma],
        ["/notifications", mo],
        [`/repos/${org}/a1/notifications`, mo],
        ["/user/tokens", uma],
        [`/repos/${org}/a1/issues`, mo],
        [`/repos/${org}/a1/pulls`, mo],
        [`/repos/${org}/a1/labels`, mo],
        [`/repos/${org}/a1/actions/runs`, mo],
        [`/repos/${org}/a1/hooks`, uma],
      ] as const;
      const moving = [];
      for (const [p, who] of paths) {
        const a = await call("GET", `/api/v3${p}`, {
          auth: `Bearer ${who.token}`,
        });
        const etag = a.headers.get("etag");
        const b = await call("GET", `/api/v3${p}`, {
          auth: `Bearer ${who.token}`,
          headers:
            etag !== null && etag !== "" ? { "if-none-match": etag } : {},
        });
        if (a.status !== 200) moving.push(`${p}: ${a.status}`);
        else if (b.status !== 304)
          moving.push(
            `${p}: ${b.status} (${a.text === b.text ? "same body" : "body changed"})`,
          );
      }
      console.log(
        `conditional: ${paths.length - moving.length}/${paths.length} answer 304 on a repeat${moving.length > 0 ? `; not: ${moving.join("; ")}` : ""}`,
      );
      expect(
        moving.length === 0,
        `not 304 on an identical repeat: ${moving.join("; ")}`,
      );
    },
  );

  // gh: `gh api` with a full http:// URL (gh forces https for GH_HOST's relative paths; see
  // docs/api/v3.md, "Using gh") and the token from GH_ENTERPRISE_TOKEN for that host.
  const gh = await findGh();
  if (gh === null) return;
  const host = new URL(BASE).host;
  const ghEnv = (token: string) => ({
    GH_HOST: host,
    GH_ENTERPRISE_TOKEN: token,
    GH_CONFIG_DIR: join(t.tmp, "gh-config"),
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_PROMPT_DISABLED: "1",
    NO_COLOR: "1",
  });
  const ghApi = (token: string, ...args: string[]) =>
    run(gh, ["api", ...args], ghEnv(token));

  await check(
    "v3: gh api user (GH_HOST + GH_ENTERPRISE_TOKEN, full http URL)",
    async () => {
      const r = await ghApi(alice.token, `${baseUrl}/user`, "--jq", ".login");
      eq(
        [r.code, r.stdout.trim()],
        [0, alice.name],
        `gh api user (${r.stderr.trim()})`,
      );
    },
  );

  await check(
    "v3: gh api repos/acceptance/<repo>, and gh's error for an outsider",
    async () => {
      const r = await ghApi(
        alice.token,
        `${baseUrl}/repos/acceptance/${R}`,
        "--jq",
        ".permissions.push",
      );
      eq([r.code, r.stdout.trim()], [0, "true"], `push (${r.stderr.trim()})`);
      const o = await ghApi(olga.token, `${baseUrl}/repos/acceptance/${R}`);
      expect(
        o.code !== 0 && /Not Found \(HTTP 404\)/.test(o.stderr),
        `outsider: ${o.code} ${o.stderr}`,
      );
    },
  );

  await check(
    "v3: gh api --paginate follows Link through an org's repositories; gh api users/<login>",
    async () => {
      const r = await ghApi(
        mo.token,
        "--paginate",
        `${baseUrl}/orgs/${org}/repos?per_page=1`,
        "--jq",
        ".[].name",
      );
      eq(
        [r.code, r.stdout.trim().split("\n")],
        [0, ["a1", "a2", "a3", "made-in-org"]],
        `paginate (${r.stderr.trim()})`,
      );
      const u = await ghApi(
        mo.token,
        `${baseUrl}/users/${org}`,
        "--jq",
        ".type",
      );
      eq(
        [u.code, u.stdout.trim()],
        [0, "Organization"],
        `users/<org> (${u.stderr.trim()})`,
      );
    },
  );
}
