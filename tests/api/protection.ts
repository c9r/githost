// Branch protection rules (collab-engine): GitHub's /branches/{branch}/protection and
// /rules/branches/{branch}, per ref pattern, with `PUT /protected` mapped onto them. Run by
// tests/api/run.ts last, on collab.ts's repository (main protected; alice and walt write,
// rita reads); it leaves main protected as it found it.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { must } from "./types.ts";
import type {
  CallOpts,
  CollabRepo,
  Helpers,
  Principal,
  Resp,
} from "./types.ts";

interface Reviews {
  required_approving_review_count: number;
  dismiss_stale_reviews: boolean;
  require_last_push_approval: boolean;
  bypass_pull_request_allowances: { users: { login: string }[] };
}
interface Protection {
  pattern: string;
  migrated: boolean;
  required_pull_request_reviews?: Reviews | null;
  required_status_checks?: { strict: boolean; contexts: string[] } | null;
  required_linear_history: { enabled: boolean };
  enforce_admins: { enabled: boolean };
  allow_force_pushes: { enabled: boolean };
  allow_deletions: { enabled: boolean };
  block_creations: { enabled: boolean };
  updated_by: unknown;
  url: string;
}
interface Rule {
  type: string;
  parameters: { required_approving_review_count?: number };
}
interface Repo {
  full_name: string;
  protected: string[];
}
interface Blocker {
  reason: string;
  scope: string;
  rule: string;
  hint: string;
}
interface Checks {
  state: string;
  failing: { name: string; required: boolean; url?: string }[];
}
interface PullView {
  code_owners?: { file: string | null; error?: string } | undefined;
  number: number;
  head: { sha: string };
  mergeable_state: string;
  /** Absent once the pull request is merged (nothing blocks it). */
  merge_blockers?: Blocker[] | undefined;
  waiting_on: { kind: string; logins?: string[] };
  checks?: Checks;
  merged: boolean;
  merged_by?: { login: string } | null;
  auto_merge: { enabled_by?: { login: string }; merge_method: string } | null;
}
/** What blocks a merge: nothing, when the pull request's body leaves `merge_blockers` out. */
const blockers = (p: PullView): Blocker[] => p.merge_blockers ?? [];
interface Refused {
  merge_blockers?: Blocker[];
}
interface IndexRow {
  id: number;
  waitingOn?: { kind: string };
  /** Null until the index has the head's checks. */
  checks: Checks | null;
}
interface LogEntry {
  agent: string;
  ref: string;
  old: string;
  new: string;
  reason?: string;
}
interface TimelineEvent {
  event: string;
}
interface Thread {
  id: number;
  is_resolved: boolean;
}
interface PullFile {
  filename: string;
  patch: string;
  hl?: ([unknown, string][] | null)[];
}

