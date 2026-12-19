// PUT /pulls/:n/update-branch (update-branch.ts): the base's tip into the head branch, judged as a
// push of it. The world is collab-world's: repository 1001, owned by OWNER, whose pull 1 (the
// agent's) is `feature` at B into main at A.
import type { CodeActions } from "@githost/engine/contract";
import type { Claims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Merge from "../src/merge/merge.ts";
import { updateBranch } from "../src/merge/update-branch.ts";
import * as Protection from "../src/protection/protection.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";
import { actOf } from "./fixtures/acts.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import * as Rules from "./fixtures/rules.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const T0 = 1_765_000_000_000;

type EngineMerge = CodeActions["merge"]["answer"];

const person = (id: number, login: string): Claims => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});
const agent: Claims = {
  kind: "agent",
  id: AGENT,
  login: "octo/helper",
  owner: OWNER,
  chain: [OWNER],
  token: null,
  credential: { kind: "token", id: "t-agent", expiresAt: null },
  grantVersion: 1,
  session: null,
};

const made = (
  value: Partial<EngineMerge> = {},
): Engine.Answer<EngineMerge> => ({
  ok: true,
  value: {
    method: "merge",
    oid: C,
    conflicts: [],
    conflictsTotal: 0,
    rewritten: [],
    pack: { key: "k", objects: 3, bytes: 120 },
    ...value,
  },
});

interface Given {
  readonly claims?: Claims;
  readonly req?: Partial<Merge.UpdateBranch>;
  readonly engine?: (access: Repo.ContextAccess) => Engine.Answer<EngineMerge>;
  readonly before?: (access: Repo.ContextAccess) => void;
  /** The head's repository: another than 1001 is a fork's. */
  readonly head?: number;
  /** The base branch: main unless said. */
  readonly base?: string;
  /** The caller's path limits, as the Tenant answers them; and what the pull changes. */
  readonly paths?: { readonly scope: string[]; readonly changed: string[] };
}

/** One call, and everything it left behind. */
const run = (g: Given = {}) =>
  withCollab(async (base) => {
    const { context } = base;
    const { sql } = context;
    const calls: { action: string; params: Record<string, unknown> }[] = [];
    let reserved = 0;
    const access: Repo.ContextAccess = {
      ...base,
      iss: "auth",
      claims: g.claims ?? person(OWNER, "octo"),
      context: {
        ...context,
        ports: {
          ...context.ports,
          engine: {
            ...noEngine,
            async code<T>(_g: unknown, action: string, params: Engine.Params) {
              calls.push({ action, params: { ...params } });
              const answer =
                action === "merge"
                  ? (g.engine ?? (() => made()))(access)
                  : action === "push-hooks"
                    ? { ok: true, value: { refs: [] } }
                    : {
                        ok: true,
                        value: {
                          paths: {
                            paths: g.paths?.changed ?? [],
                            truncated: false,
                          },
                        },
                      };
              return answer as Engine.Answer<T>;
            },
          },
          tenant: {
            ...context.ports.tenant,
            reserve: async () => {
              reserved += 1;
              return { ok: true, reservationId: "res-1", warnings: [] };
            },
            role: async () => ({
              role: g.claims?.kind === "agent" ? "write" : "read",
              inside: g.claims?.kind === "agent",
              epoch: 1,
              refs: [],
              paths:
                g.paths === undefined
                  ? []
                  : [
                      {
                        accountId: AGENT,
                        login: "octo/helper",
                        patterns: g.paths.scope,
                      },
                    ],
              countsAs: null,
              cappedBy: null,
              grantVersion: 1,
              grant: null,
              stopped: null,
              teams: [],
            }),
          },
        },
      },
    };
    for (const [name, oid] of [
      ["refs/heads/main", A],
      ["refs/heads/feature", B],
      ["refs/heads/release", A],
    ] as const) {
      sql.exec("INSERT INTO refs (name, oid) VALUES (?, ?)", name, oid);
    }
    PullsOps.openPull(
      access,
      acting(AGENT, "write", OWNER),
      {
        create: {
          title: "Wrap the header",
          head: { ref: "feature", oid: B, repoId: g.head ?? 1001 },
          base: { ref: g.base ?? "main", oid: A, repoId: 1001 },
        },
        mentions: [],
      },
      T0,
    );
    g.before?.(access);
    let out: unknown;
    try {
      out = await updateBranch(access, 1, { method: "merge", ...g.req });
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      out = { status: e.status, message: e.message };
    }
    const count = (table: string): number =>
      sql.exec<{ n: number }>("SELECT count(*) AS n FROM " + table).one().n;
    return {
      out,
      calls,
      reserved,
      feature: RefsSql.select(sql, "refs/heads/feature")?.oid,
      main: RefsSql.select(sql, "refs/heads/main")?.oid,
      pullHead: PullsSql.selectRow(sql, 1)?.headOid,
      revision: PullsSql.selectRow(sql, 1)?.revision,
      packs: count("packs"),
      garbage: count("pack_garbage"),
      receives: count("receives"),
      pushed: EventsSql.selectAfter(sql, 0, 1000)
        .filter((e) => e.type === "refs.pushed")
        .map((e) => [
          e.actor?.accountId,
          e.payload["old"],
          e.payload["new"],
          e.payload["forced"],
        ]),
      // What the branch's new head is held to, as its runs' secrets are decided by.
      workflows: [C, D].flatMap((oid) => {
        const act = RefsSql.selectPushAct(sql, "refs/heads/feature", oid);
        return act === undefined
          ? []
          : [
              [
                act.accountId,
                act.credential.scopes === null
                  ? "any"
                  : (act.credential.scopes["workflows"] ?? null),
              ],
            ];
      }),
      origins: ProvenanceSql.selectCommitPushes(sql, [C, D]),
    };
  });

