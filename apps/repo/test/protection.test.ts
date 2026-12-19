// Branch protection's writes over real DO SQL (collab-world): a rule put, edited and removed with
// its events, the 100-pattern cap, bypass teams resolved by slug, the paged redo a change queues,
// and PUT's body as parseRuleWrite reads it.
import { describe, expect, it } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as Protection from "../src/protection/protection.ts";
import type * as ProtectionActor from "../src/protection/protection-actor.ts";
import { parseRuleWrite } from "../src/protection/protection-http.ts";
import * as ProtectionOps from "../src/protection/protection-ops.ts";
import * as ProtectionSql from "../src/protection/protection-sql.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Rules from "./fixtures/rules.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  OWNER,
  T0,
  acting,
  eventTypes,
  queued,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";

const admin = acting(OWNER, "admin");

/** A rule with nothing on but a pull request with one approval. */
const write: Protection.RuleWrite = {
  reviews: {
    count: 1,
    dismissStale: false,
    lastPush: false,
    codeOwners: false,
  },
  checks: null,
  enforceAdmins: false,
  linearHistory: false,
  forcePushes: false,
  deletions: false,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
};

/** `access` with a Tenant that knows the owner org's teams `teams`. */
function withTeams(
  access: Repo.ContextAccess,
  teams: readonly {
    readonly slug: string;
    readonly teamId: number;
    readonly name: string;
  }[],
  calls: string[],
): Repo.ContextAccess {
  const { ports } = access.context;
  return {
    ...access,
    context: {
      ...access.context,
      ports: {
        ...ports,
        tenant: {
          ...ports.tenant,
          teamIds: (orgId, slugs) => {
            calls.push("teamIds " + String(orgId) + " " + slugs.join(","));
            return Promise.resolve(teams.filter((t) => slugs.includes(t.slug)));
          },
        },
      },
    },
  };
}

/** The queued protection/changed steps' payloads, in order. */
function steps(access: Repo.ContextAccess): ProtectionActor.ChangedMessage[] {
  return access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'protection/changed' ORDER BY messageId",
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as ProtectionActor.ChangedMessage);
}

function clearQueue(access: Repo.ContextAccess): void {
  access.context.sql.exec("DELETE FROM actor_queue");
}

