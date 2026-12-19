// The merge aspect: the gate as a pure function, code owners' resolution, and over real DO SQL the
// compute (coalesced, the engine's answer recorded, a throw recording nothing) and auto-merge.
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { describe, expect, it } from "vitest";
import type { CodeOwners } from "@githost/engine/contract";
import * as CiOps from "../src/ci/ci-ops.ts";
import * as MergeActor from "../src/merge/merge-actor.ts";
import { evaluate } from "../src/merge/merge-gate.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as MergeOwners from "../src/merge/merge-owners.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import type * as Merge from "../src/merge/merge.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as Overlap from "../src/overlap/overlap.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as ReplicationTranslate from "../src/replication/replication-translate.ts";
import { NONE_ADDED } from "../src/replication/replication-translate.ts";
import { JOB_ID } from "@githost/directory/read";
import type * as Reviews from "../src/tenant/reviews/reviews.ts";
import * as PullsChecks from "../src/pulls/pulls-checks.ts";
import * as Rules from "./fixtures/rules.ts";
import * as Protection from "../src/protection/protection.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import {
  ALL_WRITE,
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  eventTypes,
  queued,
  thrown,
  onBranches,
  withCollab,
} from "./fixtures/collab-world.ts";
import {
  engineAnswering,
  noEngine,
  type EngineCall,
} from "./fixtures/engine-fake.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);

const clean: Merge.MethodState = {
  state: "clean",
  reason: null,
  conflicts: [],
  conflictCount: 0,
};
const methods: Merge.Methods = { merge: clean, squash: clean, rebase: clean };

const base = {
  number: 2,
  protection: null,
  pull: {
    author: AGENT,
    authorCountsAs: null,
    runPeople: [],
    baseRef: "main",
    head: B,
    revision: 1,
    draft: false,
  },
  tip: A,
  verdicts: [],
  verdictsCut: false,
  pusher: { accountId: AGENT, countsAs: null, runPeople: [] },
  checks: [],
  unresolvedThreads: 0,
  check: { head: B, tip: A, methods, owners: null, at: T0 },
  who: { acting: null, bypass: false, reviewers: ALL_WRITE },
} satisfies Parameters<typeof evaluate>[0];

const approved = (authorId: number, authorOwnerId: number | null = null) => ({
  authorId,
  authorOwnerId,
  authorChain: [] as number[],
  countsAs: null as Reach.CountsAs | null,
  state: "APPROVED",
  revision: 1,
  teams: [] as number[],
});

const never = (): never => {
  throw new Error("the migrated rule has reviews");
};

const protectedBy = (rule: Protection.Rule) => ({
  pattern: "refs/heads/main",
  rule,
});

