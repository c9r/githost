// `issues` hooks in the Workers runtime (pushhooks-events.ts, pushhooks-landing.ts): the Repo object
// with fake ports, and a hooks leaf that runs the real sandbox runtime on a register() written here,
// so a hook sees what githost sends and its effects go through every check. Covers: a comment by
// whoever landed the file, once however often the message runs; who sets a hook off (a stranger, a
// job, no one); what stops the file's writes (its lander's access, or the credential they landed it
// with); and a landing kept when only the config changes.
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actOf, byOf } from "./fixtures/acts.ts";
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { HookChanges } from "@githost/engine/contract";
import type { HooksService } from "@githost/hooks/client";
import { sandboxRuntime } from "@githost/hooks/sandbox";
import type {
  SandboxEventInput,
  SandboxPushedInput,
} from "@githost/hooks/types";
import { EVENTS, ISSUE_ACTIONS } from "@githost/hooks/types";
import type { Account } from "@githost/github-shapes/users";
import { webhookEvents } from "@githost/github-shapes/webhooks";
import type { Sub } from "@githost/lib/claims";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import { checkRegistered } from "../src/pushhooks/pushhooks-check.ts";
import * as PushHooksActor from "../src/pushhooks/pushhooks-actor.ts";
import * as PushHooksEvents from "../src/pushhooks/pushhooks-events.ts";
import * as PushHooksLanding from "../src/pushhooks/pushhooks-landing.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import type { Landing } from "../src/pushhooks/pushhooks.ts";
import * as PushHooksWrite from "../src/pushhooks/pushhooks-write.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import { RepoDomain } from "../src/repo/repo-domain.ts";
import type { Role } from "../src/repo/actions.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { recorded } from "../src/repo/acting.ts";

const OWNER = 11;
const STRANGER = 22;
const WRITER = 33;
const ADMIN = 44;

const PEOPLE: ReadonlyMap<number, Account> = new Map([
  [OWNER, { id: OWNER, login: "octo", type: "Organization" }],
  [STRANGER, { id: STRANGER, login: "sam", type: "User" }],
  [WRITER, { id: WRITER, login: "wren", type: "User" }],
  [ADMIN, { id: ADMIN, login: "ada", type: "User" }],
]);

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const HEAD = "3".repeat(40);
const C1 = "4".repeat(40);
const BUNDLE = "b".repeat(40);

type Register = (
  on: (event: string, a: unknown, b?: unknown) => unknown,
) => void;

/** What a hook is handed, as far as these use it. */
interface Dollar {
  comment(on: { readonly issue: number }, body: string): void;
  log(...parts: unknown[]): void;
  notify(to: string | readonly string[], text: string): void;
}
interface LabeledEvent {
  readonly event: string;
  readonly action: string;
  readonly issue: { readonly number: number; readonly title: string };
  readonly label?: { readonly name: string };
  readonly sender: { readonly login: string };
}

const onBug: Register = (on) => {
  on("issues.labeled", function triage($: Dollar, e: LabeledEvent) {
    if (e.label?.name === "bug")
      $.comment({ issue: e.issue.number }, `A bug: ${e.issue.title}`);
  });
};

interface World {
  readonly access: Repo.ContextAccess;
  readonly roles: Map<number, Reach.RoleAnswer["role"]>;
  /** Each call made outside the object, in order. */
  readonly log: string[];
  /** Make the leaf fail to answer. */
  readonly names: { down: boolean };
  readonly asked: Readonly<Record<string, unknown>>[];
  /** What a branch holds in `.githost/`, as the engine's push-hooks answers it. */
  readonly githost: { here: HookChanges["githost"] };
}

let nextRepo = 8_100;

