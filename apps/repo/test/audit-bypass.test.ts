// A ref update let past its branch's rule is in the audit log, written with the update (refs-ops'
// applyRefs, audit/audit-bypass.ts): which parts of the rule it skipped, and who skipped them. What
// a push skips is skippedRules' (git-push-checks.ts); a merge's is merge-path.test's.
import { actOf } from "./fixtures/acts.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Claims } from "@githost/lib/claims";
import { describe, expect, it } from "vitest";
import { skippedRules, type PushFacts } from "../src/git/git-push-checks.ts";
import { bypassWords } from "../src/merge/merge-bypass.ts";
import type * as Protection from "../src/protection/protection.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Refs from "../src/refs/refs.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type * as Repo from "../src/repo/repo.ts";
import { OWNER, T0, withCollab } from "./fixtures/collab-world.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);

const write: Refs.Write = {
  act: actOf(OWNER),
  reason: "push",
  session: null,
};

const owner: Claims = {
  kind: "user",
  id: OWNER,
  login: "octo",
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
};

const skips = (access: Repo.ContextAccess) =>
  AuditSql.selectAfter(access.context.sql, 0, 50)
    .map((e) => e.entry)
    .filter((e) => e.what === "bypass");

describe("a rule skipped", () => {
  it("is written with the update that skipped it, as its caller, and nothing is for one that skipped none", async () => {
    const out = await withCollab((base) => {
      const access = { ...base, claims: owner };
      access.context.storage.transactionSync(() =>
        RefsOps.apply(
          access,
          [
            {
              name: "refs/heads/main",
              old: ZERO_OID,
              new: A,
              forced: false,
              reason: "bypass",
              skipped: ["pull_request"],
            },
            { name: "refs/heads/topic", old: ZERO_OID, new: A, forced: false },
            // Refused (stale): nothing moved, so nothing was skipped.
            {
              name: "refs/heads/dev",
              old: B,
              new: A,
              forced: true,
              skipped: ["non_fast_forward"],
            },
          ],
          write,
          T0,
          false,
        ),
      );
      return skips(access);
    });
    expect(
      out.map((e) => [e.at, e.by, e.through, e.who, e.on, e.before, e.after]),
    ).toEqual([
      [
        T0,
        { kind: "user", id: OWNER, owner: null, chain: [] },
        { kind: "signed-in", id: null, session: null },
        null,
        { kind: "repository", id: 1001 },
        { ref: "refs/heads/main", oid: ZERO_OID },
        {
          ref: "refs/heads/main",
          oid: A,
          skipped: ["pull_request"],
          pull: null,
          pattern: null,
          blockers: null,
          checks: null,
        },
      ],
    ]);
  });
});

describe("skippedRules", () => {
  const rule: Protection.Summary = {
    pattern: "refs/heads/main",
    pr: true,
    bypass: [],
    bypassTeams: [],
    enforceAdmins: false,
    lock: false,
    deletions: false,
    blockCreations: false,
    forcePushes: false,
    linearHistory: false,
    queue: false,
  };
  const facts = (forced: boolean): PushFacts => ({
    tips: new Map([[B, { oid: B, kind: "commit", peeled: null }]]),
    protect: new Map([
      ["refs/heads/main", { ref: "refs/heads/main", forced, merges: false }],
    ]),
    outside: new Map(),
    githost: null,
    changed: new Map(),
  });
  const update = { ref: "refs/heads/main", old: A, new: B };

  it("names the pull request requirement can() let a pusher past, and an admin's force push where admins aren't held to the rule", () => {
    expect(skippedRules(update, facts(false), [rule], false, false)).toEqual(
      [],
    );
    expect(skippedRules(update, facts(false), [rule], true, true)).toEqual([
      "pull_request",
    ]);
    expect(skippedRules(update, facts(true), [rule], true, true)).toEqual([
      "pull_request",
      "non_fast_forward",
    ]);
    // Force pushes the rule allows, a rule that holds admins, a new branch: nothing skipped.
    expect(
      skippedRules(
        update,
        facts(true),
        [{ ...rule, forcePushes: true }],
        false,
        true,
      ),
    ).toEqual([]);
    expect(
      skippedRules(
        update,
        facts(true),
        [{ ...rule, enforceAdmins: true }],
        false,
        true,
      ),
    ).toEqual([]);
    expect(
      skippedRules(
        { ...update, old: ZERO_OID },
        facts(true),
        [rule],
        false,
        true,
      ),
    ).toEqual([]);
    // A new branch let past a rule that refuses creating one: that, not a pull request.
    expect(
      skippedRules(
        { ...update, old: ZERO_OID },
        facts(false),
        [{ ...rule, blockCreations: true }],
        true,
        true,
      ),
    ).toEqual(["creation"]);
    // No rule for the branch: nothing to skip.
    expect(
      skippedRules(
        { ...update, ref: "refs/heads/topic" },
        facts(true),
        [rule],
        false,
        true,
      ),
    ).toEqual([]);
  });
});

describe("bypassWords", () => {
  it("says the checks that hadn't passed, then the rest of the rule by its reason", () => {
    expect(
      bypassWords({
        pattern: "main",
        skipped: [
          { rule: "required_status_checks", reason: "checks failing" },
          { rule: "merge_queue", reason: "merge queue required" },
        ],
        checks: [
          { context: "test", state: "failure" },
          { context: "lint", state: "pending" },
        ],
      }),
    ).toBe(
      "bypassing the rule on `main`: failing check `test`, pending check `lint`, merge queue required",
    );
    // Reviews alone: no checks to name, so the reason says it.
    expect(
      bypassWords({
        pattern: null,
        skipped: [
          {
            rule: "required_pull_request_reviews",
            reason: "approval required",
          },
        ],
        checks: [],
      }),
    ).toBe("bypassing the rule: approval required");
  });
});