describe("merge: the gate", () => {
  it("passes an unprotected, mergeable pull and waits while mergeability is unknown", () => {
    expect(evaluate(base).mergeableState).toBe("clean");
    const unknown = evaluate({ ...base, check: undefined });
    expect(unknown.mergeableState).toBe("unknown");
    expect(unknown.checked).toBe(false);
  });

  it("reads a refusal, a method left out, or a missing base as unknown, and blocks", () => {
    const unavailable: Merge.MethodState = {
      state: "unavailable",
      reason: "the merge base is too far",
      conflicts: [],
      conflictCount: 0,
    };
    const refused = evaluate({
      ...base,
      check: {
        ...base.check,
        methods: {
          merge: unavailable,
          squash: unavailable,
          rebase: unavailable,
        },
      },
    });
    expect(refused.checked).toBe(false);
    expect(refused.mergeableState).toBe("unknown");
    expect(refused.blockers.map((b) => [b.rule, b.hint])).toEqual([
      [
        "unknown",
        "githost can't work out whether this merges: the merge base is too far",
      ],
    ]);
    const noBase = evaluate({ ...base, tip: null });
    expect(noBase.blockers.map((b) => b.reason)).toEqual(["no base branch"]);
    // An unknown merge blocks even a bypasser, and strict never passes on it.
    const strict = evaluate({
      ...base,
      check: undefined,
      protection: protectedBy({
        ...Protection.MIGRATED,
        reviews: null,
        checks: { strict: true, contexts: [], runner: [] },
      }),
      who: {
        acting: acting(OWNER, "admin"),
        bypass: true,
        reviewers: ALL_WRITE,
      },
    });
    expect(strict.blockers.map((b) => b.rule)).toEqual(["unknown"]);
    // Behind in commits, and not in code: the base gained only issues and comments.
    const upToDate = {
      ...base,
      protection: protectedBy({
        ...Protection.MIGRATED,
        reviews: null,
        checks: { strict: true, contexts: [], runner: [] },
      }),
    };
    expect(evaluate(upToDate).mergeableState).toBe("behind");
    expect(evaluate({ ...upToDate, hasTipCode: true }).mergeableState).toBe(
      "clean",
    );
  });

  it("counts neither the author's approval nor its agent's", () => {
    const g = evaluate({
      ...base,
      protection: protectedBy(Protection.MIGRATED),
      pull: { ...base.pull, author: OWNER },
      verdicts: [approved(OWNER), approved(AGENT, OWNER)],
      who: {
        acting: acting(OWNER, "admin"),
        bypass: false,
        reviewers: ALL_WRITE,
      },
    });
    expect(g.approvals).toEqual([]);
    expect(g.blockers.map((b) => [b.rule, b.reason, b.scope])).toEqual([
      ["required_pull_request_reviews", "approval required", "pull"],
    ]);
    expect(g.mergeableState).toBe("blocked");
  });

  it("lets the author merge once someone else has approved", () => {
    const g = evaluate({
      ...base,
      protection: protectedBy(Protection.MIGRATED),
      pull: { ...base.pull, author: OWNER },
      verdicts: [approved(OTHER)],
      who: {
        acting: acting(OWNER, "write"),
        bypass: false,
        reviewers: ALL_WRITE,
      },
    });
    expect(g.approvals).toEqual([OTHER]);
    expect(g.blockers).toEqual([]);
  });

  describe("counts an agent nobody gave a role as the agent above it that was given one", () => {
    const LEAD = 2 ** 40 + 1;
    const WORKER = LEAD + 1;
    const SIBLING = LEAD + 2;
    const lead: Reach.CountsAs = { accountId: LEAD, login: "ines/lead" };
    const rule = (
      over: Partial<NonNullable<Protection.Rule["reviews"]>> = {},
    ) =>
      protectedBy({
        ...Protection.MIGRATED,
        reviews: {
          ...(Protection.MIGRATED.reviews ?? never()),
          ...over,
        },
      });
    const by = (
      authorId: number,
      chain: number[],
      countsAs: Reach.CountsAs | null,
    ) => ({ ...approved(authorId, OWNER), authorChain: chain, countsAs });
    const sibling = by(SIBLING, [LEAD, OWNER], lead);
    const gate = (
      author: number,
      authorCountsAs: Reach.CountsAs | null,
      verdicts: ReturnType<typeof by>[],
      more: Partial<Parameters<typeof evaluate>[0]> = {},
    ): Merge.Gate =>
      evaluate({
        ...base,
        protection: rule(),
        pull: { ...base.pull, author, authorCountsAs },
        verdicts,
        ...more,
      });
    const hint = (g: Merge.Gate): string | undefined =>
      g.blockers.find((b) => b.rule === "required_pull_request_reviews")?.hint;

    it("takes no approval from the same maker's agents, nor from the maker, and says whose it counts as", () => {
      for (const verdict of [sibling, by(LEAD, [OWNER], null)]) {
        const g = gate(WORKER, lead, [verdict]);
        expect(g.approvals).toEqual([]);
        expect(hint(g)).toBe(
          "main is protected: it needs 1 more approving review of head bbbbbbbb from someone with write access" +
            ". 1 approval counts as ines/lead's, and so does the pull request: an agent given a role of its own here counts as itself",
        );
      }
    });

    it("takes the person's, another lead's, and that of an agent given its own role, its maker's pull request included", () => {
      const own = by(SIBLING, [LEAD, OWNER], null);
      expect(gate(WORKER, lead, [approved(OWNER)]).approvals).toEqual([OWNER]);
      expect(
        gate(WORKER, lead, [by(LEAD + 9, [OWNER], null)]).approvals,
      ).toEqual([LEAD + 9]);
      expect(gate(WORKER, lead, [own]).approvals).toEqual([SIBLING]);
      expect(gate(LEAD, null, [own]).approvals).toEqual([SIBLING]);
      expect(gate(LEAD, null, [sibling]).approvals).toEqual([]);
      // A person's agents never approve for them, whatever role they're given.
      expect(gate(OWNER, null, [own]).approvals).toEqual([]);
    });

    it("says an approval by an agent acting for the author doesn't count", () => {
      const own = by(SIBLING, [LEAD, OWNER], null);
      expect(hint(gate(OWNER, null, [own, approved(WORKER, OWNER)]))).toBe(
        "main is protected: it needs 1 more approving review of head bbbbbbbb from someone with write access" +
          ". 2 approvals are by agents acting for the author, which don't count",
      );
    });

    it("counts approvals that count as one once", () => {
      const g = gate(OTHER, null, [sibling, by(WORKER, [LEAD, OWNER], lead)], {
        protection: rule({ count: 2 }),
      });
      expect(g.approvals).toHaveLength(1);
      expect(hint(g)).toContain(
        ". 2 approvals count as ines/lead's, so as one: an agent given",
      );
    });

    it("holds the last pusher to it", () => {
      const pushed = {
        protection: rule({ lastPush: true }),
        pusher: { accountId: WORKER, countsAs: lead, runPeople: [] },
      };
      const g = gate(OTHER, null, [sibling], pushed);
      expect(g.approvals).toEqual([]);
      expect(hint(g)).toContain(
        "1 approval counts as ines/lead's, and so does its last push",
      );
      // The author's own push is the author's side, even where it counts as itself by then.
      expect(
        gate(WORKER, lead, [approved(OWNER)], {
          ...pushed,
          pusher: { accountId: WORKER, countsAs: null, runPeople: [] },
        }).approvals,
      ).toEqual([OWNER]);
    });
  });

  describe("what a workflow run wrote", () => {
    // P pushed the commit the run is for, and Q ran it again: the pull request a job opened, or a
    // head it pushed, counts as each of theirs.
    const P = PERSON;
    const Q = OTHER;
    const reviews = (over: Partial<Protection.Reviews> = {}) =>
      protectedBy({
        ...Protection.MIGRATED,
        reviews: {
          count: 1,
          dismissStale: false,
          lastPush: false,
          codeOwners: false,
          ...over,
        },
      });
    const opened = {
      ...base.pull,
      author: JOB_ID,
      runPeople: [P, Q],
    };

    it("takes no approval from P, Q, or an agent either owns, and takes anyone else's", () => {
      const g = evaluate({
        ...base,
        protection: reviews(),
        pull: opened,
        verdicts: [approved(P), approved(Q), approved(AGENT, P)],
      });
      expect(g.approvals).toEqual([]);
      expect(g.mergeableState).toBe("blocked");
      expect(
        g.blockers.find((b) => b.rule === "required_pull_request_reviews")
          ?.hint,
      ).toContain(
        "other than the people the workflow run that opened it acts for",
      );
      // They're named there, not as agents acting for the author (rev-git).
      expect(
        g.blockers.find((b) => b.rule === "required_pull_request_reviews")
          ?.hint,
      ).not.toContain("acting for the author");
      expect(
        evaluate({
          ...base,
          protection: reviews(),
          pull: opened,
          verdicts: [approved(P), approved(OWNER)],
        }).approvals,
      ).toEqual([OWNER]);
    });

    it("holds P and Q as the last pusher when a job pushed someone else's head", () => {
      const pushed = {
        ...base,
        protection: reviews({ lastPush: true }),
        pull: { ...base.pull, author: OWNER },
        pusher: { accountId: null, countsAs: null, runPeople: [P, Q] },
      };
      expect(
        evaluate({ ...pushed, verdicts: [approved(P), approved(Q)] }).approvals,
      ).toEqual([]);
      expect(
        evaluate({ ...pushed, verdicts: [approved(P), approved(AGENT)] })
          .approvals,
      ).toEqual([AGENT]);
      // Without the last push held to it, the job's push takes nobody out.
      expect(
        evaluate({
          ...pushed,
          protection: reviews(),
          verdicts: [approved(P)],
        }).approvals,
      ).toEqual([P]);
    });
  });

  it("blocks rather than weigh part of the verdicts when more reviewers reviewed than it reads", () => {
    const rule = protectedBy(Protection.MIGRATED);
    const g = evaluate({
      ...base,
      protection: rule,
      verdicts: [approved(OTHER)],
      verdictsCut: true,
    });
    expect(g.blockers.map((b) => [b.rule, b.reason])).toEqual([
      ["required_pull_request_reviews", "too many reviews"],
    ]);
    expect(g.mergeableState).toBe("blocked");
  });

  it("is clean with another's approval of the current head, and stale approvals don't count", () => {
    const rule = protectedBy(Protection.MIGRATED);
    expect(
      evaluate({ ...base, protection: rule, verdicts: [approved(OTHER)] })
        .mergeableState,
    ).toBe("clean");
    const stale = evaluate({
      ...base,
      protection: rule,
      pull: { ...base.pull, revision: 2 },
      verdicts: [approved(OTHER)],
    });
    expect(stale.approvals).toEqual([]);
  });

  it("holds code owners as pending until resolved, then meets a set by an owner's or a team's approval", () => {
    const rule = protectedBy({
      ...Protection.MIGRATED,
      reviews: {
        count: 1,
        dismissStale: true,
        lastPush: false,
        codeOwners: true,
      },
    });
    const pending = evaluate({
      ...base,
      protection: rule,
      verdicts: [approved(OTHER)],
    });
    expect(pending.blockers.map((b) => b.reason)).toEqual([
      "code owners pending",
    ]);
    const owners: Merge.Owners = {
      file: ".github/CODEOWNERS",
      sets: [
        {
          pattern: "/src/",
          names: ["@acme/core"],
          accounts: [],
          teams: [7],
          unresolved: [],
          paths: 3,
          sample: [],
        },
      ],
      truncated: false,
      error: null,
      unowned: 0,
      unownedSample: [],
    };
    const check = { ...base.check, owners };
    const unmet = evaluate({
      ...base,
      protection: rule,
      check,
      verdicts: [approved(OTHER)],
    });
    expect(unmet.blockers.map((b) => b.reason)).toEqual([
      "code owner review required",
    ]);
    expect(unmet.blockers[0]?.hint).toBe(
      "approval needed from @acme/core (for /src/)",
    );
    const met = evaluate({
      ...base,
      protection: rule,
      check,
      verdicts: [{ ...approved(OTHER), teams: [7] }],
    });
    expect(met.blockers).toEqual([]);
  });

  it("blocks on a failing or missing required check, which a listed bypasser can't skip and an admin skips only when admins aren't enforced", () => {
    const rule = protectedBy({
      ...Protection.MIGRATED,
      reviews: null,
      checks: { strict: false, contexts: ["ci/test"], runner: [] },
    });
    const missing = evaluate({ ...base, protection: rule });
    expect(missing.blockers.map((b) => b.reason)).toEqual(["checks pending"]);
    const failing = evaluate({
      ...base,
      protection: rule,
      checks: [{ context: "ci/test", state: "failure" }],
      who: {
        acting: acting(OTHER, "write"),
        bypass: true,
        reviewers: ALL_WRITE,
      },
    });
    expect(failing.blockers.map((b) => b.reason)).toEqual(["checks failing"]);
    expect(failing.bypassed).toEqual([]);
    const enforced = evaluate({
      ...base,
      protection: rule,
      checks: [{ context: "ci/test", state: "failure" }],
      who: {
        acting: acting(OWNER, "admin"),
        bypass: false,
        reviewers: ALL_WRITE,
      },
    });
    expect(enforced.blockers.map((b) => b.rule)).toEqual([
      "required_status_checks",
    ]);
    const laxRule = { ...rule, rule: { ...rule.rule, enforceAdmins: false } };
    // can() decides bypass: an admin it didn't let through skips nothing.
    const notLetThrough = evaluate({
      ...base,
      protection: laxRule,
      checks: [{ context: "ci/test", state: "failure" }],
      who: {
        acting: acting(OWNER, "admin"),
        bypass: false,
        reviewers: ALL_WRITE,
      },
    });
    expect(notLetThrough.bypassed).toEqual([]);
    const lax = evaluate({
      ...base,
      protection: laxRule,
      checks: [{ context: "ci/test", state: "failure" }],
      who: {
        acting: acting(OWNER, "admin"),
        bypass: true,
        reviewers: ALL_WRITE,
      },
    });
    expect(lax.blockers).toEqual([]);
    expect(lax.bypassed.map((b) => b.rule)).toEqual(["required_status_checks"]);
    const passing = evaluate({
      ...base,
      protection: rule,
      checks: [
        { context: "ci/test", state: "success" },
        { context: "lint", state: "failure" },
      ],
    });
    expect(passing.blockers).toEqual([]);
    expect(passing.mergeableState).toBe("unstable");
  });

  it("counts only githost's runner for a context the rule wants it to produce: a report blocks as its source", () => {
    const rule = protectedBy({
      ...Protection.MIGRATED,
      reviews: null,
      checks: { strict: false, contexts: ["ci/test"], runner: ["ci/test"] },
    });
    const reported = evaluate({
      ...base,
      protection: rule,
      checks: [{ context: "ci/test", state: "reported" }],
    });
    expect(reported.blockers.map((b) => b.rule)).toEqual([
      "required_check_source",
    ]);
    expect(reported.mergeableState).toBe("blocked");
    // Its hint names the context and whoever reported it, when that's known.
    const named = evaluate({
      ...base,
      protection: rule,
      checks: [
        { context: "ci/test", state: "reported", reportedBy: "mallory" },
      ],
    });
    expect(named.blockers[0]?.hint).toContain("ci/test (reported by mallory)");
    const ran = evaluate({
      ...base,
      protection: rule,
      checks: [{ context: "ci/test", state: "success" }],
    });
    expect(ran.blockers).toEqual([]);
  });

  it("lets a listed bypasser skip the reviews but never a conflict", () => {
    const conflict: Merge.MethodState = {
      state: "conflict",
      reason: null,
      conflicts: ["a.txt"],
      conflictCount: 1,
    };
    const g = evaluate({
      ...base,
      protection: protectedBy(Protection.MIGRATED),
      check: { ...base.check, methods: { ...methods, merge: conflict } },
      who: {
        acting: acting(OTHER, "write"),
        bypass: true,
        reviewers: ALL_WRITE,
      },
    });
    expect(g.bypassed.map((b) => b.rule)).toEqual([
      "required_pull_request_reviews",
    ]);
    expect(g.blockers.map((b) => b.rule)).toEqual(["conflict"]);
    expect(g.mergeableState).toBe("dirty");
  });

  // Each holds an otherwise mergeable pull by itself, and lets it go once it's met.
  const bare = {
    ...Protection.MIGRATED,
    reviews: null,
    checks: null,
    conversationResolution: false,
    mergeQueue: null,
  } satisfies Protection.Rule;
  const reasons = (
    input: Partial<Parameters<typeof evaluate>[0]>,
    rule: Partial<Protection.Rule>,
  ) =>
    evaluate({
      ...base,
      ...input,
      protection: protectedBy({ ...bare, ...rule }),
    }).blockers.map((b) => b.reason);

  it("blocks on requested changes, even with the approvals the rule asks for", () => {
    const rule = {
      reviews: {
        ...(Protection.MIGRATED.reviews ?? never()),
        count: 1,
      },
    };
    expect(reasons({ verdicts: [approved(OTHER)] }, rule)).toEqual([]);
    expect(
      reasons(
        {
          verdicts: [
            approved(OTHER),
            { ...approved(OWNER), state: "CHANGES_REQUESTED" },
          ],
        },
        rule,
      ),
    ).toEqual(["changes requested"]);
  });

  it("blocks on unresolved conversations where the rule wants them resolved", () => {
    const rule = { conversationResolution: true };
    expect(reasons({ unresolvedThreads: 0 }, rule)).toEqual([]);
    expect(reasons({ unresolvedThreads: 1 }, rule)).toEqual([
      "conversations unresolved",
    ]);
    expect(reasons({ unresolvedThreads: 1 }, {})).toEqual([]);
  });

  it("blocks a head behind its base where the rule is strict, and not one that contains it", () => {
    const strict = { checks: { strict: true, contexts: [], runner: [] } };
    const ahead: Merge.MethodState = { ...clean, state: "fast-forward" };
    expect(reasons({}, strict)).toEqual(["behind"]);
    expect(
      reasons({}, { checks: { ...strict.checks, strict: false } }),
    ).toEqual([]);
    expect(
      reasons(
        { check: { ...base.check, methods: { ...methods, merge: ahead } } },
        strict,
      ),
    ).toEqual([]);
  });

  it("merges nobody's pull past the base's merge queue, and still calls it clean", () => {
    const gate = evaluate({
      ...base,
      protection: protectedBy({
        ...bare,
        mergeQueue: {
          timeout: 60,
          grouping: "ALLGREEN",
          maxBuild: 5,
          maxMerge: 5,
          minMerge: 1,
          minWait: 0,
          method: "MERGE",
        },
      }),
      who: {
        acting: acting(OTHER, "write"),
        bypass: false,
        reviewers: ALL_WRITE,
      },
    });
    expect(gate.blockers.map((b) => b.rule)).toEqual(["merge_queue"]);
    expect(gate.mergeableState).toBe("clean");
  });
});