/** Run `fn` in a private repository of OWNER's, its ports faked, with `register` on its leaf. */
async function inWorld<T>(
  register: Register,
  fn: (w: World) => Promise<T>,
  visibility: Repo.Visibility = "private",
): Promise<T> {
  nextRepo += 1;
  const repoId = nextRepo;
  const stub: DurableObjectStub = env.RepoDomain.getByName(
    "r" + String(repoId),
  );
  const sub: Sub = { kind: "service", purpose: "construct", anonymous: true };
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " +
        (await testSeal({ iss: "repo", key: TEST_KEYS.repoPrivate, sub })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "flows",
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return runInDurableObject(
    stub,
    async (instance: unknown, _state: DurableObjectState) => {
      if (!(instance instanceof RepoDomain))
        throw new Error("not a RepoDomain");
      const base = instance.initContext();
      if (base === undefined) throw new Error("no repository");
      const roles = new Map<number, Reach.RoleAnswer["role"]>([
        [WRITER, "write"],
        [ADMIN, "admin"],
      ]);
      const log: string[] = [];
      const names = { down: false };
      const asked: Readonly<Record<string, unknown>>[] = [];
      const githost: World["githost"] = { here: undefined };
      const hooks: HooksService = {
        fetch: async (url, init) => {
          log.push("leaf");
          if (url.endsWith("/register"))
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ran: true,
                ms: 1,
                result: await sandboxRuntime().register({ register }),
              }),
            };
          const { input } = JSON.parse(init.body) as {
            readonly input: SandboxEventInput & SandboxPushedInput;
          };
          const result = url.endsWith("/pushed")
            ? await sandboxRuntime().pushed({ register }, input)
            : await sandboxRuntime().event({ register }, input);
          return {
            ok: true,
            status: 200,
            json: async () => ({ ran: true, ms: 3, result: result as unknown }),
          };
        },
      };
      const context: Repo.Context = {
        ...base,
        ports: {
          ...base.ports,
          hooks,
          directory: {
            ...base.ports.directory,
            ids: async (logins) =>
              new Map(
                [...PEOPLE.values()].flatMap((a) =>
                  logins.includes(a.login) ? [[a.login, a.id] as const] : [],
                ),
              ),
            logins: async (ids) => {
              log.push("logins");
              return new Map(
                ids.flatMap((id) => {
                  const a = PEOPLE.get(id);
                  return a === undefined ? [] : [[id, a.login] as const];
                }),
              );
            },
          },
          tenant: {
            ...base.ports.tenant,
            roles: async (_t, q) => ({
              roles: q.accounts.flatMap((accountId) => {
                const role = roles.get(accountId) ?? null;
                return role === null ? [] : [{ repoId, accountId, role }];
              }),
            }),
            role: async (_t, q) => {
              log.push("role " + String(q.accountId));
              const role = roles.get(q.accountId) ?? null;
              return {
                role,
                inside: role !== null,
                epoch: 1,
                refs: [],
                paths: [],
                grantVersion: 0,
                grant: null,
                teams: [],
              };
            },
          },
          webhooks: {
            send: async () => {},
            names: async (ids) => {
              log.push("names");
              if (names.down) throw new Error("no names now");
              return {
                people: new Map(
                  ids.flatMap((id) => {
                    const a = PEOPLE.get(id);
                    return a === undefined ? [] : [[id, a] as const];
                  }),
                ),
                forks: new Map(),
              };
            },
          },
          engine: {
            ...noEngine,
            code: async <A>(
              _granted: unknown,
              action: string,
              params: Readonly<Record<string, unknown>>,
            ) => {
              log.push("engine " + action);
              asked.push(params);
              if (action === "push-hooks")
                return {
                  ok: true as const,
                  value: { refs: [], githost: githost.here } as A,
                };
              return { ok: false as const, status: 503, message: "down" };
            },
          },
        },
      };
      return fn({
        access: { context, claims: undefined, iss: undefined },
        roles,
        log,
        names,
        asked,
        githost,
      });
    },
  );
}

const acting = (accountId: number): Issues.Acting => ({
  actor: { accountId, ownerId: null },
  role: accountId === STRANGER ? "read" : "write",
  relation: "none",
  refs: null,
});