describe("a protection rule's writes", () => {
  it("protects a pattern, edits it in place and unprotects it, each with its event and a redo", () =>
    withCollab(async (access) => {
      const made = await ProtectionOps.putRule(
        access,
        admin,
        "release/*",
        write,
        T0,
      );
      expect(made.pattern).toBe("refs/heads/release/*");
      expect(made.migrated).toBe(false);
      expect(made.rule.reviews?.count).toBe(1);
      expect(made.updatedBy).toBe(OWNER);
      expect(made.updatedAt).toBe(T0);

      await ProtectionOps.putRule(access, admin, "main", write, T0);
      const edited = await ProtectionOps.putRule(
        access,
        admin,
        "release/*",
        { ...write, lock: true },
        T0 + 1,
      );
      expect(edited.rule.lock).toBe(true);
      // An edit keeps the pattern's place: it was protected first.
      expect(
        ProtectionSql.list(access.context.sql).map((r) => r.pattern),
      ).toEqual(["refs/heads/release/*", "refs/heads/main"]);

      ProtectionOps.removeRule(access, admin, "refs/heads/release/*", T0 + 2);
      expect(ProtectionSql.select(access.context.sql, "release/*")).toBe(
        undefined,
      );
      expect(eventTypes(access)).toEqual([
        "protection.created",
        "protection.created",
        "protection.edited",
        "protection.deleted",
      ]);
      // One step per pattern waiting: the edit's and the removal's join the one that waits, which
      // reads the rule as it stands when it runs.
      expect(steps(access).map((s) => s.pattern)).toEqual([
        "refs/heads/release/*",
        "refs/heads/main",
      ]);
      expect(steps(access)[0]).toEqual({
        type: "protection/changed",
        pattern: "refs/heads/release/*",
        pulls: 0,
        bases: "",
      });
    }));

  it("numbers each rule 1, 2, … for its ruleset id, never using a number again, and keeps it when the rule moves to another pattern", () =>
    withCollab(async (access) => {
      const { sql } = access.context;
      const put = (pattern: string, from?: string) =>
        ProtectionOps.putRule(
          access,
          admin,
          pattern,
          { ...write, ...(from === undefined ? {} : { from }) },
          T0,
        );
      const a = await put("release/*");
      const b = await put("main");
      expect([a.number, b.number]).toEqual([1, 2]);
      // An edit keeps it; a removal doesn't free it for the next.
      expect((await put("main")).number).toBe(2);
      ProtectionOps.removeRule(access, admin, "main", T0);
      expect((await put("dev")).number).toBe(3);
      // Moved to another pattern: the same number, the old pattern gone, its place kept.
      const moved = await put("rel/*", "release/*");
      expect(moved.number).toBe(1);
      expect(ProtectionSql.list(sql).map((r) => [r.pattern, r.number])).toEqual(
        [
          ["refs/heads/rel/*", 1],
          ["refs/heads/dev", 3],
        ],
      );
      // Onto a pattern that has a rule, or from one that has none: refused, nothing written.
      const onto = await put("dev", "rel/*").catch((e: unknown) => e);
      expect(onto instanceof HttpError && onto.status).toBe(422);
      const none = await put("x/*", "nothing/*").catch((e: unknown) => e);
      expect(none instanceof HttpError && none.status).toBe(404);
      expect(ProtectionSql.list(sql).map((r) => r.number)).toEqual([1, 3]);
    }));

  it("refuses to unprotect a pattern that isn't protected", () =>
    withCollab((access) => {
      const e = thrown(() => {
        ProtectionOps.removeRule(access, admin, "main", T0);
      });
      expect(e.status).toBe(404);
      expect(eventTypes(access)).toEqual([]);
    }));

  it("reads a rule stored before block_creations as it behaved: refusing a new branch where it asks for pull requests", () =>
    withCollab((access) => {
      const { sql } = access.context;
      const store = (pattern: string, rule: object | null): void => {
        sql.exec(
          "INSERT INTO protection (pattern, rule, updated_by, updated_at) VALUES (?, ?, NULL, ?)",
          "refs/heads/" + pattern,
          rule === null ? null : JSON.stringify(rule),
          T0,
        );
      };
      store("asks/*", write);
      store("checks/*", { ...write, reviews: null });
      store("oldest/*", null);
      const blocks = (pattern: string) =>
        ProtectionSql.select(sql, pattern)?.rule.blockCreations;
      expect(["asks/*", "checks/*", "oldest/*"].map(blocks)).toEqual([
        true,
        false,
        true,
      ]);
    }));

  it("leaves block_creations off for a new rule, and as it is when a write doesn't name it", () =>
    withCollab(async (access) => {
      const put = async (w: Protection.RuleWrite) =>
        (await ProtectionOps.putRule(access, admin, "release/*", w, T0)).rule
          .blockCreations;
      expect(await put(write)).toBe(false);
      expect(await put({ ...write, blockCreations: true })).toBe(true);
      expect(await put({ ...write, lock: true })).toBe(true);
      expect(await put({ ...write, blockCreations: false })).toBe(false);
    }));

  it("holds at most 100 patterns, and still edits one at the cap", () =>
    withCollab(async (access) => {
      for (let i = 0; i < Protection.MAX_RULES; i++)
        Rules.put(access.context.sql, "b" + String(i), null, null, T0);
      await expect(
        ProtectionOps.putRule(access, admin, "one-more", write, T0),
      ).rejects.toMatchObject({ status: 422, type: "validation" });
      const edited = await ProtectionOps.putRule(
        access,
        admin,
        "b7",
        write,
        T0,
      );
      expect(edited.migrated).toBe(false);
    }));

  it("names bypass teams by the owner org's id, and refuses a team it doesn't have", () =>
    withCollab(async (plain) => {
      const calls: string[] = [];
      const access = withTeams(
        plain,
        [{ slug: "core", teamId: 7, name: "Core" }],
        calls,
      );
      const made = await ProtectionOps.putRule(
        access,
        admin,
        "main",
        { ...write, bypassTeams: ["core"] },
        T0,
      );
      expect(made.rule.bypassTeams).toEqual([{ id: 7, slug: "core" }]);
      expect(calls).toEqual(["teamIds " + String(OWNER) + " core"]);

      const refused = await ProtectionOps.putRule(
        access,
        admin,
        "main",
        { ...write, bypassTeams: ["core", "ghosts"] },
        T0,
      ).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(HttpError);
      expect((refused as HttpError).status).toBe(422);
      expect((refused as HttpError).message).toContain('"ghosts"');
      // The refused write changed nothing.
      expect(
        ProtectionSql.select(access.context.sql, "main")?.rule.bypassTeams,
      ).toEqual([{ id: 7, slug: "core" }]);
    }));

  it("writes the whole rule in the audit log, before and after, its teams by id alone", () =>
    withCollab(async (plain) => {
      const teams = [{ slug: "core", teamId: 7, name: "Core" }];
      const access = withTeams(plain, teams, []);
      const put = (w: Protection.RuleWrite): Promise<Protection.Val> =>
        ProtectionOps.putRule(access, admin, "main", w, T0);
      await put({ ...write, bypassTeams: ["core"] });
      await put({ ...write, bypassTeams: ["core"] });
      await put({ ...write, lock: true });
      ProtectionOps.removeRule(access, admin, "main", T0);
      const rule = { ...write, blockCreations: false, bypassTeams: [7] };
      const state = (r: object): object => ({
        pattern: "refs/heads/main",
        rule: r,
      });
      const locked = { ...write, blockCreations: false, lock: true };
      const entries = AuditSql.selectAfter(access.context.sql, 0, 10);
      expect(
        entries.map(({ entry: e }) => [e.what, e.before, e.after]),
      ).toEqual([
        ["rule", null, state(rule)],
        ["rule", state(rule), state(locked)],
        ["rule", state(locked), null],
      ]);
    }));

  it("asks the Tenant nothing for a rule without teams", () =>
    withCollab(async (plain) => {
      const calls: string[] = [];
      await ProtectionOps.putRule(
        withTeams(plain, [], calls),
        admin,
        "main",
        write,
        T0,
      );
      expect(calls).toEqual([]);
    }));
});