describe("merge: code owners' resolution", () => {
  const owners = (names: string[]): CodeOwners => ({
    file: ".github/CODEOWNERS",
    sets: [{ pattern: "*", owners: names, paths: 2 }],
    paths: 2,
    truncated: false,
  });

  it("looks up names without @, leaves emails, and asks the org's teams for what isn't an agent", () => {
    const o = owners(["@Ada", "@acme/web", "@acme/bot", "ops@acme.example"]);
    const names = MergeOwners.namesToResolve(o);
    expect(names).toEqual(["ada", "acme/web", "acme/bot"]);
    const found = {
      owner: { login: "Acme", organization: true },
      ids: new Map([
        ["ada", 11],
        ["acme/bot", 12],
      ]),
    };
    expect(MergeOwners.teamSlugs(names ?? [], found)).toEqual(["web"]);
    const resolved = MergeOwners.resolveOwners(o, found, [
      { slug: "web", teamId: 7 },
    ]);
    expect(resolved.sets).toEqual([
      {
        pattern: "*",
        names: ["@Ada", "@acme/web", "@acme/bot", "ops@acme.example"],
        accounts: [11, 12],
        teams: [7],
        unresolved: ["ops@acme.example"],
        paths: 2,
        sample: [],
      },
    ]);
  });

  it("reads the engine's names, already without @ and lowercased, as CODEOWNERS' own", () => {
    // crates/engine/src/owners.rs drops the `@` and lowercases: what merge/compute is given.
    const o = owners(["ada", "acme/web"]);
    expect(MergeOwners.namesToResolve(o)).toEqual(["ada", "acme/web"]);
    const resolved = MergeOwners.resolveOwners(
      o,
      {
        owner: { login: "Acme", organization: true },
        ids: new Map([["ada", 11]]),
      },
      [{ slug: "web", teamId: 7 }],
    );
    expect(
      resolved.sets.map((x) => [x.accounts, x.teams, x.unresolved]),
    ).toEqual([[[11], [7], []]]);
  });

  it("never asks a person's repository for teams, and refuses more than 100 names", () => {
    const found = {
      owner: { login: "ada", organization: false },
      ids: new Map<string, number>(),
    };
    expect(MergeOwners.teamSlugs(["ada/web"], found)).toEqual([]);
    const many = owners(
      Array.from({ length: 101 }, (_, i) => "@p" + String(i)),
    );
    expect(MergeOwners.namesToResolve(many)).toBeNull();
    expect(MergeOwners.unresolvable(many).error).toMatch(/can't be resolved/);
  });
});

/** The pull every ops test merges: head B onto main at A. */
function openPull(access: Repo.ContextAccess): number {
  access.context.sql.exec(
    "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
    A,
  );
  return PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Wrap the header",
        head: { ref: "feature", oid: B, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
}

function withEngine(
  access: Repo.ContextAccess,
  engine: Repo.Context["ports"]["engine"],
  settings: Partial<Repo.Settings> = {},
): Repo.ContextAccess {
  const { context } = access;
  return {
    ...access,
    context: {
      ...context,
      ports: { ...context.ports, engine },
      entity: {
        ...context.entity,
        settings: { ...context.entity.settings, ...settings },
      },
    },
  };
}

const receive = (access: Repo.ContextAccess, number: number) =>
  MergeActor.receive(
    { context: access.context },
    { type: "merge/compute", number },
  );

describe("merge: mergeability", () => {
  it("queues one compute per pull however many causes, and records the engine's answer", async () => {
    const calls: EngineCall[] = [];
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        engineAnswering(
          {
            ok: true,
            value: {
              merge: { state: "clean", conflicts: [], conflictsTotal: 0 },
              squash: { state: "clean", conflicts: [], conflictsTotal: 0 },
              rebase: {
                state: "conflict",
                conflicts: ["a.txt"],
                conflictsTotal: 1,
              },
              size: { commits: 3, files: 2, additions: 5, deletions: 1 },
            },
          },
          calls,
        ),
      );
      const n = openPull(access);
      MergeOps.requestCompute(access, n, T0);
      MergeOps.requestCompute(access, n, T0);
      const computes = queued(access).filter((m) => m.type === "merge/compute");
      const counts = () => {
        const p = PullsSql.selectRow(access.context.sql, n);
        return [p?.commits, p?.changedFiles, p?.additions, p?.deletions];
      };
      const opened = counts();
      await receive(access, n);
      const pull = PullsSql.selectRow(access.context.sql, n);
      const counted = counts();
      // A push: the counts were the old head's.
      PullsOps.moveHead(
        access,
        null,
        {
          number: n,
          head: "d".repeat(40),
          base: A,
          forced: false,
          pastPaths: false,
          changedPaths: [],
          keepApprovals: true,
          act: Acts.nobody,
        },
        T0,
      );
      return {
        opened,
        counted,
        pushed: counts(),
        computes: computes.length,
        check: MergeSql.selectCheck(access.context.sql, n),
        facts: [pull?.mergeable, pull?.rebaseable, pull?.changedFiles],
      };
    });
    expect(out.computes).toBe(1);
    expect(calls).toEqual([
      {
        action: "mergeability",
        params: {
          ours: A,
          theirs: B,
          // Always: the pull shows its code owners and asks them (docs/api/pulls.md "Code owners").
          owners: true,
          size: true,
          paths: Overlap.REF_PATHS,
        },
      },
    ]);
    expect(out.check?.methods.rebase.state).toBe("conflict");
    expect(out.facts).toEqual(["clean", 0, 2]);
    // Unknown until the engine answers, and again after a push: never 0.
    const unknown = [null, null, null, null];
    expect(out.opened).toEqual(unknown);
    expect(out.counted).toEqual([3, 2, 5, 1]);
    expect(out.pushed).toEqual(unknown);
  });

  it("records nothing when the engine throws, and a refusal as unavailable", async () => {
    const out = await withCollab(async (plain) => {
      const n = openPull(plain);
      const thrownAway = await receive(withEngine(plain, noEngine), n).then(
        () => "resolved",
        () => "rejected",
      );
      const before = MergeSql.selectCheck(plain.context.sql, n);
      await receive(
        withEngine(
          plain,
          engineAnswering(
            { ok: false, status: 422, message: "the merge base is too far" },
            [],
          ),
        ),
        n,
      );
      return {
        thrownAway,
        before,
        after: MergeSql.selectCheck(plain.context.sql, n)?.methods.merge,
        mergeable: PullsSql.selectRow(plain.context.sql, n)?.mergeable,
      };
    });
    expect(out.thrownAway).toBe("rejected");
    expect(out.before).toBeUndefined();
    expect(out.after).toEqual({
      state: "unavailable",
      reason: "the merge base is too far",
      conflicts: [],
      conflictCount: 0,
    });
    expect(out.mergeable).toBe("unknown");
  });
});