export async function protection(t: Helpers, c: CollabRepo) {
  const { check, git, eq, bearer, remote } = t;
  const expect: Helpers["expect"] = t.expect;
  const { R, alice, walt, rita, work, api, keeper } = c;
  // What the old suite did as the site administrator, the repository's admin does here: the site
  // administrator has no role on acceptance's repositories, so a call with no `auth` is keeper's.
  const asKeeper = (
    path: string,
    o: CallOpts | undefined,
  ): CallOpts | undefined =>
    o?.auth !== undefined || path.startsWith("/acceptance/")
      ? o
      : { ...o, auth: bearer(keeper) };
  const call: Helpers["call"] = (m, path, o) =>
    t.call(m, path, asKeeper(path, o));
  const ok: Helpers["ok"] = (m, path, o) => t.ok(m, path, asKeeper(path, o));
  // The gateway's subrequest ceilings read its counter header; serve:system has none, so what's
  // kept is that the call answered.
  const budget = (r: Resp, what: string) =>
    expect(r.status < 300, `${what}: ${r.status} ${r.text}`);
  // main's rule as collab.ts sets it (what the old gateway's plain protected branch asked for).
  const mainRule = {
    required_pull_request_reviews: {
      required_approving_review_count: 1,
      dismiss_stale_reviews: true,
    },
    required_status_checks: null,
    enforce_admins: true,
    restrictions: null,
  };
  /** A merge attempt; when refused, what GET pull then says blocks it (the 405 itself carries only GitHub's message). */
  const refusedMerge = async (pullPath: string, who: Principal) => {
    const m = await call("PUT", `${pullPath}/merge`, {
      auth: bearer(who),
      body: {},
    });
    const merge_blockers =
      m.status === 405
        ? ((
            await t.until(
              () =>
                ok<{ merge_blockers?: Blocker[] }>("GET", pullPath, {
                  auth: bearer(who),
                }),
              (x) =>
                !(x.merge_blockers ?? []).some((b) => b.rule === "unknown"),
              "mergeability check",
            )
          ).merge_blockers ?? [])
        : [];
    return { status: m.status, text: m.text, merge_blockers };
  };
  const restoreMain = () =>
    ok("PUT", api("/branches/main/protection"), { body: mainRule });
  /** The patterns a rule covers, as GitHub's rulesets name them. */
  const protectedPatterns = async () =>
    (await ok<{ name: string }[]>("GET", api("/rulesets"))).map((x) => x.name);
  const enc = encodeURIComponent;
  // /protected keeps patterns as given or normalized (`main` = `refs/heads/main`).
  const full = (p: string) => (p.startsWith("refs/") ? p : `refs/heads/${p}`);
  const fulls = (ps: string[]) => ps.map(full).sort();

  await check(
    "protection: main has the rule collab.ts set (the old gateway's migrated rule, minus its flag)",
    async () => {
      const r = await call<Protection>("GET", api("/branches/main/protection"));
      eq(r.status, 200, `GET protection ${r.text}`);
      budget(r, "GET protection");
      const p = r.json;
      const rv = p.required_pull_request_reviews;
      eq(
        [
          full(p.pattern),
          rv?.required_approving_review_count,
          rv?.dismiss_stale_reviews,
          rv?.require_last_push_approval,
          p.enforce_admins.enabled,
          p.allow_force_pushes.enabled,
          p.allow_deletions.enabled,
          p.required_status_checks ?? null,
        ],
        ["refs/heads/main", 1, true, false, true, false, false, null],
        "main's rule",
      );
      eq(
        (
          await call("GET", api("/branches/main/protection"), {
            auth: bearer(walt),
          })
        ).status,
        403,
        "writer reads protection settings",
      );
      eq(
        (await call("GET", api("/branches/topic/protection"))).status,
        404,
        "unprotected branch",
      );
      // Anyone who can read the repository can ask which rules apply before pushing.
      const rules = await ok<Rule[]>("GET", api("/rules/branches/main"), {
        auth: bearer(rita),
      });
      eq(
        rules.map((x) => x.type).sort(),
        ["deletion", "non_fast_forward", "pull_request"],
        "rules for main",
      );
      eq(
        rules.find((x) => x.type === "pull_request")!.parameters
          .required_approving_review_count,
        1,
        "pull_request rule",
      );
      eq(
        await ok("GET", api("/rules/branches/topic"), { auth: bearer(rita) }),
        [],
        "no rules on topic",
      );
    },
  );

  await check(
    "protection: PUT a GitHub rule on a pattern; it protects, applies to branches, and is GitHub-shaped under /api/v3",
    async () => {
      const rule = {
        required_status_checks: {
          strict: true,
          contexts: ["ci/test"],
          checks: [{ context: "ci/lint", app_id: null }],
        },
        enforce_admins: null,
        required_pull_request_reviews: {
          required_approving_review_count: 2,
          require_last_push_approval: true,
          dismiss_stale_reviews: true,
          bypass_pull_request_allowances: { users: [walt.name] },
        },
        restrictions: null,
        required_linear_history: true,
      };
      eq(
        (
          await call("PUT", api(`/branches/${enc("release/*")}/protection`), {
            auth: bearer(walt),
            body: rule,
          })
        ).status,
        403,
        "writer sets protection",
      );
      const r = await call<Protection>(
        "PUT",
        api(`/branches/${enc("release/*")}/protection`),
        { body: rule },
      );
      eq(r.status, 200, `PUT protection ${r.text}`);
      budget(r, "PUT protection");
      const p = r.json;
      eq(
        [
          full(p.pattern),
          p.required_status_checks!.strict,
          p.required_status_checks!.contexts,
          p.required_pull_request_reviews!.required_approving_review_count,
          p.required_pull_request_reviews!.bypass_pull_request_allowances.users.map(
            (u) => u.login,
          ),
          p.required_linear_history.enabled,
          p.enforce_admins.enabled,
        ],
        [
          "refs/heads/release/*",
          true,
          ["ci/test", "ci/lint"],
          2,
          [walt.name],
          true,
          false,
        ],
        "stored rule",
      );
      const repo = await ok<Repo>("GET", api(""));
      eq(
        fulls(await protectedPatterns()),
        ["refs/heads/main", "refs/heads/release/*"],
        "protected",
      );
      // A new branch under the pattern may be pushed (block_creations is off), and the rule holds
      // from its next change on: no direct push.
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "checkout", "-q", "-B", "rel", "FETCH_HEAD");
      writeFileSync(join(work, "rel.txt"), "release\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "release");
      const push = await git(
        work,
        "push",
        remote(R, alice),
        "rel:release/1.0",
      ).then(
        () => "pushed",
        (e: Error) => String(e.message),
      );
      eq(push, "pushed", "a new release/1.0");
      await git(work, "commit", "-q", "--allow-empty", "-m", "again");
      const again = await git(
        work,
        "push",
        remote(R, alice),
        "rel:release/1.0",
      ).then(
        () => "pushed",
        (e: Error) => String(e.message),
      );
      expect(
        again.includes("protected: merge a pull request instead"),
        `a second push to release/1.0: ${again}`,
      );
      // A branch under the pattern reports it, slashes and all, also at GitHub's paths.
      const [owner, name] = repo.full_name.split("/");
      // Kept failing while the system answers 404 for a branch only a wildcard rule protects (GitHub
      // reports the rule that applies); asserted at the end so the rest of the check still runs.
      const v3r = await call<Protection>(
        "GET",
        `/api/v3/repos/${owner}/${name}/branches/release/1.0/protection`,
      );
      const rules = await ok<Rule[]>(
        "GET",
        `/api/v3/repos/${owner}/${name}/rules/branches/release/1.0`,
        { auth: bearer(rita) },
      );
      eq(
        rules.map((x) => x.type).sort(),
        [
          "deletion",
          "non_fast_forward",
          "pull_request",
          "required_linear_history",
          "required_status_checks",
        ],
        "rules for release/1.0",
      );
      eq(
        rules.find((x) => x.type === "required_status_checks")!.parameters,
        {
          strict_required_status_checks_policy: true,
          required_status_checks: [
            { context: "ci/test" },
            { context: "ci/lint" },
          ],
        },
        "checks rule",
      );
      // The most specific pattern wins: main is still its own rule.
      eq(
        full(
          (await ok<Protection>("GET", api("/branches/main/protection")))
            .pattern,
        ),
        "refs/heads/main",
        "main's own rule",
      );
      eq(v3r.status, 200, `effective rule at /api/v3: ${v3r.text}`);
      const v3 = v3r.json;
      eq(
        [
          full(v3.pattern),
          v3.required_pull_request_reviews!.required_approving_review_count,
        ],
        ["refs/heads/release/*", 2],
        "effective rule at /api/v3",
      );
      expect(
        v3.url.endsWith(
          `/api/v3/repos/${owner}/${name}/branches/${enc("release/1.0")}/protection`,
        ),
        `url ${v3.url}`,
      );
    },
  );

  await check(
    "protection: refused rules; edits; DELETE unprotects a pattern and leaves the others",
    async () => {
      for (const [body, what] of [
        [
          { restrictions: { users: [alice.name], teams: [] } },
          "push restrictions",
        ],
        [
          {
            required_pull_request_reviews: {
              required_approving_review_count: 7,
            },
          },
          "7 approvals",
        ],
        [
          { required_status_checks: { strict: "yes", contexts: [] } },
          "strict not boolean",
        ],
      ] as [Record<string, unknown>, string][])
        eq(
          (await call("PUT", api("/branches/main/protection"), { body }))
            .status,
          422,
          what,
        );
      // Editing main's rule keeps it protected and records who edited it.
      const edited = await ok<Protection>(
        "PUT",
        api("/branches/main/protection"),
        { body: mainRule },
      );
      eq(edited.updated_by !== null, true, "edited");
      // release/* (made above) goes with its own DELETE; main's rule stays.
      eq(
        (await call("DELETE", api(`/branches/${enc("release/*")}/protection`)))
          .status,
        204,
        "release/* unprotected",
      );
      eq(
        (await call("GET", api(`/branches/${enc("release/*")}/protection`)))
          .status,
        404,
        "release/* dropped",
      );
      const main = await ok<Protection>(
        "GET",
        api("/branches/main/protection"),
      );
      eq(
        main.required_pull_request_reviews!.required_approving_review_count,
        1,
        "main's rule kept",
      );
      eq(
        fulls(await protectedPatterns()),
        ["refs/heads/main"],
        "protected list",
      );
      // DELETE unprotects; deleting again is a 404. Put main back the way collab.ts set it.
      eq(
        (await call("DELETE", api(`/branches/${enc("release/*")}/protection`)))
          .status,
        404,
        "delete unprotected",
      );
      await ok("PUT", api(`/branches/${enc("feature/*")}/protection`), {
        body: { required_pull_request_reviews: null },
      });
      eq(
        (await call("DELETE", api(`/branches/${enc("feature/*")}/protection`)))
          .status,
        204,
        "delete",
      );
      eq(
        fulls(await protectedPatterns()),
        ["refs/heads/main"],
        "protected after delete",
      );
    },
  );

  // ---- increment 2: one evaluator for merge, GET pull, mergeable_state and merge_blockers ----
  const { mk } = t;
  const pat = await mk("cpat");
  // A writer by the administrator's direct grant (no invitation), as the old grants route did.
  const grant = (who: Principal) =>
    t.ok(
      "PUT",
      `/api/admin/repos/${encodeURIComponent(`acceptance/${R}`)}/grants/${encodeURIComponent(who.name)}`,
      { body: { role: "write" } },
    );
  await grant(pat);
  const repo = await ok<Repo>("GET", api(""));
  const V3 = `/api/v3/repos/${repo.full_name}`;
  const status = (
    who: Principal,
    sha: string,
    context: string,
    state: string,
  ) =>
    ok("POST", `${V3}/statuses/${sha}`, {
      auth: bearer(who),
      body: { context, state },
    });
  const pull = async (n: number, who: Principal) => {
    // A new head or base is "unknown" (githost checking mergeability) for a moment; the rules'
    // verdicts are read once it has.
    const r = await t.until(
      () => call<PullView>("GET", api(`/pulls/${n}`), { auth: bearer(who) }),
      (x) =>
        x.status !== 200 || !blockers(x.json).some((b) => b.rule === "unknown"),
      `pull ${n}'s mergeability check`,
    );
    eq(r.status, 200, `GET pull ${r.text}`);
    budget(r, "GET pull (gate)");
    return r.json;
  };
  const reasons = (p: PullView) => blockers(p).map((b) => b.reason);
  const branchPr = async (name: string, file: string, who = alice) => {
    await git(work, "fetch", "-q", remote(R, who), "main");
    await git(work, "checkout", "-q", "-B", name, "FETCH_HEAD");
    writeFileSync(join(work, file), `${name}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", `add ${file}`);
    await git(work, "push", "-q", remote(R, who), name);
    return ok<PullView>("POST", api("/pulls"), {
      auth: bearer(who),
      body: { title: `Add ${file}`, head: name, base: "main" },
    });
  };
  const rule = (
    o: {
      reviews?: Record<string, unknown>;
      top?: Record<string, unknown>;
    } = {},
  ) =>
    ok("PUT", api("/branches/main/protection"), {
      body: {
        required_pull_request_reviews: {
          required_approving_review_count: 2,
          dismiss_stale_reviews: false,
          ...o.reviews,
        },
        required_status_checks: { strict: true, contexts: ["gate/ci"] },
        enforce_admins: true,
        restrictions: null,
        ...o.top,
      },
    });

  let g2: PullView;
  await check(
    "protection: the evaluator lists blockers with hints; mergeable_state blocked until approvals and required checks pass",
    async () => {
      await rule();
      g2 = await branchPr("g2", "g2.txt");
      let p = await pull(g2.number, walt);
      eq(
        [p.mergeable_state, reasons(p)],
        ["blocked", ["approval required", "checks pending"]],
        `blockers ${JSON.stringify(p.merge_blockers)}`,
      );
      const b0 = must(blockers(p)[0], "merge_blockers[0]");
      expect(b0.hint.includes("2 more approving reviews"), `hint ${b0.hint}`);
      eq(
        blockers(p).map((b) => b.scope),
        ["pull", "pull"],
        "scopes",
      );
      const m = await refusedMerge(api(`/pulls/${g2.number}`), walt);
      eq(
        [m.status, m.merge_blockers.length],
        [405, 2],
        `merge refused ${m.text}`,
      );
      await ok("POST", api(`/pulls/${g2.number}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      await ok("POST", api(`/pulls/${g2.number}/reviews`), {
        auth: bearer(pat),
        body: { event: "APPROVE" },
      });
      await status(walt, g2.head.sha, "gate/ci", "failure");
      p = await pull(g2.number, walt);
      eq(
        [p.mergeable_state, reasons(p)],
        ["blocked", ["checks failing"]],
        "failing check",
      );
      await status(walt, g2.head.sha, "gate/ci", "success");
      p = await pull(g2.number, walt);
      eq(
        [p.mergeable_state, reasons(p)],
        ["clean", []],
        "approved, checks green",
      );
      // The author may merge it too, once others have approved.
      p = await pull(g2.number, alice);
      eq([p.mergeable_state, reasons(p)], ["clean", []], "author's view");
    },
  );

  await check(
    "protection: a failing required check puts the pull on its author (waiting_on, the review index's checks); a passing re-run hands it back",
    async () => {
      const pr = await branchPr("wc1", "wc1.txt");
      const sha = pr.head.sha;
      const waiting = async () =>
        (
          await ok<PullView>("GET", `${V3}/pulls/${pr.number}`, {
            auth: bearer(rita),
          })
        ).waiting_on;
      // The old review index's row, rebuilt from what GitHub's shapes serve: the pull's waiting_on, and the
      // commit's combined status (failing first) for its checks. "gate/ci" is the rule's required one.
      const rowNow = async (): Promise<IndexRow> => {
        const s = await ok<{
          state: string;
          statuses: {
            context: string;
            state: string;
            target_url?: string | null;
          }[];
        }>("GET", `${V3}/commits/${sha}/status?per_page=100`, {
          auth: bearer(rita),
        });
        return {
          id: pr.number,
          waitingOn: await waiting(),
          checks: {
            state:
              s.state === "failure"
                ? "failing"
                : s.state === "success"
                  ? "passing"
                  : "pending",
            failing: s.statuses
              .filter((x) => x.state === "failure" || x.state === "error")
              .map((x) => ({
                name: x.context,
                required: x.context === "gate/ci",
                ...(typeof x.target_url === "string" && x.target_url !== ""
                  ? { url: x.target_url }
                  : {}),
              })),
          },
        };
      };
      const row = (want: (x: IndexRow | undefined) => boolean) =>
        t.until(rowNow, want, "the commit's checks");
      eq((await waiting()).kind, "reviewers", "before any check");
      await status(walt, sha, "gate/ci", "failure");
      await status(walt, sha, "other/lint", "pending");
      eq(
        await waiting(),
        { kind: "author", logins: [alice.name] },
        "required check failing",
      );
      const listed = await rowNow();
      eq(
        [
          listed.waitingOn,
          listed.checks?.state,
          listed.checks?.failing.map((f) => [f.name, f.required]),
        ],
        [
          { kind: "author", logins: [alice.name] },
          "failing",
          [["gate/ci", true]],
        ],
        `the pull's checks ${JSON.stringify(listed)}`,
      );
      let r = await row((x) => x?.checks?.state === "failing");
      eq(
        [r.waitingOn?.kind, r.checks?.failing.map((f) => [f.name, f.required])],
        ["author", [["gate/ci", true]]],
        `index row ${JSON.stringify(r.checks)}`,
      );
      // A non-required failure doesn't hand the pull to its author.
      await status(walt, sha, "gate/ci", "success");
      await ok("POST", `${V3}/statuses/${sha}`, {
        auth: bearer(walt),
        body: {
          context: "other/lint",
          state: "failure",
          target_url: "https://ci.example/lint/1",
        },
      });
      eq((await waiting()).kind, "reviewers", "required check passes");
      r = await row(
        (x) =>
          x?.checks?.state === "failing" &&
          x.checks.failing[0]?.name === "other/lint",
      );
      eq(
        [r.waitingOn?.kind, r.checks?.failing],
        [
          "reviewers",
          [
            {
              name: "other/lint",
              required: false,
              url: "https://ci.example/lint/1",
            },
          ],
        ],
        `index row ${JSON.stringify(r.checks)}`,
      );
      await status(walt, sha, "other/lint", "success");
      r = await row((x) => x?.checks?.state === "passing");
      eq(
        [r.checks?.failing, r.waitingOn?.kind],
        [[], "reviewers"],
        "all passing",
      );
      // Past the 50 contexts the row reads: 50 more passing, then one failing that sorts last.
      for (let i = 0; i < 50; i++)
        await ok("POST", `${V3}/statuses/${sha}`, {
          auth: bearer(walt),
          body: {
            context: `aa/${String(i).padStart(2, "0")}`,
            state: "success",
          },
        });
      await ok("POST", `${V3}/statuses/${sha}`, {
        auth: bearer(walt),
        body: { context: "zz/late", state: "failure" },
      });
      r = await row((x) => x?.checks?.state === "failing");
      eq(
        r.checks?.failing.map((f) => f.name),
        ["zz/late"],
        `past the cut, the failing one is read first ${JSON.stringify(r.checks)}`,
      );
      await ok("PATCH", api(`/pulls/${pr.number}`), {
        auth: bearer(alice),
        body: { state: "closed" },
      });
      await git(work, "checkout", "-q", "g2"); // where the next check left off
    },
  );

  await check(
    "protection: dismiss_stale_reviews false keeps approvals across pushes; failing non-required checks are unstable",
    async () => {
      writeFileSync(join(work, "g2.txt"), "g2 v2\n");
      await git(work, "checkout", "-q", "g2");
      await git(work, "commit", "-qam", "v2");
      await git(work, "push", "-q", remote(R, alice), "g2");
      const head = await git(work, "rev-parse", "HEAD");
      let p = await pull(g2.number, walt);
      eq(
        [p.head.sha, reasons(p)],
        [head, ["checks pending"]],
        "approvals kept, checks pending on the new head",
      );
      await status(walt, head, "gate/ci", "success");
      await status(walt, head, "lint", "failure");
      p = await pull(g2.number, walt);
      eq([p.mergeable_state, reasons(p)], ["unstable", []], "unstable");
    },
  );

  await check(
    "protection: strict required checks: behind the base blocks the merge until the head contains it",
    async () => {
      // Land g3 first (two approvals, green check), so main moves past g2's base.
      const g3 = await branchPr("g3", "g3.txt");
      await ok("POST", api(`/pulls/${g3.number}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      await ok("POST", api(`/pulls/${g3.number}/reviews`), {
        auth: bearer(pat),
        body: { event: "APPROVE" },
      });
      await status(walt, g3.head.sha, "gate/ci", "success");
      const r = await call("PUT", api(`/pulls/${g3.number}/merge`), {
        auth: bearer(walt),
        body: {},
      });
      eq(r.status, 200, `merge g3 ${r.text}`);
      budget(r, "merge (gate)");
      const p = await pull(g2.number, walt);
      eq(
        [p.mergeable_state, reasons(p)],
        ["behind", ["behind"]],
        `behind ${JSON.stringify(p.merge_blockers)}`,
      );
      const m = await refusedMerge(api(`/pulls/${g2.number}`), walt);
      eq(
        [m.status, m.merge_blockers[0]?.rule],
        [405, "strict"],
        `merge behind ${m.text}`,
      );
    },
  );

  await check(
    "protection: require_last_push_approval: the pusher's approval doesn't count",
    async () => {
      await rule({ reviews: { require_last_push_approval: true } });
      // pat brings g2 up to date with main (and so pushed its head).
      await git(work, "checkout", "-q", "g2");
      await git(work, "fetch", "-q", remote(R, pat), "main");
      await git(work, "merge", "-q", "--no-edit", "FETCH_HEAD");
      await git(work, "push", "-q", remote(R, pat), "g2");
      const head = await git(work, "rev-parse", "HEAD");
      await status(walt, head, "gate/ci", "success");
      let p = await pull(g2.number, walt);
      eq(
        reasons(p),
        ["approval required"],
        `pat pushed ${JSON.stringify(p.merge_blockers)}`,
      );
      const b0 = must(blockers(p)[0], "merge_blockers[0]");
      expect(
        // The system's hint says "its last pusher" rather than naming the login.
        b0.hint.includes("last pusher") && b0.hint.includes("1 more"),
        `hint ${b0.hint}`,
      );
      await rule({
        reviews: {
          require_last_push_approval: true,
          required_approving_review_count: 1,
        },
      });
      p = await pull(g2.number, walt);
      eq(
        [p.mergeable_state, reasons(p)],
        ["clean", []],
        "one approval (walt's) suffices",
      );
      const m = await call<Refused>("PUT", api(`/pulls/${g2.number}/merge`), {
        auth: bearer(walt),
        body: {},
      });
      eq(m.status, 200, `merge g2 ${m.text}`);
    },
  );

  await check(
    "protection: bypass_pull_request_allowances lets a listed writer merge without approvals; others stay blocked",
    async () => {
      await ok("PUT", api("/branches/main/protection"), {
        body: {
          required_pull_request_reviews: {
            required_approving_review_count: 1,
            bypass_pull_request_allowances: { users: [walt.name] },
          },
          required_status_checks: null,
          enforce_admins: true,
          restrictions: null,
        },
      });
      const g4 = await branchPr("g4", "g4.txt");
      eq(
        reasons(await pull(g4.number, pat)),
        ["approval required"],
        "pat is blocked",
      );
      // Asserted after the merges, so a viewer-blind merge_blockers doesn't hide what they did.
      const waltsView = reasons(await pull(g4.number, walt));
      eq(
        (
          await call("PUT", api(`/pulls/${g4.number}/merge`), {
            auth: bearer(pat),
            body: {},
          })
        ).status,
        405,
        "pat merges",
      );
      const m = await call("PUT", api(`/pulls/${g4.number}/merge`), {
        auth: bearer(walt),
        body: { merge_method: "squash" },
      });
      eq(m.status, 200, `walt merges ${m.text}`);
      eq(waltsView, [], "walt bypasses (merge_blockers read as walt)");
    },
  );

  await check(
    "protection: required_conversation_resolution blocks the merge while a review thread is unresolved",
    async () => {
      await ok("PUT", api("/branches/main/protection"), {
        body: {
          required_pull_request_reviews: null,
          required_status_checks: null,
          enforce_admins: true,
          restrictions: null,
          required_conversation_resolution: true,
        },
      });
      const pr = await branchPr("cr1", "cr1.txt");
      eq(
        reasons(await pull(pr.number, walt)),
        [],
        "no threads, nothing to resolve",
      );
      const c1 = await ok<{ id: number }>(
        "POST",
        api(`/pulls/${pr.number}/comments`),
        {
          auth: bearer(walt),
          body: {
            body: "why?",
            path: "cr1.txt",
            line: 1,
            side: "RIGHT",
            commit_id: pr.head.sha,
          },
        },
      );
      await ok("POST", api(`/pulls/${pr.number}/comments`), {
        auth: bearer(pat),
        body: {
          body: "and this",
          path: "cr1.txt",
          line: 1,
          side: "RIGHT",
          commit_id: pr.head.sha,
        },
      });
      await ok("POST", api(`/pulls/${pr.number}/comments/${c1.id}/replies`), {
        auth: bearer(alice),
        body: { body: "because" },
      });
      let p = await pull(pr.number, walt);
      eq(
        [p.mergeable_state, reasons(p), blockers(p)[0]?.rule],
        [
          "blocked",
          ["conversations unresolved"],
          "required_conversation_resolution",
        ],
        `blocked ${JSON.stringify(p.merge_blockers)}`,
      );
      const b0 = must(blockers(p)[0], "merge_blockers[0]");
      expect(
        b0.hint.startsWith("2 review conversations are unresolved"),
        `hint ${b0.hint}`,
      );
      const m = await refusedMerge(api(`/pulls/${pr.number}`), walt);
      eq(
        [m.status, m.merge_blockers[0]?.reason],
        [405, "conversations unresolved"],
        `merge refused ${m.text}`,
      );
      // Resolving one leaves one.
      await ok("PUT", api(`/pulls/${pr.number}/threads/${c1.id}/resolution`), {
        auth: bearer(alice),
      });
      p = await pull(pr.number, walt);
      expect(
        blockers(p)[0]?.hint.startsWith(
          "1 review conversation is unresolved",
        ) === true,
        `one left ${JSON.stringify(p.merge_blockers)}`,
      );
      const threads = await ok<Thread[]>(
        "GET",
        api(`/pulls/${pr.number}/threads`),
        { auth: bearer(walt) },
      );
      for (const th of threads.filter((x) => !x.is_resolved))
        await ok(
          "PUT",
          api(`/pulls/${pr.number}/threads/${th.id}/resolution`),
          { auth: bearer(alice) },
        );
      p = await pull(pr.number, walt);
      eq([p.mergeable_state, reasons(p)], ["clean", []], "all resolved");
      const done = await call("PUT", api(`/pulls/${pr.number}/merge`), {
        auth: bearer(walt),
        body: {},
      });
      eq(done.status, 200, `merge ${done.text}`);
      // Back to main's rule, as collab.ts set it up.
      await restoreMain();
    },
  );

  await check(
    "protection: require_code_owner_reviews blocks the merge until each touched owner set has an approving owner; the author never counts; too many sets fail closed",
    async () => {
      const bob = await mk("cobob");
      const O = `${R}-co`;
      const oa = (p: string) => `/api/v3/repos/acceptance/${O}${p}`;
      await t.mkRepo(O, {
        admins: [keeper.name],
        writers: [alice.name, walt.name, bob.name],
        readers: [rita.name],
      });
      const ow = join(t.tmp, "protection-co");
      await git(t.tmp, "init", "-q", "-b", "main", ow);
      const put = (file: string, text: string) => {
        mkdirSync(dirname(join(ow, file)), { recursive: true });
        writeFileSync(join(ow, file), text);
      };
      const many = Array.from(
        { length: 51 },
        (_, i) => `/many/d${i}/ @ghost-owner-${i}`,
      ).join("\n");
      put(
        "CODEOWNERS",
        `*       @${walt.name}\n/src/   @${bob.name}\n/lib/   @${alice.name}\n${many}\n`,
      );
      put("README.md", "r\n");
      await git(ow, "add", ".");
      await git(ow, "commit", "-qm", "first");
      await git(ow, "push", "-q", remote(O, alice), "main");
      await ok("PUT", oa("/branches/main/protection"), {
        body: {
          required_pull_request_reviews: {
            required_approving_review_count: 1,
            require_code_owner_reviews: true,
            bypass_pull_request_allowances: { users: [walt.name] },
          },
          required_status_checks: null,
          enforce_admins: true,
          restrictions: null,
        },
      });
      const change = async (branch: string, files: string[]) => {
        await git(ow, "checkout", "-q", "-B", branch, "main");
        for (const f of files) put(f, `${branch}\n`);
        await git(ow, "add", ".");
        await git(ow, "commit", "-qm", branch);
        await git(ow, "push", "-q", remote(O, alice), branch);
        return ok<PullView>("POST", oa("/pulls"), {
          auth: bearer(alice),
          body: { title: branch, head: branch, base: "main" },
        });
      };
      const get = async (n: number, who: Principal) => {
        // Past the "unknown" blocker (githost is still checking mergeability).
        const r = await t.until(
          () => call<PullView>("GET", oa(`/pulls/${n}`), { auth: bearer(who) }),
          (x) =>
            x.status !== 200 ||
            !blockers(x.json).some((b) => b.rule === "unknown"),
          `pull ${n}'s mergeability check`,
        );
        eq(r.status, 200, `GET pull ${r.text}`);
        return r.json;
      };
      const owner = (p: PullView) =>
        blockers(p).find((b) => b.rule === "require_code_owner_reviews");
      const lc = (x: string) => x.toLowerCase();

      // src/ (bob), lib/ (the author, alice) and w.txt (walt, by `*`).
      const pr = await change("co1", ["src/x.txt", "lib/y.txt", "w.txt"]);
      let p = await get(pr.number, bob);
      eq(
        [p.mergeable_state, owner(p)?.reason],
        ["blocked", "code owner review required"],
        `blocked ${JSON.stringify(p.merge_blockers)}`,
      );
      for (const who of [walt, bob, alice])
        expect(
          owner(p)!.hint.includes(`@${lc(who.name)}`),
          `hint names ${who.name}: ${owner(p)!.hint}`,
        );
      await ok("POST", oa(`/pulls/${pr.number}/reviews`), {
        auth: bearer(walt),
        body: { event: "APPROVE" },
      });
      await ok("POST", oa(`/pulls/${pr.number}/reviews`), {
        auth: bearer(bob),
        body: { event: "APPROVE" },
      });
      // walt and bob approved; lib/ is owned only by the author, whose say never counts.
      p = await get(pr.number, bob);
      eq(
        [p.mergeable_state, owner(p)?.reason, owner(p)?.hint],
        [
          "blocked",
          "code owner review required",
          `approval needed from @${lc(alice.name)} (for /lib/)`,
        ],
        `author's set ${JSON.stringify(p.merge_blockers)}`,
      );
      eq(
        (
          await call("PUT", oa(`/pulls/${pr.number}/merge`), {
            auth: bearer(bob),
            body: {},
          })
        ).status,
        405,
        "bob merges",
      );
      // walt is on the bypass list: review rules, code owners included, don't hold him. The pull
      // request itself stays blocked (mergeable_state is the pull request's, as on GitHub); only
      // merge_blockers is the viewer's.
      p = await get(pr.number, walt);
      eq(
        [p.merge_blockers, p.mergeable_state],
        [[], "blocked"],
        `walt bypasses ${JSON.stringify(p.merge_blockers)}`,
      );
      const m = await call<Refused>("PUT", oa(`/pulls/${pr.number}/merge`), {
        auth: bearer(walt),
        body: {},
      });
      eq(m.status, 200, `walt merges ${m.text}`);

      // 51 owner sets: more than githost checks, so the requirement can't be met by reviews.
      await git(ow, "fetch", "-q", remote(O, alice), "main");
      await git(ow, "checkout", "-q", "-B", "main", "FETCH_HEAD");
      const pr2 = await change(
        "co2",
        Array.from({ length: 51 }, (_, i) => `many/d${i}/f.txt`),
      );
      await ok("POST", oa(`/pulls/${pr2.number}/reviews`), {
        auth: bearer(bob),
        body: { event: "APPROVE" },
      });
      p = await get(pr2.number, bob);
      eq(
        [p.mergeable_state, owner(p)?.reason],
        ["blocked", "too many code-owner sets"],
        `truncated ${JSON.stringify(p.merge_blockers)}`,
      );
      eq(
        (
          await call("PUT", oa(`/pulls/${pr2.number}/merge`), {
            auth: bearer(bob),
            body: {},
          })
        ).status,
        405,
        "fails closed",
      );

      // A CODEOWNERS past 3 MB isn't read. GitHub then requires no owner; githost fails closed
      // and says why, on the pull and in its blocker.
      await git(ow, "checkout", "-q", "-B", "main", "FETCH_HEAD");
      put(
        "CODEOWNERS",
        `${"# padding to push the file past 3 MB\n".repeat(90_000)}*  @${walt.name}\n`,
      );
      await git(ow, "commit", "-qam", "big owners");
      await git(ow, "push", "-q", remote(O, walt), "HEAD:main");
      const pr3 = await change("co3", ["src/z.txt"]);
      await ok("POST", oa(`/pulls/${pr3.number}/reviews`), {
        auth: bearer(bob),
        body: { event: "APPROVE" },
      });
      p = await get(pr3.number, bob);
      eq(
        [
          p.mergeable_state,
          owner(p)?.reason,
          p.code_owners?.file,
          p.code_owners?.error,
        ],
        ["blocked", "code owners unreadable", "CODEOWNERS", "it is over 3 MB"],
        `oversize ${JSON.stringify(p.merge_blockers)}`,
      );
      eq(
        (
          await call("PUT", oa(`/pulls/${pr3.number}/merge`), {
            auth: bearer(bob),
            body: {},
          })
        ).status,
        405,
        "an unreadable CODEOWNERS fails closed",
      );
    },
  );

  // ---- increment 3: the push side (can() reads each rule; git.ts's hook checks the pack) ----
  const push = (who: Principal, ...refspecs: string[]) =>
    git(work, "push", remote(R, who), ...refspecs).then(
      () => "ok",
      (e: Error) => String(e.message),
    );
  const tipOf = async (ref: string) =>
    (await git(work, "ls-remote", remote(R, alice), ref)).split(/\s/)[0] ?? "";
  const commitOn = async (base: string, file: string, text: string) => {
    await git(work, "checkout", "-q", "--detach", base);
    writeFileSync(join(work, file), text);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", `${file}: ${text.trim()}`);
    return git(work, "rev-parse", "HEAD");
  };

  await check(
    "protection: a bypass actor pushes directly (logged as a bypass); others, force pushes and merge commits are refused",
    async () => {
      await ok("PUT", api("/branches/main/protection"), {
        body: {
          required_pull_request_reviews: {
            required_approving_review_count: 1,
            bypass_pull_request_allowances: { users: [walt.name] },
          },
          required_linear_history: true,
          enforce_admins: true,
          required_status_checks: null,
          restrictions: null,
        },
      });
      await git(work, "fetch", "-q", remote(R, walt), "main");
      const main0 = await git(work, "rev-parse", "FETCH_HEAD");
      const ff = await commitOn(main0, "bypass.txt", "walt\n");
      const refused = await push(alice, `${ff}:refs/heads/main`);
      expect(
        refused.includes("protected: merge a pull request instead"),
        `alice: ${refused}`,
      );
      const before = await ok<LogEntry[]>("GET", `/acceptance/repos/${R}/log`);
      eq(await push(walt, `${ff}:refs/heads/main`), "ok", "walt bypasses");
      const log = await ok<LogEntry[]>("GET", `/acceptance/repos/${R}/log`);
      eq(
        log.slice(before.length),
        [
          {
            // The acceptance log names an agent by its bare name, without its owner.
            agent: walt.name.replace(/^.*\//, ""),
            ref: "refs/heads/main",
            old: main0,
            new: ff,
          },
        ],
        "acceptance log shape unchanged",
      );
      // GitHub's repository activity is the ref log's public face; its entries have no `reason`, so
      // "logged as a bypass" has nowhere to show (a gap: packages/rest/src/activity.ts activityType
      // names only merge and queue; docs/api/repositories.md says a bypass push is logged as one).
      const last = must(
        (
          await ok<
            { ref: string; actor: { login: string } | null; reason?: string }[]
          >("GET", api("/activity?per_page=1&direction=desc"))
        )[0],
        "activity entry",
      );
      eq(
        [last.actor?.login, last.ref, last.reason],
        [walt.name, "refs/heads/main", "bypass"],
        "logged as a bypass",
      );
      // A rewrite: refused as a force push, even for the bypass actor.
      const rewrite = await commitOn(main0, "other.txt", "rewrite\n");
      const forced = await push(walt, `+${rewrite}:refs/heads/main`);
      expect(
        forced.includes("force pushes are not allowed"),
        `force: ${forced}`,
      );
      // A merge commit: refused under required_linear_history.
      await git(work, "checkout", "-q", "--detach", ff);
      await git(work, "merge", "-q", "--no-ff", "-m", "merge", rewrite);
      const merged = await git(work, "rev-parse", "HEAD");
      const m = await push(walt, `${merged}:refs/heads/main`);
      expect(m.includes("merge commits are not allowed"), `merge: ${m}`);
      eq(await tipOf("refs/heads/main"), ff, "main unchanged by the refusals");
      // allow_force_pushes (linear history off): the same rewrite goes through.
      await ok("PUT", api("/branches/main/protection"), {
        body: {
          required_pull_request_reviews: {
            required_approving_review_count: 1,
            bypass_pull_request_allowances: { users: [walt.name] },
          },
          allow_force_pushes: true,
          enforce_admins: true,
          required_status_checks: null,
          restrictions: null,
        },
      });
      eq(
        await push(walt, `+${rewrite}:refs/heads/main`),
        "ok",
        "force push allowed",
      );
      // Put main back (fast-forward over the rewrite is not needed: later checks fetch main afresh).
      await restoreMain();
    },
  );

  await check(
    "protection: required_linear_history fails closed past the engine's merge-scan cap, and says why",
    async () => {
      // 10,001 new commits (protect.rs MERGES_CAP 10,000 + 1): the engine stops counting and the
      // push is refused with the cap, never let through unchecked.
      await ok("PUT", api(`/branches/${enc("lin/*")}/protection`), {
        body: {
          required_pull_request_reviews: null,
          required_status_checks: null,
          enforce_admins: true,
          restrictions: null,
          required_linear_history: true,
        },
      });
      await git(work, "fetch", "-q", remote(R, alice), "main");
      const base = await git(work, "rev-parse", "FETCH_HEAD");
      eq(
        await push(alice, `${base}:refs/heads/lin/a`),
        "ok",
        "create under the rule",
      );
      let stream = "";
      for (let i = 0; i < 10_001; i++) {
        const msg = `lin ${i}\n`;
        stream += `commit refs/heads/lin-long\ncommitter A <a@example.invalid> ${1_700_000_000 + i} +0000\ndata ${msg.length}\n${msg}${i === 0 ? `from ${base}\n` : ""}\n`;
      }
      execFileSync("git", ["fast-import", "--quiet", "--force"], {
        cwd: work,
        input: stream + "done\n",
      });
      const long = await git(work, "rev-parse", "refs/heads/lin-long");
      const refused = await push(alice, `${long}:refs/heads/lin/a`);
      expect(
        refused.includes(
          "protected: couldn't verify linear history within 10000 commits (required_linear_history)",
        ),
        `over the cap: ${refused}`,
      );
      eq(await tipOf("refs/heads/lin/a"), base, "lin/a unchanged");
      // In steps under the cap it goes through.
      eq(
        await push(alice, `${long}~5001:refs/heads/lin/a`),
        "ok",
        "5,000 commits",
      );
      eq(
        await push(alice, `${long}:refs/heads/lin/a`),
        "ok",
        "the other 5,001",
      );
      await ok("DELETE", api(`/branches/${enc("lin/*")}/protection`));
    },
  );

  await check(
    "protection: rules without a pull request: direct pushes; deletion and lock are their own settings",
    async () => {
      const body = (o: Record<string, unknown>) => ({
        required_pull_request_reviews: null,
        required_status_checks: null,
        enforce_admins: true,
        restrictions: null,
        ...o,
      });
      await ok("PUT", api(`/branches/${enc("tmp/*")}/protection`), {
        body: body({}),
      });
      await git(work, "fetch", "-q", remote(R, alice), "main");
      const base = await git(work, "rev-parse", "FETCH_HEAD");
      eq(
        await push(alice, `${base}:refs/heads/tmp/a`),
        "ok",
        "create under the rule",
      );
      const next = await commitOn(base, "tmp.txt", "a\n");
      eq(
        await push(alice, `${next}:refs/heads/tmp/a`),
        "ok",
        "direct push: no pull request required",
      );
      const del = await push(alice, ":refs/heads/tmp/a");
      expect(del.includes("deleting it is not allowed"), `delete: ${del}`);
      await ok("PUT", api(`/branches/${enc("tmp/*")}/protection`), {
        body: body({ allow_deletions: true, lock_branch: false }),
      });
      eq(await push(alice, ":refs/heads/tmp/a"), "ok", "allow_deletions");
      await ok("PUT", api(`/branches/${enc("tmp/*")}/protection`), {
        body: body({ lock_branch: true }),
      });
      const locked = await push(alice, `${base}:refs/heads/tmp/b`);
      expect(locked.includes("the branch is locked"), `locked: ${locked}`);
      eq(
        (
          await ok<Rule[]>("GET", api("/rules/branches/tmp/b"), {
            auth: bearer(rita),
          })
        ).some((x) => x.type === "update"),
        true,
        "lock listed as an update rule",
      );
      await ok("DELETE", api(`/branches/${enc("tmp/*")}/protection`));
    },
  );

  await check(
    "protection: block_creations refuses a new branch by push and by API, is listed as a creation rule, and stays until a write turns it off",
    async () => {
      const rule = (o: Record<string, unknown>) =>
        ok<Protection>("PUT", api(`/branches/${enc("cut/*")}/protection`), {
          body: {
            required_pull_request_reviews: null,
            required_status_checks: null,
            enforce_admins: true,
            restrictions: null,
            ...o,
          },
        });
      const blocks = (p: Protection) => p.block_creations.enabled;
      eq(blocks(await rule({ block_creations: true })), true, "on");
      await git(work, "fetch", "-q", remote(R, alice), "main");
      const base = await git(work, "rev-parse", "FETCH_HEAD");
      const refused = await push(alice, `${base}:refs/heads/cut/1`);
      expect(
        refused.includes("protected: creating it is not allowed"),
        `push: ${refused}`,
      );
      const made = await call("POST", `${V3}/git/refs`, {
        body: { ref: "refs/heads/cut/1", sha: base },
      });
      expect(
        made.status >= 400 && made.status < 500,
        `POST git/refs: ${made.status}`,
      );
      const listed = await ok<Rule[]>("GET", api("/rules/branches/cut/1"), {
        auth: bearer(rita),
      });
      expect(
        listed.some((x) => x.type === "creation"),
        "listed as a creation rule",
      );
      eq(blocks(await rule({})), true, "a write that doesn't name it keeps it");
      eq(blocks(await rule({ block_creations: false })), false, "off");
      eq(await push(alice, `${base}:refs/heads/cut/1`), "ok", "made now");
      // Asking to create a branch that's there moves nothing, whatever its rule says of new ones.
      const next = await commitOn(base, "cut.txt", "a\n");
      eq(await push(alice, `${next}:refs/heads/cut-src`), "ok", "a commit");
      const over = await call("POST", `${V3}/git/refs`, {
        body: { ref: "refs/heads/cut/1", sha: next },
      });
      eq(over.status, 422, `create over a branch: ${over.text}`);
      eq(
        (await ok<{ commit: { sha: string } }>("GET", `${V3}/branches/cut/1`))
          .commit.sha,
        base,
        "cut/1 stays",
      );
      await ok("DELETE", api(`/branches/${enc("cut/*")}/protection`));
    },
  );

  await check(
    "protection: auto-merge: enabled while a required check fails, it merges as the enabler once the check passes; on a clean pull it merges at once; off when disabled or closed",
    async () => {
      // GitHub keeps auto-merge off until the repository allows it.
      await ok("PATCH", api(""), { body: { allow_auto_merge: true } });
      await ok("PUT", api("/branches/main/protection"), {
        body: {
          required_pull_request_reviews: null,
          required_status_checks: { strict: false, contexts: ["gate/am"] },
          enforce_admins: true,
          restrictions: null,
        },
      });
      const AM = (n: number) => `${V3}/pulls/${n}/auto-merge`;
      const pullV3 = (n: number) =>
        ok<PullView>("GET", `${V3}/pulls/${n}`, { auth: bearer(rita) });
      const merged = (n: number, what: string) =>
        t.until(
          () => pullV3(n),
          (p) => p.merged === true,
          what,
        );
      const events = async (n: number) =>
        (
          await ok<TimelineEvent[]>(
            "GET",
            api(`/issues/${n}/timeline?per_page=100`),
            { auth: bearer(rita) },
          )
        ).map((e) => e.event);

      const pr = await branchPr("am1", "am1.txt");
      await status(walt, pr.head.sha, "gate/am", "failure");
      eq(
        (await call("PUT", AM(pr.number), { auth: bearer(rita), body: {} }))
          .status,
        403,
        "a reader enables auto-merge",
      );
      const on = await ok<PullView>("PUT", AM(pr.number), {
        auth: bearer(walt),
        body: { merge_method: "squash" },
      });
      eq(
        [
          on.auto_merge?.enabled_by?.login,
          on.auto_merge?.merge_method,
          on.merged,
        ],
        [walt.name, "squash", false],
        `enabled ${JSON.stringify(on.auto_merge)}`,
      );
      eq(
        (await pullV3(pr.number)).merged,
        false,
        "waits while the required check fails",
      );
      await status(walt, pr.head.sha, "gate/am", "success");
      const done = await merged(pr.number, "auto-merged when the check passed");
      eq(
        [done.merged_by?.login, done.auto_merge],
        [walt.name, null],
        "merged by the enabler, auto_merge cleared",
      );
      const ev = await events(pr.number);
      expect(
        ev.indexOf("auto_merge_enabled") >= 0 &&
          ev.indexOf("auto_merge_enabled") < ev.indexOf("merged"),
        `timeline ${ev.join(",")}`,
      );
      type FeedEvent = {
        type: string;
        actor: { login: string; id: number };
        payload: { action: string; number: number };
      };
      const isClosed = (e: FeedEvent) =>
        e.type === "PullRequestEvent" &&
        e.payload.action === "closed" &&
        e.payload.number === pr.number;
      // The feed is written after the merge, so the closed event can trail it a moment.
      let feed: FeedEvent[] = [];
      for (let i = 0; i < 40; i++) {
        feed = await ok<FeedEvent[]>("GET", api("/events?per_page=100"), {
          auth: bearer(rita),
        });
        if (feed.some(isClosed)) break;
        await new Promise((res) => setTimeout(res, 250));
      }
      // The feed (GET /api/events) names the enabling in its own type.
      const own = await ok<{
        events: { type: string; payload: { number: number } }[];
      }>("GET", `/api/events?repo=acceptance/${R}&limit=100`, {
        auth: bearer(rita),
      });
      expect(
        own.events.some(
          (e) =>
            e.type === "merge.auto_merge_enabled" &&
            e.payload.number === pr.number,
        ),
        "merge.auto_merge_enabled event",
      );
      // The consumer merges as the enabler, by its stored account id (Actor.id), not only its login.
      const waltId = (
        await ok<{ id: number }>("GET", "/api/v3/user", { auth: bearer(walt) })
      ).id;
      const closedBy = feed.find(isClosed);
      eq(
        [closedBy?.actor.login, closedBy?.actor.id],
        [walt.name, waltId],
        `auto-merge's closed event carries the enabler's id ${JSON.stringify(closedBy)}`,
      );

      // Already clean: enabling queues it the same way, and it merges without another call.
      const pr2 = await branchPr("am2", "am2.txt");
      await status(walt, pr2.head.sha, "gate/am", "success");
      await ok("PUT", AM(pr2.number), { auth: bearer(walt), body: {} });
      eq(
        (await merged(pr2.number, "clean pull auto-merged")).merged_by?.login,
        walt.name,
        "clean: merged by the enabler",
      );

      // Disabled by the author: a later passing check merges nothing.
      const pr3 = await branchPr("am3", "am3.txt");
      await status(walt, pr3.head.sha, "gate/am", "failure");
      await ok("PUT", AM(pr3.number), { auth: bearer(walt), body: {} });
      eq(
        (await call("DELETE", AM(pr3.number), { auth: bearer(alice) })).status,
        204,
        "the author disables it",
      );
      eq((await pullV3(pr3.number)).auto_merge, null, "off");
      // Whether the passing check starts a merge is decided in the status's own transaction
      // (headChecksChanged, autoMergeDue), from the pull's auto_merge: off, nothing is started.
      await status(walt, pr3.head.sha, "gate/am", "success");
      const after3 = await pullV3(pr3.number);
      eq(
        [after3.merged, after3.auto_merge],
        [false, null],
        "disabled: not merged, and nothing waits to merge it",
      );
      const tl3 = await events(pr3.number);
      const refused = (
        await ok<{ events: { type: string; payload: unknown }[] }>(
          "GET",
          `/api/events?repo=acceptance/${R}&limit=100`,
          { auth: bearer(rita) },
        )
      ).events.filter((e) => e.type === "merge.auto_merge_refused");
      expect(
        tl3.includes("auto_merge_disabled"),
        `auto_merge_disabled on the timeline ${JSON.stringify(tl3)}; refusals ${JSON.stringify(refused).slice(0, 600)}`,
      );

      // Closing turns it off.
      const pr4 = await branchPr("am4", "am4.txt");
      await status(walt, pr4.head.sha, "gate/am", "failure");
      await ok("PUT", AM(pr4.number), { auth: bearer(walt), body: {} });
      await ok("PATCH", api(`/pulls/${pr4.number}`), {
        auth: bearer(alice),
        body: { state: "closed" },
      });
      eq((await pullV3(pr4.number)).auto_merge, null, "closed: off");
      expect(
        (await events(pr4.number)).includes("auto_merge_disabled"),
        "closing records auto_merge_disabled",
      );
      await ok("PATCH", api(`/pulls/${pr3.number}`), {
        auth: bearer(alice),
        body: { state: "closed" },
      });

      // A revoked enabler acts as nobody (authorizeAs): the check passes, nothing merges, and
      // auto-merge turns off with a reason.
      const ann = await mk("amrev");
      await grant(ann);
      const pr5 = await branchPr("am5", "am5.txt");
      await status(walt, pr5.head.sha, "gate/am", "failure");
      await ok("PUT", AM(pr5.number), { auth: bearer(ann), body: {} });
      eq(
        (
          await call(
            "DELETE",
            api(`/collaborators/${encodeURIComponent(ann.name)}`),
          )
        ).status,
        204,
        "revoke the enabler's access",
      );
      await status(walt, pr5.head.sha, "gate/am", "success");
      const off = await t.until(
        () => pullV3(pr5.number),
        (p) => p.auto_merge === null,
        "revoked enabler's auto-merge off",
      );
      eq(off.merged, false, "a revoked enabler's auto-merge doesn't merge");
      const tl = await ok<TimelineEvent[]>(
        "GET",
        api(`/issues/${pr5.number}/timeline?per_page=100`),
        { auth: bearer(rita) },
      );
      await ok("PATCH", api(`/pulls/${pr5.number}`), {
        auth: bearer(alice),
        body: { state: "closed" },
      });

      await restoreMain();
      // Asserted last so main's rule is restored for the checks after it, whatever this says.
      expect(
        tl.some((e) => e.event === "auto_merge_disabled"),
        `auto_merge_disabled ${JSON.stringify(tl.map((e) => e.event))}`,
      );
    },
  );

  await check(
    "protection: auto-merge past the first 20 waiting: a rule change reconsiders every one, a page at a time, and the 21st merges once ready",
    async () => {
      const AM = (n: number) => `${V3}/pulls/${n}/auto-merge`;
      const pullV3 = (n: number) =>
        ok<PullView>("GET", `${V3}/pulls/${n}`, { auth: bearer(rita) });
      const protect = (context: string) =>
        ok("PUT", api("/branches/main/protection"), {
          body: {
            required_pull_request_reviews: null,
            required_status_checks: { strict: false, contexts: [context] },
            enforce_admins: true,
            restrictions: null,
          },
        });
      // Every one waits on gate/x, which nobody reports. On gate/y, the first 20 fail and the 21st
      // passes: when the rule asks for gate/y instead, only the 21st is ready, past the first page.
      await protect("gate/x");
      const prs: PullView[] = [];
      for (let i = 0; i < 21; i++) {
        const pr = await branchPr(`amp${i}`, `amp${i}.txt`);
        await status(
          walt,
          pr.head.sha,
          "gate/y",
          i < 20 ? "failure" : "success",
        );
        await ok("PUT", AM(pr.number), { auth: bearer(walt), body: {} });
        prs.push(pr);
      }
      const [first] = prs;
      const last = prs[20];
      if (first === undefined || last === undefined)
        throw new Error("21 pulls");
      eq((await pullV3(last.number)).merged, false, "the 21st waits on gate/x");
      await protect("gate/y");
      const done = await t.until(
        () => pullV3(last.number),
        (p) => p.merged === true,
        "the 21st auto-merged after the rule change",
      );
      eq(done.merged_by?.login, walt.name, "merged by the enabler");
      eq((await pullV3(first.number)).merged, false, "the first still waits");
      for (const pr of prs.slice(0, 20))
        await ok("PATCH", api(`/pulls/${pr.number}`), {
          auth: bearer(alice),
          body: { state: "closed" },
        });
      await restoreMain();
    },
  );

  await check(
    "pulls: GET …/files?hl=1 on /api/v3 stays GitHub's (no hl tokens)",
    async () => {
      // Retired: ?hl=1's tokens were /api only (docs/api/pulls.md) and the system serves no /api
      // pull routes; only what survives under GitHub's shape is kept.
      const pr = await branchPr("hl1", "hl1.js");
      expect(
        (
          await ok<PullFile[]>("GET", `${V3}/pulls/${pr.number}/files?hl=1`, {
            auth: bearer(rita),
          })
        ).every((x) => !("hl" in x)),
        "v3: no hl",
      );
      await ok("PATCH", api(`/pulls/${pr.number}`), {
        auth: bearer(alice),
        body: { state: "closed" },
      });
    },
  );

  await check(
    "pulls: a 120-file pull request's files page in the engine: 100 then 20, Link to the next page, sizes from the engine's sums",
    async () => {
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "checkout", "-q", "-B", "many", "FETCH_HEAD");
      for (let i = 0; i < 120; i++)
        writeFileSync(
          join(work, `many-${String(i).padStart(3, "0")}.txt`),
          `${i}\n`,
        );
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "120 files");
      await git(work, "push", "-q", remote(R, alice), "many");
      const pr = await ok<PullView>("POST", api("/pulls"), {
        auth: bearer(alice),
        body: { title: "Many files", head: "many", base: "main" },
      });
      const r1 = await call<PullFile[]>(
        "GET",
        api(`/pulls/${pr.number}/files?per_page=100`),
        { auth: bearer(rita) },
      );
      eq(
        [
          r1.status,
          r1.json.length,
          r1.json[0]?.filename,
          r1.json[99]?.filename,
        ],
        [200, 100, "many-000.txt", "many-099.txt"],
        "page 1",
      );
      budget(r1, "GET pull files page 1");
      expect(
        /[?&]page=2[^>]*>; rel="next"/.test(r1.headers.get("link") ?? ""),
        `link ${r1.headers.get("link")}`,
      );
      const r2 = await ok<PullFile[]>(
        "GET",
        api(`/pulls/${pr.number}/files?per_page=100&page=2`),
        { auth: bearer(rita) },
      );
      eq([r2.length, r2[19]?.filename], [20, "many-119.txt"], "page 2");
      eq(
        (
          await ok<PullFile[]>(
            "GET",
            api(`/pulls/${pr.number}/files?per_page=100&page=3`),
            { auth: bearer(rita) },
          )
        ).length,
        0,
        "past the end",
      );
      // The sizes are null until githost has counted them, a moment after the pull opens (docs/api/pulls.md).
      const p = await t.until(
        () =>
          ok<{
            changed_files: number | null;
            additions: number | null;
            deletions: number | null;
          }>("GET", `${V3}/pulls/${pr.number}`, { auth: bearer(rita) }),
        (x) => x.changed_files !== null,
        "the 120-file pull's sizes",
      );
      eq(
        [p.changed_files, p.additions, p.deletions],
        [120, 120, 0],
        "sizes from the engine's sums",
      );
      await ok("PATCH", api(`/pulls/${pr.number}`), {
        auth: bearer(alice),
        body: { state: "closed" },
      });
      await git(work, "checkout", "-q", "--detach");
    },
  );
}