/** `by`, with `role` here. */
const withRole = (by: Issues.Acting, role: Role): Issues.Acting => ({
  ...by,
  role,
  act: { ...by.act, role },
});

/** `by`, with a credential that can't write contents. */
const cantPush = (by: Issues.Acting): Issues.Acting => ({
  ...by,
  act: {
    ...by.act,
    credential: { ...by.act.credential, scopes: { issues: "write" } },
  },
});

/** `who` landed it, signed in, or as `over` says. */
const landedBy = (who: number, over: Partial<Acts.Def> = {}): Landing => ({
  act: actOf(who, null, { login: PEOPLE.get(who)?.login ?? null, ...over }),
  ref: "refs/heads/main",
  old: OLD,
  new: NEW,
  pull: null,
});
const LANDED = landedBy(ADMIN);

/** Register `register` as `landing` brought it. */
async function land(
  w: World,
  register: Register,
  landing: Landing = LANDED,
): Promise<void> {
  const hooks = checkRegistered(await sandboxRuntime().register({ register }));
  if ("error" in hooks) throw new Error(hooks.error);
  const { sql } = w.access.context;
  PushHooksSql.writeRegistration(
    sql,
    {
      ref: "refs/heads/main",
      registration: {
        tree: "c".repeat(40),
        bundle: BUNDLE,
        hooks: hooks.map((h) => ({ ...h, module: "register.ts" })),
        builtins: { "keep-comments": null },
      },
      code: "the test's leaf runs the function itself",
    },
    landing,
    Date.now(),
  );
}

/** Open an issue as `who`, and label it `bug` if they may (a stranger may not). */
function bug(w: World, who: number): void {
  const now = Date.now();
  const issue = IssuesOps.openIssue(
    w.access,
    acting(who),
    { create: { title: "It breaks" }, mentions: [] },
    now,
  );
  if (who === STRANGER) return;
  IssuesOps.editIssue(
    w.access,
    acting(who),
    { number: issue.number, patch: { labels: ["bug"] }, mentions: [] },
    now,
  );
}

const queued = (w: World, type: string): PushHooksEvents.EventMessage[] =>
  w.access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
      type,
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as PushHooksEvents.EventMessage);

/** Run every reaction queued so far. */
async function react(w: World): Promise<void> {
  const all = queued(w, "pushhooks/event");
  w.access.context.sql.exec(
    "DELETE FROM actor_queue WHERE type = 'pushhooks/event'",
  );
  for (const m of all) await PushHooksEvents.receiveEvent(w.access, m);
}

const comments = (w: World): { by: number | null; body: string }[] =>
  w.access.context.sql
    .exec<{ by: number | null; body: string }>(
      "SELECT author_id AS by, body FROM issue_comments ORDER BY comment_id",
    )
    .toArray();

const runs = (w: World) =>
  PushHooksSql.selectRuns(w.access.context.sql, 50, null).map((r) => ({
    hook: r.hook,
    event: r.event,
    outcome: r.outcome,
    message: r.message,
    cause: r.cause,
  }));

