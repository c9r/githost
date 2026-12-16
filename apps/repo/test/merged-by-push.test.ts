// A pull whose head the base already holds is merged, as GitHub marks it, whoever pushed the base
// there (a fast-forward, a merge made elsewhere, land.ts): merge/compute's check counts no commit
// to carry, and the pull is recorded merged by the base's pusher at the tip the engine read.
import { actOf } from "./fixtures/acts.ts";
import { describe, expect, it } from "vitest";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Refs from "../src/refs/refs.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OWNER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const A = "a".repeat(40);
const H1 = "1".repeat(40);

const landed: Refs.Write = {
  act: actOf(PERSON),
  reason: "push",
  session: null,
};

const clean = {
  state: "clean" as const,
  reason: null,
  conflicts: [],
  conflictCount: 0,
};

/** Main at A and `topic` at H1, with an open pull from topic onto main by AGENT. */
function world(access: Repo.ContextAccess): number {
  const { sql } = access.context;
  sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
  sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/topic', ?)", H1);
  return PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Topic",
        head: { ref: "topic", oid: H1, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
}

/** PERSON pushes main from A to `to` themselves. */
function pushMain(access: Repo.ContextAccess, to: string, now: number): void {
  access.context.storage.transactionSync(() => {
    const [r] = RefsOps.apply(
      access,
      [{ name: "refs/heads/main", old: A, new: to, forced: false }],
      landed,
      now,
      true,
    );
    expect(r?.ok).toBe(true);
  });
}

const check = (head: string, tip: string) => ({
  head,
  tip,
  methods: { merge: clean, squash: clean, rebase: clean },
  owners: null,
  at: T0 + 10,
});

describe("a pull merged by a push to its base", () => {
  it("is merged by whoever pushed the base, at that tip, once the check counts nothing to carry", async () => {
    await withCollab(async (access) => {
      const n = world(access);
      pushMain(access, H1, T0 + 5);
      const size = { commits: 0, files: 0, additions: 0, deletions: 0 };
      expect(MergeOps.recordCheck(access, n, check(H1, H1), size)).toBe(true);
      const { sql } = access.context;
      expect(IssuesSql.selectRow(sql, n)?.state).toBe("closed");
      const pull = PullsSql.selectRow(sql, n);
      expect(pull?.mergedAt).toBe(T0 + 10);
      expect(pull?.mergedById).toBe(PERSON);
      expect(pull?.mergedOid).toBe(H1);
      // Again (a second compute): nothing more, it's merged once.
      MergeOps.recordCheck(access, n, { ...check(H1, H1), at: T0 + 20 }, size);
      expect(PullsSql.selectRow(sql, n)?.mergedAt).toBe(T0 + 10);
    });
  });

  it("stays open while the head has a commit the base doesn't, or the base moved since the check", async () => {
    await withCollab(async (access) => {
      const n = world(access);
      const { sql } = access.context;
      const ahead = { commits: 1, files: 1, additions: 1, deletions: 0 };
      expect(MergeOps.recordCheck(access, n, check(H1, A), ahead)).toBe(true);
      expect(IssuesSql.selectRow(sql, n)?.state).toBe("open");
      // A check for a tip the base has moved from: ignored, its own compute is queued.
      pushMain(access, H1, T0 + 5);
      const none = { commits: 0, files: 0, additions: 0, deletions: 0 };
      expect(MergeOps.recordCheck(access, n, check(H1, A), none)).toBe(false);
      expect(IssuesSql.selectRow(sql, n)?.state).toBe("open");
      expect(PullsSql.selectRow(sql, n)?.mergedAt).toBeNull();
    });
  });
});