describe("merge: the hooks", () => {
  it("a refused compute never reads as mergeable, and auto-merge doesn't fire on it", async () => {
    const out = await withCollab(async (plain) => {
      const n = openPull(plain);
      const access = withEngine(
        plain,
        engineAnswering(
          { ok: false, status: 503, message: "the engine isn't connected yet" },
          [],
        ),
        { allowAutoMerge: true },
      );
      MergeOps.enableAutoMerge(
        access,
        acting(OWNER, "admin"),
        n,
        { method: "merge" },
        T0,
      );
      await receive(access, n);
      return {
        box: MergeOps.mergeBox(
          access,
          {
            acting: acting(OWNER, "admin"),
            bypass: false,
            reviewers: ALL_WRITE,
          },
          n,
        ),
        due: MergeOps.attemptDue(access, n, ALL_WRITE),
      };
    });
    expect(out.box.gate.mergeableState).toBe("unknown");
    expect(out.box.canMerge).toBe(false);
    expect(out.due).toBeNull();
  });

  it("auto-merge outlives a push by its enabler or by a writer who may land on the base, and nobody else's", async () => {
    const out = await withCollab((plain) => {
      const access = withEngine(plain, noEngine, { allowAutoMerge: true });
      const n = openPull(access);
      const writer = acting(AGENT, "write", OWNER);
      let at = 0;
      /** Whether auto-merge, turned on by the owner, is still on after `by` pushes. */
      const keeps = (by: Issues.Acting | null, pastPaths = false): boolean => {
        at += 1;
        const head = at.toString(16).padStart(40, "c");
        MergeOps.enableAutoMerge(
          access,
          acting(OWNER, "admin"),
          n,
          { method: "merge" },
          T0 + at,
        );
        MergeOps.headMoved(
          access,
          by,
          {
            number: n,
            head,
            base: A,
            forced: false,
            pastPaths,
            changedPaths: [],
            keepApprovals: false,
            act: by?.act ?? Acts.nobody,
          },
          T0 + at,
        );
        return MergeSql.selectAutoMerge(access.context.sql, n) !== null;
      };
      MergeSql.clearCompute(access.context.sql, n);
      const enabler = keeps(acting(OWNER, "admin"));
      const computes = queued(access).filter(
        (m) => m.type === "merge/compute",
      ).length;
      return {
        enabler,
        computes,
        writer: keeps(writer),
        ontoBase: keeps(onBranches(writer, [["refs/heads/main"]])),
        // Held to other branches: they may push this head, and never land it.
        elsewhere: keeps(onBranches(writer, [["refs/heads/agent/*"]])),
        // One of two limits leaves the base out.
        oneOfTwo: keeps(
          onBranches(writer, [["refs/heads/main"], ["refs/heads/agent/*"]]),
        ),
        // A proposal that changes files they may not: they may open it, and never land it.
        pastPaths: keeps(writer, true),
        reader: keeps(acting(PERSON, "read")),
        // A fork's pusher, whose role here isn't known.
        fork: keeps(acting(PERSON, null)),
        nobody: keeps(null),
        head: PullsSql.selectRow(access.context.sql, n)?.headOid,
      };
    });
    expect(out.computes).toBeGreaterThan(0);
    expect(out).toMatchObject({
      enabler: true,
      writer: true,
      ontoBase: true,
      elsewhere: false,
      oneOfTwo: false,
      pastPaths: false,
      reader: false,
      fork: false,
      nobody: false,
      head: "9".padStart(40, "c"),
    });
  });

  it("a moved base computes its open pulls and drops a closed one from its list", async () => {
    const out = await withCollab((access) => {
      const n = openPull(access);
      MergeOps.opened(access, n, "main", T0);
      MergeOps.opened(access, 99, "main", T0);
      MergeSql.clearCompute(access.context.sql, n);
      MergeOps.baseStep(access, "main", 0, T0 + 1);
      return {
        n,
        listed: MergeSql.selectOpenPage(access.context.sql, "main", 0, 10),
        marked: MergeSql.markCompute(access.context.sql, n, T0 + 2),
      };
    });
    expect(out.listed).toEqual([out.n]);
    // Already marked by the step, so a second cause doesn't enqueue again.
    expect(out.marked).toBe(false);
  });
});