describe("a hook on an issue", () => {
  it("comments as whoever landed register.ts, saying why, once however often it runs", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      bug(w, WRITER);
      const [m] = queued(w, "pushhooks/event");
      await react(w);
      const calls = w.log.splice(0);
      if (m === undefined) throw new Error("nothing queued");
      await PushHooksEvents.receiveEvent(w.access, m);
      return { comments: comments(w), runs: runs(w), calls, again: w.log };
    });
    expect(got.comments).toEqual([
      {
        by: ADMIN,
        body: "<sub>register.ts's hook triage, when wren labeled #1</sub>\n\nA bug: It breaks",
      },
    ]);
    // The opening sets off no hook on `issues.labeled`.
    expect(got.runs).toEqual([
      {
        hook: "triage",
        event: "issues.labeled",
        outcome: "pass",
        message: null,
        cause: {
          event: "issues.labeled",
          subject: { kind: "issue", number: 1 },
          by: { accountId: WRITER, login: "wren" },
        },
      },
    ]);
    // The payload's names, the leaf, whoever it writes as.
    expect(got.calls).toEqual(["names", "leaf", "role 44"]);
    expect(got.again).toEqual([]);
  });

  it("after a push comments as whoever landed register.ts, never as whoever pushed", async () => {
    const onPush: Register = (on) => {
      on("pushed", function thanks($: Dollar) {
        $.comment({ issue: 1 }, "Landed");
      });
    };
    const got = await inWorld(onPush, async (w) => {
      // wren's code; ada, an admin, only pushes.
      await land(w, onPush, landedBy(WRITER));
      bug(w, WRITER);
      const pushed = (seq: number) =>
        PushHooksActor.receivePushed(w.access, {
          type: "pushhooks/pushed",
          event: `${String(seq)}:refs/heads/main`,
          ref: "refs/heads/main",
          old: OLD,
          new: NEW,
          pusher: {
            name: "ada",
            kind: "user",
            accountId: ADMIN,
            ownerId: null,
          },
          attempt: 1,
        });
      await pushed(1);
      const first = comments(w);
      // And only while wren may: ada's own access lends the code nothing.
      w.roles.delete(WRITER);
      await pushed(2);
      return { first, after: comments(w).length, runs: runs(w) };
    });
    expect(got.first).toEqual([
      {
        by: WRITER,
        body: "<sub>register.ts's hook thanks, on ada's push</sub>\n\nLanded",
      },
    ]);
    expect(got.after).toBe(1);
    expect(got.runs[0]).toMatchObject({ hook: "thanks", outcome: "threw" });
    expect(got.runs[0]?.message).toContain(
      "wren landed register.ts and may not",
    );
  });

  it("hears every action with `issues`, and what it logs is its run's message", async () => {
    const all: Register = (on) => {
      on("issues", function watch($: Dollar, e: LabeledEvent) {
        $.log(e.event, e.action, e.sender.login);
      });
    };
    const got = await inWorld(all, async (w) => {
      await land(w, all);
      bug(w, WRITER);
      await react(w);
      return { runs: runs(w).map((r) => [r.event, r.message]), log: w.log };
    });
    expect(got.runs).toEqual([
      ["issues.labeled", "watch: issues.labeled labeled wren"],
      ["issues.opened", "watch: issues.opened opened wren"],
    ]);
    // A hook that writes nothing asks about no one's access.
    expect(got.log.filter((l) => l.startsWith("role"))).toEqual([]);
  });

  it("hears a stranger only when it says from: anyone; told so once", async () => {
    const both: Register = (on) => {
      on("issues.opened", function ours($: Dollar) {
        $.log("heard");
      });
      on(
        "issues.opened",
        { from: "anyone" },
        function everyones($: Dollar, e: LabeledEvent) {
          $.comment({ issue: e.issue.number }, "Thanks");
        },
      );
    };
    const got = await inWorld(both, async (w) => {
      await land(w, both);
      bug(w, STRANGER);
      bug(w, STRANGER);
      await react(w);
      return { runs: runs(w), comments: comments(w) };
    });
    expect(got.runs.filter((r) => r.hook === "ours")).toMatchObject([
      {
        outcome: "skipped",
        message: expect.stringContaining('add from: "anyone"') as unknown,
      },
    ]);
    expect(
      got.runs.filter((r) => r.hook === "everyones").map((r) => r.outcome),
    ).toEqual(["pass", "pass"]);
    expect(got.comments.map((c) => c.by)).toEqual([ADMIN, ADMIN]);
  });

  it("tells who it names, but whoever did it, in words that wake no agent", async () => {
    const tells: Register = (on) => {
      on("issues.opened", function tell($: Dollar, e: LabeledEvent) {
        $.notify(["ada", "wren", "sam"], "look at #" + String(e.issue.number));
      });
    };
    const got = await inWorld(tells, async (w) => {
      await land(w, tells);
      bug(w, WRITER);
      await react(w);
      return w.access.context.sql
        .exec<{ dest: string; event: string }>(
          "SELECT dest, event FROM replication_out WHERE dest LIKE 'inbox:%' AND event LIKE '%look at%'",
        )
        .toArray()
        .map((r) => ({
          to: r.dest.split("@")[0],
          delivery: (JSON.parse(r.event) as { delivery: Inbox.Delivery })
            .delivery,
        }));
    });
    // wren opened it, and sam can't read here.
    expect(got.map((d) => d.to)).toEqual([`inbox:${String(ADMIN)}`]);
    expect(got[0]?.delivery).toMatchObject({
      reason: "hook",
      // The hook's words: no one's who set it off, which is said in their place.
      actor: null,
      reach: "send",
      state: {
        now: { "said:tell": "when wren opened #1\nlook at #1" },
      },
    });
  });

  it("wakes no agent its comment tells, and says first whose comment it is", async () => {
    // An HTML comment left open hides the rest of the text, so the credit comes before it.
    const hides: Register = (on) => {
      on("issues.labeled", { name: "x<!--" }, ($: Dollar, e: LabeledEvent) => {
        $.comment({ issue: e.issue.number }, "ada says so\n\n<!--");
      });
    };
    const got = await inWorld(hides, async (w) => {
      await land(w, hides);
      bug(w, WRITER);
      const { sql } = w.access.context;
      sql.exec("DELETE FROM replication_out");
      await react(w);
      return {
        body: comments(w)[0]?.body,
        told: sql
          .exec<{ dest: string; event: string }>(
            "SELECT dest, event FROM replication_out WHERE dest LIKE 'inbox:%' ORDER BY seq",
          )
          .toArray()
          .map((r) => ({
            to: r.dest.split("@")[0],
            d: (JSON.parse(r.event) as { delivery: Inbox.Delivery }).delivery,
          }))
          .filter((r) => !r.d.look)
          .map((r) => [r.to, r.d.reach]),
      };
    });
    expect(got.body).toBe(
      "<sub>register.ts's hook x\ufffd\ufffd--, when wren labeled #1</sub>\n\nada says so\n\n<!--",
    );
    expect(got.told).toEqual([[`inbox:${String(WRITER)}`, "send"]]);
  });

  it("isn't set off by githost itself or a CI job, even with from: anyone", async () => {
    const any: Register = (on) => {
      on("issues", { from: "anyone" }, function watch() {});
    };
    const got = await inWorld(any, async (w) => {
      await land(w, any);
      bug(w, -1);
      const before = queued(w, "pushhooks/event").length;
      bug(w, STRANGER);
      return [before, queued(w, "pushhooks/event").length];
    });
    expect(got).toEqual([0, 1]);
  });

  it("never sets another off with its comment", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      bug(w, WRITER);
      await react(w);
      return [comments(w).length, queued(w, "pushhooks/event").length];
    });
    expect(got).toEqual([1, 0]);
  });

  it("runs again later when the names it needs aren't there yet, and says so after the last try", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      w.names.down = true;
      bug(w, WRITER);
      await react(w);
      const [next] = queued(w, "pushhooks/event");
      const early = runs(w);
      if (next === undefined) throw new Error("not tried again");
      await PushHooksEvents.receiveEvent(w.access, { ...next, attempt: 11 });
      return { attempt: next.attempt, early, runs: runs(w) };
    });
    expect(got.attempt).toBe(2);
    expect(got.early).toEqual([]);
    expect(got.runs).toMatchObject([
      {
        outcome: "threw",
        message: expect.stringMatching(
          /^failed after 11 tries: no names now/,
        ) as unknown,
      },
    ]);
  });
});

