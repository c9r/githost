// Branch protection rules (collab-engine): GitHub's /branches/{branch}/protection and
// /rules/branches/{branch}, per ref pattern, with `PUT /protected` mapped onto them. Run by
// tests/api/run.mjs last, on collab.mjs's repository (main protected; alice and walt write,
// rita reads); it leaves main protected as it found it.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export async function protection(t, c) {
  const { check, ok, call, git, expect, eq, bearer, remote } = t;
  const { R, alice, walt, rita, work, api } = c;
  const budget = (r, what) => {
    const n = Number(r.headers.get("x-githost-subrequests"));
    expect(n > 0 && n <= 16, `${what}: ${n} subrequests`);
  };
  const enc = encodeURIComponent;
  // /protected keeps patterns as given or normalized (`main` = `refs/heads/main`).
  const full = (p) => (p.startsWith("refs/") ? p : `refs/heads/${p}`);
  const fulls = (ps) => ps.map(full).sort();

  await check("protection: a protected pattern has the migrated rule (today's behaviour)", async () => {
    const r = await call("GET", api("/branches/main/protection"));
    eq(r.status, 200, `GET protection ${r.text}`);
    budget(r, "GET protection");
    const p = r.json;
    const rv = p.required_pull_request_reviews;
    eq(
      [full(p.pattern), p.migrated, rv?.required_approving_review_count, rv?.dismiss_stale_reviews, rv?.require_merger_approval, rv?.require_last_push_approval, p.enforce_admins.enabled, p.allow_force_pushes.enabled, p.allow_deletions.enabled, p.required_status_checks ?? null],
      ["refs/heads/main", true, 1, true, true, false, true, false, false, null],
      "migrated rule",
    );
    eq((await call("GET", api("/branches/main/protection"), { auth: bearer(walt) })).status, 403, "writer reads protection settings");
    eq((await call("GET", api("/branches/topic/protection"))).status, 404, "unprotected branch");
    // Anyone who can read the repository can ask which rules apply before pushing.
    const rules = await ok("GET", api("/rules/branches/main"), { auth: bearer(rita) });
    eq(rules.map((x) => x.type).sort(), ["deletion", "non_fast_forward", "pull_request"], "rules for main");
    eq(rules.find((x) => x.type === "pull_request").parameters.required_approving_review_count, 1, "pull_request rule");
    eq(await ok("GET", api("/rules/branches/topic"), { auth: bearer(rita) }), [], "no rules on topic");
  });

  await check("protection: PUT a GitHub rule on a pattern; it protects, applies to branches, and is GitHub-shaped under /api/v3", async () => {
    const rule = {
      required_status_checks: { strict: true, contexts: ["ci/test"], checks: [{ context: "ci/lint", app_id: null }] },
      enforce_admins: null,
      required_pull_request_reviews: { required_approving_review_count: 2, require_last_push_approval: true, dismiss_stale_reviews: true, bypass_pull_request_allowances: { users: [walt.name] } },
      restrictions: null,
      required_linear_history: true,
    };
    eq((await call("PUT", api(`/branches/${enc("release/*")}/protection`), { auth: bearer(walt), body: rule })).status, 403, "writer sets protection");
    const r = await call("PUT", api(`/branches/${enc("release/*")}/protection`), { body: rule });
    eq(r.status, 200, `PUT protection ${r.text}`);
    budget(r, "PUT protection");
    const p = r.json;
    eq(
      [p.pattern, p.migrated, p.required_status_checks.strict, p.required_status_checks.contexts, p.required_pull_request_reviews.required_approving_review_count, p.required_pull_request_reviews.require_merger_approval, p.required_pull_request_reviews.bypass_pull_request_allowances.users.map((u) => u.login), p.required_linear_history.enabled, p.enforce_admins.enabled],
      ["release/*", false, true, ["ci/test", "ci/lint"], 2, false, [walt.name], true, false],
      "stored rule",
    );
    const repo = await ok("GET", api(""));
    eq(fulls(repo.protected), ["refs/heads/main", "refs/heads/release/*"], "protected");
    // The pattern protects: no direct pushes (until the push-side rules land, every protected
    // pattern needs a pull request).
    await git(work, "fetch", "-q", remote(R, alice), "main");
    await git(work, "checkout", "-q", "-B", "rel", "FETCH_HEAD");
    writeFileSync(join(work, "rel.txt"), "release\n");
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "release");
    const push = await git(work, "push", remote(R, alice), "rel:release/1.0").then(() => "pushed", (e) => String(e.message));
    expect(push.includes("protected"), `push to release/1.0: ${push}`);
    // A branch under the pattern reports it, slashes and all, also at GitHub's paths.
    const [owner, name] = repo.full_name.split("/");
    const v3 = await ok("GET", `/api/v3/repos/${owner}/${name}/branches/release/1.0/protection`);
    eq([v3.pattern, v3.required_pull_request_reviews.required_approving_review_count], ["release/*", 2], "effective rule at /api/v3");
    expect(v3.url.endsWith(`/api/v3/repos/${owner}/${name}/branches/${enc("release/1.0")}/protection`), `url ${v3.url}`);
    const rules = await ok("GET", `/api/v3/repos/${owner}/${name}/rules/branches/release/1.0`, { auth: bearer(rita) });
    eq(rules.map((x) => x.type).sort(), ["deletion", "non_fast_forward", "pull_request", "required_linear_history", "required_status_checks"], "rules for release/1.0");
    eq(rules.find((x) => x.type === "required_status_checks").parameters, { strict_required_status_checks_policy: true, required_status_checks: [{ context: "ci/test" }, { context: "ci/lint" }] }, "checks rule");
    // The most specific pattern wins: main is still its own rule.
    eq(full((await ok("GET", api("/branches/main/protection"))).pattern), "refs/heads/main", "main's own rule");
  });

  await check("protection: refused rules; edits; PUT /protected keeps rules of patterns it keeps and drops the rest", async () => {
    for (const [body, what] of [
      [{ restrictions: { users: [alice.name], teams: [] } }, "push restrictions"],
      [{ required_pull_request_reviews: { required_approving_review_count: 7 } }, "7 approvals"],
      [{ required_status_checks: { strict: "yes", contexts: [] } }, "strict not boolean"],
    ])
      eq((await call("PUT", api("/branches/main/protection"), { body })).status, 422, what);
    // Editing main's rule turns it from migrated into configured; PUT /protected keeps it.
    const edited = await ok("PUT", api("/branches/main/protection"), {
      body: { required_pull_request_reviews: { required_approving_review_count: 1, dismiss_stale_reviews: true, require_merger_approval: true }, enforce_admins: true, required_status_checks: null, restrictions: null },
    });
    eq([edited.migrated, edited.updated_by !== null], [false, true], "edited");
    await ok("PUT", api("/protected"), { body: { patterns: ["main"] } });
    eq((await call("GET", api(`/branches/${enc("release/*")}/protection`))).status, 404, "release/* dropped with /protected");
    const main = await ok("GET", api("/branches/main/protection"));
    eq([main.migrated, main.required_pull_request_reviews.require_merger_approval], [false, true], "main's rule kept");
    eq(fulls((await ok("GET", api(""))).protected), ["refs/heads/main"], "protected list");
    // DELETE unprotects; deleting again is a 404. Put main back the way collab.mjs set it.
    eq((await call("DELETE", api(`/branches/${enc("release/*")}/protection`))).status, 404, "delete unprotected");
    await ok("PUT", api(`/branches/${enc("feature/*")}/protection`), { body: { required_pull_request_reviews: null } });
    eq((await call("DELETE", api(`/branches/${enc("feature/*")}/protection`))).status, 204, "delete");
    eq(fulls((await ok("GET", api(""))).protected), ["refs/heads/main"], "protected after delete");
  });
}
