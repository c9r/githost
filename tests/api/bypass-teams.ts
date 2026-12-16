// Branch protection's bypass teams (docs/api/pulls.md "Branch protection"): a team named in
// bypass_pull_request_allowances.teams lets its members push directly and merge without the
// review rules; membership is read when the rule is checked, so leaving the team ends it. Run
// by tests/api/run.ts in the collab part, on an organization of its own.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Helpers, Principal } from "./types.ts";

interface Protection {
  required_pull_request_reviews?: {
    bypass_pull_request_allowances: { teams: { slug: string; id: number }[] };
  };
}

export async function bypassTeams(t: Helpers) {
  const { check, ok, call, git, eq, bearer, remote, sh, tmp, R } = t;
  const expect: Helpers["expect"] = t.expect;
  const uma = await t.mk("bt-uma", "user", true);
  const mo = await t.mk("bt-mo", "user");
  const ned = await t.mk("bt-ned", "user");
  const org = `btorg-${R}`;
  await ok("POST", "/api/v3/admin/organizations", {
    auth: bearer(uma),
    body: { login: org },
  });
  // The org's members write to its repositories (GitHub's default_repository_permission).
  await ok("PATCH", `/api/v3/orgs/${org}`, {
    auth: bearer(uma),
    body: { default_repository_permission: "write" },
  });
  for (const m of [mo, ned]) {
    await ok("PUT", `/api/v3/orgs/${org}/memberships/${encodeURIComponent(m.name)}`, {
      auth: bearer(uma),
      body: { role: "member" },
    });
    await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
      auth: bearer(m),
      body: { state: "active" },
    });
  }
  await ok("POST", `/api/v3/orgs/${org}/teams`, {
    auth: bearer(uma),
    body: { name: "Release" },
  });
  await ok(
    "PUT",
    `/api/v3/orgs/${org}/teams/release/memberships/${encodeURIComponent(mo.name)}`,
    { auth: bearer(uma) },
  );
  await ok("POST", `/api/v3/orgs/${org}/repos`, {
    auth: bearer(uma),
    body: { name: "svc" },
  });
  const full = `${org}/svc`;
  const va = (p: string) => `/api/v3/repos/${full}${p}`;
  const work = join(tmp, "bypass-teams");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "a\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  await git(work, "push", "-q", remote(full, uma), "main");
  let k = 0;
  /** A new commit on main's tip, for a direct push. */
  const next = async () => {
    await git(work, "fetch", "-q", remote(full, uma), "main");
    await git(work, "checkout", "-q", "-B", "main", "FETCH_HEAD");
    writeFileSync(join(work, `n${++k}.txt`), `${k}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", `n${k}`);
    return (await git(work, "rev-parse", "HEAD")).trim();
  };
  const push = async (who: Principal, spec: string) => {
    const r = await sh("git", ["push", remote(full, who), spec], work);
    return r.code === 0 ? "ok" : r.stderr;
  };

  await check(
    "bypass teams: an unknown team is refused; a team is stored by id and shown by slug",
    async () => {
      const rule = (teams: string[]) => ({
        required_pull_request_reviews: {
          required_approving_review_count: 1,
          bypass_pull_request_allowances: { teams },
        },
        required_status_checks: null,
        enforce_admins: true,
        restrictions: null,
      });
      const bad = await call("PUT", va("/branches/main/protection"), {
        auth: bearer(uma),
        body: rule(["nope"]),
      });
      eq(bad.status, 422, `unknown team: ${bad.text}`);
      const p = await ok<Protection>("PUT", va("/branches/main/protection"), {
        auth: bearer(uma),
        body: rule(["Release"]),
      });
      const teams =
        p.required_pull_request_reviews?.bypass_pull_request_allowances.teams ??
        [];
      eq(
        teams.map((x) => x.slug),
        ["release"],
        "the team, by slug",
      );
      expect(typeof teams[0]?.id === "number", "and its id");
    },
  );

  await check(
    "bypass teams: a member pushes directly and merges without approval; a non-member is held; leaving the team ends it for merges at once",
    async () => {
      const c1 = await next();
      expect(
        (await push(ned, `${c1}:refs/heads/main`)).includes("protected"),
        "ned (not in the team) is refused",
      );
      eq(await push(mo, `${c1}:refs/heads/main`), "ok", "mo (in it) pushes");

      await git(work, "checkout", "-q", "-B", "f1", "main");
      writeFileSync(join(work, "f1.txt"), "f1\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "f1");
      await git(work, "push", "-q", remote(full, uma), "f1");
      const pr = await ok<{ number: number }>("POST", va("/pulls"), {
        auth: bearer(uma),
        body: { title: "f1", head: "f1", base: "main" },
      });
      eq(
        (
          await call("PUT", va(`/pulls/${pr.number}/merge`), {
            auth: bearer(ned),
            body: {},
          })
        ).status,
        405,
        "ned can't merge unapproved",
      );
      const m = await call("PUT", va(`/pulls/${pr.number}/merge`), {
        auth: bearer(mo),
        body: {},
      });
      eq(m.status, 200, `mo merges: ${m.text}`);

      await ok(
        "DELETE",
        `/api/v3/orgs/${org}/teams/release/memberships/${encodeURIComponent(mo.name)}`,
        {
          auth: bearer(uma),
        },
      );
      // githost's own API asks the owner fresh on a write, so leaving the team ends it at once
      // there; a push and /api/v3, as for every grant, see it within the owner facts' minute.
      await git(work, "checkout", "-q", "-B", "f2", "main");
      writeFileSync(join(work, "f2.txt"), "f2\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "f2");
      await git(work, "push", "-q", remote(full, uma), "f2");
      const pr2 = await ok<{ number: number }>("POST", va("/pulls"), {
        auth: bearer(uma),
        body: { title: "f2", head: "f2", base: "main" },
      });
      const m2 = await call(
        "PUT",
        va(`/pulls/${pr2.number}/merge`),
        {
          auth: bearer(mo),
          body: {},
        },
      );
      eq(
        m2.status,
        405,
        `mo, out of the team, can't merge unapproved: ${m2.text}`,
      );
    },
  );
}