describe("what register.ts may write", () => {
  /** Label a bug with the file landed so: the run's message, and whether it commented. */
  const attempt = (
    landing: Landing,
    change: (w: World) => void = () => {},
  ): Promise<{ message: string | null; commented: boolean }> =>
    inWorld(onBug, async (w) => {
      await land(w, onBug, landing);
      change(w);
      bug(w, WRITER);
      await react(w);
      const [run] = runs(w);
      return {
        message: run?.message ?? null,
        commented: comments(w).length > 0,
      };
    });
  const token = (scopes: Readonly<Record<string, "read" | "write">>): Landing =>
    landedBy(ADMIN, {
      credential: { kind: "token", id: "t-1", scopes, refs: [], paths: [] },
    });

  it("is what whoever landed it could do now", async () => {
    const ok = await attempt(LANDED);
    expect(ok.commented).toBe(true);
    const gone = await attempt(LANDED, (w) => {
      w.roles.delete(ADMIN);
    });
    expect(gone.commented).toBe(false);
    expect(gone.message).toContain("ada landed register.ts and may not");
  });

  it("is nothing as someone removed, though anyone may comment on a public repository", async () => {
    const as = (gone: number) =>
      inWorld(
        onBug,
        async (w) => {
          await land(w, onBug);
          w.roles.delete(gone);
          bug(w, WRITER);
          await react(w);
          return [comments(w).length, runs(w)[0]?.message ?? ""] as const;
        },
        "public",
      );
    const [byAda, why] = await as(ADMIN);
    expect(byAda).toBe(0);
    expect(why).toContain("ada landed register.ts and may not comment here");
    expect((await as(STRANGER))[0]).toBe(1);
  });

  it("is within the credential it was landed with", async () => {
    const without = await attempt(token({ contents: "write" }));
    expect(without.commented).toBe(false);
    expect(without.message).toContain("a token without issues: write");
    const reads = await attempt(token({ contents: "write", issues: "read" }));
    expect(reads.commented).toBe(false);
    const with_ = await attempt(token({ contents: "write", issues: "write" }));
    expect(with_.commented).toBe(true);
    // Landed by no one githost can name.
    const unknown = await attempt({ ...LANDED, act: Acts.nobody });
    expect(unknown.commented).toBe(false);
  });

  it("is said to whoever lands it with a credential that can't comment", async () => {
    const { act } = token({ contents: "write" });
    const notes = await Promise.all(
      [onBug, ((on) => on("push", function p() {})) satisfies Register].map(
        async (register) => {
          const hooks = checkRegistered(
            await sandboxRuntime().register({ register }),
          );
          if ("error" in hooks) throw new Error(hooks.error);
          const reg = {
            tree: "c".repeat(40),
            bundle: BUNDLE,
            hooks: hooks.map((h) => ({ ...h, module: "register.ts" })),
            builtins: { "keep-comments": null },
          };
          return [
            PushHooksLanding.landingNote(reg, carried),
            PushHooksLanding.landingNote(reg, LANDED.carried),
          ];
        },
      ),
    );
    expect(notes).toEqual([
      [expect.stringContaining("without issues: write"), null],
      [null, null],
    ]);
  });
});