describe("merge: the one door for ref writes", () => {
  it("a branch's move queues its pulls' mergeability; a merge-queue ref's doesn't", async () => {
    const out = await withCollab((access) => {
      const write = {
        act: actOf(OWNER),
        reason: "push" as const,
        session: null,
      };
      const zero = "0".repeat(40);
      access.context.storage.transactionSync(() =>
        RefsOps.apply(
          access,
          [
            { name: "refs/heads/main", old: zero, new: A, forced: false },
            {
              name: "refs/heads/gh-readonly-queue/main/pr-1-" + B,
              old: zero,
              new: B,
              forced: false,
            },
            { name: "refs/tags/v1", old: zero, new: A, forced: false },
          ],
          write,
          T0,
          true,
        ),
      );
      const types = queued(access).map((m) => m.type);
      // A busy branch's moves share the walk that hasn't started.
      MergeOps.baseMoved(access, "main", T0 + 1);
      MergeOps.baseMoved(access, "main", T0 + 2);
      MergeOps.baseMoved(access, "dev", T0 + 2);
      expect(
        queued(access)
          .filter((m) => m.type === "merge/base")
          .map((m) => m.scheduled),
      ).toEqual([T0, T0 + 2]);
      return types;
    });
    // Every write that moves a ref sends the repository's facts to its Tenant (one delivery); the
    // record pass is armed by any branch's move; HEAD's branch moving marks code search's index
    // build and commit search's walk (search/commits-ops.ts noteTip); the merge-queue ref arms
    // nothing more.
    expect(out).toEqual([
      "replication/deliver",
      "record/compute",
      "packs/index",
      "packs/commits",
      "merge/base",
    ]);
  });
});