describe("protection/changed", () => {
  it("recomputes the open pulls into the bases the pattern covers, a page at a time, then the queues", () =>
    withCollab((access) => {
      const { sql } = access.context;
      const into = (n: number): string =>
        n % 3 === 0 ? "dev" : n % 3 === 1 ? "release/1" : "release/2";
      for (let n = 1; n <= ProtectionOps.PULLS_PAGE + 10; n++)
        MergeSql.putOpen(sql, n, into(n));

      ProtectionOps.changedStep(
        access,
        {
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls: 0,
          bases: "",
        },
        T0,
      );
      const covered = (upTo: number): number =>
        Array.from({ length: upTo }, (_, i) => i + 1).filter(
          (n) => into(n) !== "dev",
        ).length;
      expect(
        queued(access).filter((m) => m.type === "merge/compute").length,
      ).toBe(covered(ProtectionOps.PULLS_PAGE));
      expect(steps(access)).toEqual([
        {
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls: ProtectionOps.PULLS_PAGE,
          bases: "",
        },
      ]);

      clearQueue(access);
      ProtectionOps.changedStep(
        access,
        {
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls: ProtectionOps.PULLS_PAGE,
          bases: "",
        },
        T0,
      );
      expect(
        queued(access).filter((m) => m.type === "merge/compute").length,
      ).toBe(
        covered(ProtectionOps.PULLS_PAGE + 10) -
          covered(ProtectionOps.PULLS_PAGE),
      );
      // The pulls are done: the next step pages the merge queues.
      expect(steps(access)).toEqual([
        {
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls: null,
          bases: "",
        },
      ]);

      clearQueue(access);
      ProtectionOps.changedStep(
        access,
        {
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls: null,
          bases: "",
        },
        T0,
      );
      // No queues: nothing more.
      expect(queued(access)).toEqual([]);
    }));
});

describe("PUT /protection/:pattern's body", () => {
  it("reads absent flags as off and absent parts as null", () => {
    expect(parseRuleWrite({})).toEqual({
      reviews: null,
      checks: null,
      enforceAdmins: false,
      linearHistory: false,
      forcePushes: false,
      deletions: false,
      lock: false,
      conversationResolution: false,
      bypass: [],
      bypassTeams: [],
      mergeQueue: null,
    });
  });

  it("requires a runner's contexts too, drops duplicates and lowercases team slugs", () => {
    const w = parseRuleWrite({
      reviews: { count: 2, dismissStale: true },
      checks: { strict: true, contexts: ["lint", "lint"], runner: ["build"] },
      bypass: [5, 5, 6],
      bypassTeams: ["Core", "core"],
      mergeQueue: {
        timeout: 60,
        maxBuild: 5,
        maxMerge: 5,
        minMerge: 1,
        minWait: 5,
        method: "SQUASH",
      },
    });
    expect(w.reviews).toEqual({
      count: 2,
      dismissStale: true,
      lastPush: false,
      codeOwners: false,
    });
    expect(w.checks).toEqual({
      strict: true,
      contexts: ["lint", "build"],
      runner: ["build"],
    });
    expect("blockCreations" in w).toBe(false);
    expect(parseRuleWrite({ blockCreations: true }).blockCreations).toBe(true);
    expect(w.bypass).toEqual([5, 6]);
    expect(w.bypassTeams).toEqual(["core"]);
    expect(w.mergeQueue?.grouping).toBe("ALLGREEN");
  });

  it("refuses values out of range with 422 and bodies it can't read with 400", () => {
    const status = (body: unknown): number =>
      thrown(() => parseRuleWrite(body)).status;
    expect(status({ reviews: { count: 7 } })).toBe(422);
    expect(
      status({
        checks: {
          contexts: Array.from({ length: Protection.MAX_CHECKS + 1 }, (_, i) =>
            String(i),
          ),
        },
      }),
    ).toBe(422);
    expect(
      status({
        mergeQueue: {
          timeout: 60,
          grouping: "HEADGREEN",
          maxBuild: 5,
          maxMerge: 5,
          minMerge: 1,
          minWait: 5,
          method: "MERGE",
        },
      }),
    ).toBe(422);
    expect(status({ lock: "yes" })).toBe(400);
    expect(status({ bypass: ["alice"] })).toBe(400);
    expect(status([])).toBe(400);
  });
});