describe("a landing", () => {
  it("stays register.ts's own when someone changes only the config, and goes with a new one", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      const { sql } = w.access.context;
      const stored = PushHooksSql.selectRegistration(sql);
      if (stored === null) throw new Error("nothing registered");
      const write = (bundle: string, code: string | null) => {
        PushHooksSql.writeRegistration(
          sql,
          {
            ref: "refs/heads/main",
            registration: { ...stored.registration, bundle },
            code,
          },
          landedBy(WRITER),
          Date.now(),
        );
        return PushHooksSql.selectLanding(sql)?.act.login;
      };
      return [write(BUNDLE, null), write("d".repeat(40), "new")];
    });
    expect(got).toEqual(["ada", "wren"]);
  });
});

describe("making another branch the default", () => {
  const TREE = "d".repeat(40);
  /** ada, with the branch `next` at NEW and main at OLD. */
  const ready = (w: World): Repo.ContextAccess => {
    const { sql } = w.access.context;
    for (const [name, oid] of [
      ["refs/heads/main", OLD],
      ["refs/heads/next", NEW],
    ] as const)
      RefsSql.apply(
        sql,
        [{ name, old: ZERO_OID, new: oid }],
        { by: null, kind: "user", reason: "push", session: null, chain: [] },
        1,
        false,
      );
    return {
      ...w.access,
      iss: "auth",
      claims: {
        kind: "user",
        id: ADMIN,
        login: "ada",
        token: null,
        owner: null,
        chain: [],
        grantVersion: null,
        credential: { kind: "signed-in" },
        session: null,
      },
    };
  };

  it("registers its register.ts, landed by whoever switched it", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug, landedBy(WRITER));
      const access = ready(w);
      w.githost.here = {
        ref: "refs/heads/next",
        tree: TREE,
        outside: true,
        register: {
          oid: "e".repeat(40),
          source: "export function register() {}",
        },
      };
      const s = await PushHooksWrite.judgeSwitch(access, "next", 5);
      if ("refused" in s) throw new Error(s.refused);
      PushHooksWrite.commitSwitch(access, s, LANDED.act, 5);
      const { sql } = access.context;
      return {
        asked: w.asked[0],
        tree: PushHooksSql.selectRegistration(sql)?.registration.tree,
        landed: PushHooksSql.selectLanding(sql),
      };
    });
    expect(got.asked).toEqual({
      commands: [["refs/heads/next", ZERO_OID, NEW]],
      head: ["refs/heads/next"],
    });
    expect(got.tree).toBe(TREE);
    expect(got.landed).toMatchObject({
      act: { accountId: ADMIN, login: "ada" },
      ref: "refs/heads/next",
      old: OLD,
      new: NEW,
    });
  });

  it("leaves no hooks when it has none, and is refused when they don't load", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      const access = ready(w);
      w.githost.here = {
        ref: "refs/heads/next",
        tree: TREE,
        outside: true,
        register: { oid: "e".repeat(40), source: "export const = 1" },
      };
      const broken = await PushHooksWrite.judgeSwitch(access, "next", 5);
      w.githost.here = undefined;
      const s = await PushHooksWrite.judgeSwitch(access, "next", 5);
      if ("refused" in s) throw new Error(s.refused);
      PushHooksWrite.commitSwitch(access, s, LANDED.act, 5);
      return [broken, PushHooksSql.selectRegistration(access.context.sql)];
    });
    expect(got).toEqual([
      {
        refused: expect.stringContaining(
          "next's hooks can't be registered",
        ) as unknown,
      },
      null,
    ]);
  });
});