describe("merge: auto-merge", () => {
  it("is refused where the repository doesn't allow it, and is turned on and off where it does", async () => {
    const out = await withCollab((plain) => {
      const n = openPull(plain);
      const owner = acting(OWNER, "admin");
      const off = thrown(() =>
        MergeOps.enableAutoMerge(plain, owner, n, { method: "squash" }, T0),
      ).status;
      const access = withEngine(plain, noEngine, { allowAutoMerge: true });
      const reader = thrown(() =>
        MergeOps.enableAutoMerge(
          access,
          acting(OTHER, "read"),
          n,
          { method: "squash" },
          T0,
        ),
      ).status;
      const on = MergeOps.enableAutoMerge(
        access,
        owner,
        n,
        { method: "squash" },
        T0,
      );
      const attempts = queued(access).filter((m) => m.type === "merge/auto");
      const box = MergeOps.mergeBox(
        access,
        { acting: owner, bypass: false, reviewers: ALL_WRITE },
        n,
      );
      MergeOps.disableAutoMerge(access, owner, n, null, T0 + 1);
      MergeOps.enableAutoMerge(access, owner, n, { method: "merge" }, T0 + 2);
      MergeOps.autoMergeRefused(
        access,
        n,
        {
          refused: "paths",
          reason: "you may not write .github/workflows/ci.yml",
        },
        T0 + 3,
      );
      return {
        off,
        reader,
        on,
        attempts: attempts.length,
        boxAuto: box.autoMerge?.method,
        after: MergeSql.selectAutoMerge(access.context.sql, n),
        types: eventTypes(access).filter((t) => t.startsWith("merge.")),
      };
    });
    expect(out.off).toBe(422);
    expect(out.reader).toBe(403);
    expect(out.on.method).toBe("squash");
    expect(out.attempts).toBe(1);
    expect(out.boxAuto).toBe("squash");
    expect(out.after).toBeNull();
    expect(out.types).toEqual([
      "merge.auto_merge_enabled",
      "merge.auto_merge_disabled",
      "merge.auto_merge_enabled",
      "merge.auto_merge_refused",
    ]);
  });

  it("reads required checks from ci: absent is pending; a passing check run or status passes it, as on main", async () => {
    const out = await withCollab((access) => {
      const n = openPull(access);
      Rules.put(
        access.context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: { strict: false, contexts: ["ci/test"], runner: [] },
        },
        OWNER,
        T0,
      );
      const owner = acting(OWNER, "admin");
      const agent = acting(AGENT, "write", OWNER);
      const read = () =>
        MergeOps.mergeBox(
          access,
          { acting: owner, bypass: false, reviewers: ALL_WRITE },
          n,
        ).gate.blockers.map((b) => [b.rule, b.reason]);
      const states = () =>
        MergeOps.mergeBox(
          access,
          { acting: owner, bypass: false, reviewers: ALL_WRITE },
          n,
        ).gate.requiredChecks;
      const absent = read();
      const absentStates = states();
      CiOps.createCheck(
        access,
        agent,
        { name: "ci/test", headOid: B, conclusion: "failure" },
        T0,
      );
      const failed = read();
      const failedStates = states();
      const failedRow = PullsChecks.listedChecks(access.context.sql, [
        { baseRef: "main", headOid: B },
      ]);
      CiOps.createStatus(
        access,
        agent,
        B,
        { state: "success", context: "ci/test" },
        T0,
      );
      const either = read();
      CiOps.createCheck(
        access,
        agent,
        { name: "ci/test", headOid: B, conclusion: "success" },
        T0 + 1,
      );
      CiOps.createCheck(
        access,
        agent,
        { name: "lint", headOid: B, conclusion: "failure" },
        T0 + 1,
      );
      return {
        absent,
        absentStates,
        failed,
        failedStates,
        failedRow,
        passedStates: states(),
        passedRow: PullsChecks.listedChecks(access.context.sql, [
          { baseRef: "main", headOid: B },
        ]),
        either,
        passed: read(),
        failing: MergeOps.mergeBox(
          access,
          { acting: owner, bypass: false, reviewers: ALL_WRITE },
          n,
        ).gate.failing,
      };
    });
    expect(out.absent.map(([rule]) => rule)).toContain(
      "required_status_checks",
    );
    expect(out.failed.map(([rule]) => rule)).toContain(
      "required_status_checks",
    );
    // The check run failed and the status passed: the passing one counts.
    expect(out.either.map(([rule]) => rule)).not.toContain(
      "required_status_checks",
    );
    expect(out.passed.map(([rule]) => rule)).not.toContain(
      "required_status_checks",
    );
    expect(out.failing).toEqual(["lint"]);
    // The merge box lists each required check as the gate read it.
    expect(out.absentStates).toEqual([
      { context: "ci/test", runner: false, state: "pending" },
    ]);
    expect(out.failedStates).toEqual([
      { context: "ci/test", runner: false, state: "failure" },
    ]);
    expect(out.passedStates).toEqual([
      { context: "ci/test", runner: false, state: "success" },
    ]);
    // A list row: rolled up, and its failing checks named, required first,
    // each with the check run to link.
    const anyId: unknown = expect.any(Number);
    expect(out.failedRow).toEqual([
      {
        state: "failure",
        failing: [
          {
            context: "ci/test",
            required: true,
            checkId: anyId,
            runId: null,
            url: null,
          },
        ],
      },
    ]);
    expect(out.passedRow).toEqual([
      {
        state: "failure",
        failing: [
          {
            context: "lint",
            required: false,
            checkId: anyId,
            runId: null,
            url: null,
          },
        ],
      },
    ]);
  });

  it("a failing required check makes the pull wait on its author, named on its Tenant entry, until it passes", async () => {
    const out = await withCollab((access) => {
      const n = openPull(access);
      const { sql } = access.context;
      const repoId = access.context.entity.repoId;
      Rules.put(
        sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: { strict: false, contexts: ["ci/test"], runner: [] },
        },
        OWNER,
        T0,
      );
      const agent = acting(AGENT, "write", OWNER);
      const now = () => {
        const pull = entryPull(
          ReplicationTranslate.review(sql, repoId, n, NONE_ADDED),
        );
        return {
          waiting: PullsSql.select(sql, repoId, n)?.waitingOn.kind,
          failing: pull?.failingRequired,
          urls: pull?.failingUrls,
          checks: pull?.checks,
        };
      };
      const before = now();
      // A check that isn't required fails: still not the author's move.
      CiOps.createCheck(
        access,
        agent,
        { name: "lint", headOid: B, conclusion: "failure" },
        T0,
      );
      const optional = now();
      CiOps.createCheck(
        access,
        agent,
        {
          name: "ci/test",
          headOid: B,
          conclusion: "failure",
          detailsUrl: "https://ci.example/test/1",
        },
        T0 + 1,
      );
      const failed = now();
      CiOps.createStatus(
        access,
        agent,
        B,
        { state: "success", context: "other" },
        T0 + 2,
      );
      CiOps.createCheck(
        access,
        agent,
        { name: "ci/test", headOid: B, conclusion: "success" },
        T0 + 3,
      );
      const passed = now();
      CiOps.createCheck(
        access,
        agent,
        { name: "lint", headOid: B, conclusion: "success" },
        T0 + 4,
      );
      return { before, optional, failed, passed, green: now() };
    });
    const none = { waiting: "reviewers", failing: [], urls: [] };
    expect(out.before).toEqual({ ...none, checks: null });
    // Rolled up over every check at the head, required or not.
    expect(out.optional).toEqual({ ...none, checks: "failing" });
    // The failing check's details, by position: where the row's View check goes.
    expect(out.failed).toEqual({
      waiting: "author",
      failing: ["ci/test"],
      urls: ["https://ci.example/test/1"],
      checks: "failing",
    });
    // lint still fails.
    expect(out.passed).toEqual({ ...none, checks: "failing" });
    expect(out.green).toEqual({ ...none, checks: "passing" });
  });
});

/** The pull part of a review upsert, if it carries one. */
function entryPull(
  o: ReturnType<typeof ReplicationTranslate.review>,
): Reviews.Pull | null {
  return o.type === "review/upsert" ? o.entry.pull : null;
}