/** Nothing moved, and nothing the call held is left. */
const untouched = {
  feature: B,
  main: A,
  pullHead: B,
  packs: 0,
  receives: 0,
  pushed: [],
};

/** `ref` pushed to where it is by someone whose token may change no workflow, or by the owner. */
const pushed =
  (ref: string, oid: string, by: "held" | "owner") =>
  (access: Repo.ContextAccess): void => {
    const { sql } = access.context;
    sql.exec("DELETE FROM refs WHERE name = ?", ref);
    RefsOps.apply(
      access,
      [{ name: ref, old: "0".repeat(40), new: oid }],
      {
        act:
          by === "owner"
            ? actOf(OWNER, null, { role: "admin" })
            : actOf(OTHER, null, {
                role: "write",
                credential: {
                  kind: "token",
                  id: "t1",
                  scopes: { contents: "write" },
                  refs: [],
                  paths: [],
                },
              }),
        reason: "push",
        session: null,
      },
      T0,
      true,
    );
  };

describe("update-branch", () => {
  it.each(["merge", "rebase"] as const)(
    "holds what it makes to whoever pushed the work under it, whoever asks: %s",
    async (method) => {
      const made_ = method === "merge" ? C : D;
      const by = (
        head: "held" | "owner",
        base: string,
        baseBy: "held" | "owner",
      ) =>
        run({
          req: { method },
          base,
          engine: () => made({ method, oid: made_ }),
          before: (access) => {
            pushed("refs/heads/" + base, A, baseBy)(access);
            pushed("refs/heads/feature", B, head)(access);
          },
        });
      const whole = (await by("owner", "main", "owner")).workflows;
      const held = (await by("held", "main", "owner")).workflows;
      expect(held).toEqual([[OWNER, null]]);
      expect(whole).toEqual([[OWNER, "any"]]);
      // A base that isn't the default branch brings its own pusher's limits; main is the repository's.
      expect((await by("owner", "release", "held")).workflows).toEqual(held);
      expect((await by("owner", "release", "owner")).workflows).toEqual(whole);
      expect((await by("owner", "main", "held")).workflows).toEqual(whole);
    },
  );

  it("merges the base into the head branch as the caller: the pull follows, the base stays", async () => {
    const r = await run({ req: { expected: B } });
    expect(r.out).toEqual({ oid: C, method: "merge" });
    expect(r).toMatchObject({
      feature: C,
      main: A,
      pullHead: C,
      revision: 2,
      packs: 1,
      receives: 0,
      pushed: [[OWNER, B, C, false]],
    });
    expect(r.calls.find((c) => c.action === "merge")?.params).toMatchObject({
      ours: B,
      theirs: A,
      method: "merge",
      fastForward: false,
      message: "Merge branch 'main' into feature\n",
      name: "octo",
    });
    expect(r.origins.get(C)?.agentId).toBe(OWNER);
  });

  it("rebases by replaying the head on the base: a forced move, each commit naming its original", async () => {
    const r = await run({
      req: { method: "rebase" },
      engine: () => made({ method: "rebase", oid: D, rewritten: [[B, D]] }),
    });
    expect(r.out).toEqual({ oid: D, method: "rebase" });
    expect(r).toMatchObject({ feature: D, pushed: [[OWNER, B, D, true]] });
    expect(r.calls.find((c) => c.action === "merge")?.params).toMatchObject({
      ours: A,
      theirs: B,
      method: "rebase",
    });
    expect(r.origins.get(D)?.origin).toBe(B);
  });

  it("refuses with GitHub's 422 what it can't do, and leaves nothing behind", async () => {
    const refused = async (g: Given, message: RegExp) => {
      const r = await run(g);
      expect(r.out).toMatchObject({
        status: 422,
        message: expect.stringMatching(message) as string,
      });
      expect(r).toMatchObject(untouched);
    };
    await refused({ req: { expected: A } }, /^expected head sha didn't match/);
    // gh looks for these very words.
    await refused(
      { engine: () => made({ conflicts: ["a.txt"], conflictsTotal: 1 }) },
      /^merge conflict between base and head$/,
    );
    await refused(
      { engine: () => made({ method: "up-to-date", oid: B }) },
      /no new commits on the base/,
    );
    // Every commit of the head is on the base already.
    await refused(
      {
        req: { method: "rebase" },
        engine: () => made({ method: "rebase", oid: A }),
      },
      /no new commits on the base/,
    );
    await refused({ head: 2002 }, /another repository/);
    await refused(
      {
        before: (a) => a.context.sql.exec("UPDATE issues SET state = 'closed'"),
      },
      /closed/,
    );
  });

  it("is refused to whoever couldn't push to the head branch, before the engine", async () => {
    const r = await run({ claims: person(OTHER, "reader") });
    expect(r.out).toMatchObject({ status: 403 });
    expect(r).toMatchObject({ ...untouched, calls: [], reserved: 0 });
  });

  it("holds the head branch's own rule: no rebase where force pushes aren't allowed, no merge commit where history is linear", async () => {
    const rule =
      (more: Partial<typeof Protection.MIGRATED>) =>
      (access: Repo.ContextAccess): void =>
        Rules.put(
          access.context.sql,
          "feature",
          {
            ...Protection.MIGRATED,
            reviews: null,
            enforceAdmins: true,
            forcePushes: false,
            ...more,
          },
          OWNER,
          T0,
        );
    const forced = await run({ req: { method: "rebase" }, before: rule({}) });
    expect(forced.out).toMatchObject({ status: 403 });
    expect(forced).toMatchObject({ ...untouched, calls: [] });
    const linear = await run({ before: rule({ linearHistory: true }) });
    expect(linear.out).toMatchObject({
      message: expect.stringMatching(/linear/) as string,
    });
    expect(linear).toMatchObject(untouched);
  });

  it("holds a path-limited writer to the pull's whole change", async () => {
    const paths = (changed: string[]) =>
      run({ claims: agent, paths: { scope: ["docs/"], changed } });
    const outside = await paths(["docs/a.md", "src/x.ts"]);
    expect(outside.out).toMatchObject({
      status: 403,
      message: expect.stringContaining("src/x.ts") as string,
    });
    expect(outside).toMatchObject({ ...untouched, reserved: 0 });
    expect(await paths(["docs/a.md"])).toMatchObject({ feature: C });
  });

  it("is a 409 when the branch moves while the engine merges: the push that moved it stands", async () => {
    const r = await run({
      engine: (access) => {
        access.context.sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/feature'",
          D,
        );
        return made();
      },
    });
    expect(r.out).toMatchObject({ status: 409 });
    expect(r).toMatchObject({ feature: D, packs: 0, garbage: 1, receives: 0 });
  });
});