describe("an event's name", () => {
  it("is GitHub's, for each thing that happens to an issue, in the sandbox too", async () => {
    for (const action of ISSUE_ACTIONS)
      expect(
        webhookEvents({
          type: "issues." + action,
          subject: { kind: "issue", id: "1" },
          payload: {},
        }),
      ).toEqual([{ event: "issues", action }]);
    const every: Register = (on) => {
      for (const e of EVENTS) on(e, { name: e }, () => {});
    };
    const got = checkRegistered(
      await sandboxRuntime().register({ register: every }),
    );
    expect("error" in got ? got.error : got.map((h) => h.event)).toEqual([
      ...EVENTS,
    ]);
  });

  it("says what a matcher for it can have", async () => {
    const said = async (register: Register) =>
      checkRegistered(await sandboxRuntime().register({ register }));
    expect(
      await said((on) => {
        on("issues.labelled", () => {});
      }),
    ).toMatchObject({
      error: expect.stringContaining("issues.labeled") as unknown,
    });
    expect(
      await said((on) => {
        on("issues.labeled", { paths: ["**"] }, () => {});
      }),
    ).toEqual({
      error: 'matcher key "paths": a matcher for issues.labeled has from, name',
    });
    expect(
      await said((on) => {
        on("issues.labeled", { from: "everyone" }, () => {});
      }),
    ).toMatchObject({
      error: expect.stringContaining('from: "anyone"') as unknown,
    });
  });
});
