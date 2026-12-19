// `issues` hooks in the Workers runtime (pushhooks-events.ts, pushhooks-landing.ts): the Repo object
// with fake ports, and a hooks leaf that runs the real sandbox runtime on a register() written here,
// so a hook sees what githost sends and its effects go through every check. Covers: a comment by
// the repository's mods bot, once however often the message runs; who sets a hook off (a stranger, a
// job, no one); what stops the file's writes (its own permissions, or no one known to answer for it);
// and a landing kept when only the config changes.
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
import { AGENT_IDS, MODS_ID } from "@githost/directory/read";
import type { HookChanges } from "@githost/engine/contract";
import type { HooksService } from "@githost/hooks/client";
import { sandboxRuntime } from "@githost/hooks/sandbox";
import type { SandboxEventInput } from "@githost/hooks/types";
import { EVENTS } from "@githost/hooks/types";
import type { Account } from "@githost/github-shapes/users";
import { WEBHOOK_EVENTS } from "@githost/github-shapes/webhooks";
import type * as Events from "../src/events/events.ts";
import * as RecordEvent from "../src/events/record.ts";
import type { Sub } from "@githost/lib/claims";
import * as OverlapsSql from "../src/overlaps/overlaps-sql.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import { applyAspectMigrations } from "@githost/lib/migrate";
import {
  checkReactions,
  checkRegistered,
  registrationProblem,
} from "../src/pushhooks/pushhooks-check.ts";
import * as PushHooksEffects from "../src/pushhooks/pushhooks-effects.ts";
import * as PushHooksEvents from "../src/pushhooks/pushhooks-events.ts";
import * as PushHooks from "../src/pushhooks/pushhooks.ts";
import { routePushHooks } from "../src/pushhooks/pushhooks-http.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import * as PushHooksStart from "../src/pushhooks/pushhooks-start.ts";
import * as Inbound from "@githost/lib/inbound";
import type { Landing, Listing } from "../src/pushhooks/pushhooks.ts";
import * as PushHooksWrite from "../src/pushhooks/pushhooks-write.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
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
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const OWNER = 11;
const STRANGER = 22;
const WRITER = 33;
const ADMIN = 44;
const FIXER = 55;
const HELPER = 66;
const OUTSIDE = 77;
/** An owned agent's id, which says it's one. */
const MATE = AGENT_IDS + 1;
const SCOUT = AGENT_IDS + 2;

const PEOPLE: ReadonlyMap<number, Account> = new Map([
  [OWNER, { id: OWNER, login: "octo", type: "Organization" }],
  [STRANGER, { id: STRANGER, login: "sam", type: "User" }],
  [WRITER, { id: WRITER, login: "wren", type: "User" }],
  [ADMIN, { id: ADMIN, login: "ada", type: "User" }],
  [FIXER, { id: FIXER, login: "octo/fixer", type: "Bot" }],
  [HELPER, { id: HELPER, login: "octo/helper", type: "Bot" }],
  [OUTSIDE, { id: OUTSIDE, login: "ines/bot", type: "Bot" }],
  [MATE, { id: MATE, login: "octo/mate", type: "Bot" }],
  [SCOUT, { id: SCOUT, login: "octo/scout", type: "Bot" }],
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
  /** What a push changed, as the engine's push-hooks answers it. */
  readonly changed: { refs: NonNullable<HookChanges["refs"]> };
  /** The starts put on githost-mod-start, for auth. */
  readonly sent: Inbound.ModStartMessage[];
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
      const changed: World["changed"] = { refs: [] };
      const sent: Inbound.ModStartMessage[] = [];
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
                result: await sandboxRuntime(EVENTS).register({ register }),
              }),
            };
          const { input } = JSON.parse(init.body) as {
            readonly input: SandboxEventInput;
          };
          const result = await sandboxRuntime(EVENTS).event(
            { register },
            input,
          );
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
          starts: {
            send: async (message) => {
              log.push("start");
              sent.push(message);
            },
          },
          directory: {
            ...base.ports.directory,
            codeOwners: async (_owner, names) => ({
              owner: { login: "octo", organization: true },
              ids: new Map(
                [...PEOPLE.values()].flatMap((a) =>
                  names.includes(a.login) ? [[a.login, a.id] as const] : [],
                ),
              ),
            }),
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
                countsAs: null,
                cappedBy: null,
                grantVersion: 0,
                grant: null,
                stopped: null,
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
                  value: {
                    refs: changed.refs,
                    githost: githost.here,
                  } as A,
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
        changed,
        sent,
      });
    },
  );
}

const acting = (accountId: number): Issues.Acting =>
  recorded({
    actor: { accountId, ownerId: null },
    role: accountId === STRANGER ? "read" : "write",
    relation: "none",
    act: actOf(accountId, null, {
      login: PEOPLE.get(accountId)?.login ?? null,
      role: accountId === STRANGER ? "read" : "write",
    }),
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
  /** Its `export const permissions`. */
  permissions?: unknown,
): Promise<void> {
  const hooks = checkRegistered(
    await sandboxRuntime(EVENTS).register({ register, permissions }),
  );
  if ("error" in hooks) throw new Error(hooks.error);
  const { sql } = w.access.context;
  PushHooksSql.writeRegistration(
    sql,
    {
      ref: "refs/heads/main",
      registration: {
        tree: "c".repeat(40),
        bundle: BUNDLE,
        permissions: hooks.permissions,
        hooks: hooks.hooks.map((h) => ({ ...h, module: "register.ts" })),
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

/** Take the messages of `type` off the queue. */
function take<T>(w: World, type: string): T[] {
  const { sql } = w.access.context;
  const all = sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
      type,
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as T);
  sql.exec("DELETE FROM actor_queue WHERE type = ?", type);
  return all;
}

/** Run every reaction queued so far, and then what the hooks asked for. */
async function react(w: World): Promise<void> {
  for (const m of take<PushHooksEvents.EventMessage>(w, "pushhooks/event"))
    await PushHooksEvents.receiveEvent(w.access, m);
  for (const m of take<PushHooksEffects.EffectsMessage>(w, "pushhooks/effects"))
    await PushHooksEffects.receiveEffects(w.access, m);
}

/** Something happened here, as its write records it. */
function happen(
  w: World,
  type: Events.Type,
  subject: Events.Subject,
  payload: Events.Def["payload"] = {},
  by: number = WRITER,
  standing: Events.Standing = "writer",
): void {
  RecordEvent.event(
    w.access.context,
    { type, actor: { accountId: by, ownerId: null }, subject, payload },
    Date.now(),
    byOf(w.access.context.sql, standing, { accountId: by, ownerId: null }),
  );
}

/** main moved from OLD to NEW, pushed by `by`. */
const push = (
  w: World,
  by: number,
  more: { readonly ref?: string; readonly old?: string } = {},
  standing?: Events.Standing,
): void => {
  const ref = more.ref ?? "refs/heads/main";
  happen(
    w,
    "refs.pushed",
    { kind: "ref", id: ref },
    { ref, old: more.old ?? OLD, new: NEW, forced: false, reason: "push" },
    by,
    standing,
  );
};

/** What opens a mod's comment: which mod, where, on what by whom, and who answers for it. */
const modLine = (hook: string, on: string, by: string, lander: string) =>
  `<sub>mod [${hook}](http://127.0.0.1:8787/octo/flows/blob/${LANDED.new}/.githost/register.ts) in octo/flows, on ${on} by ${by} · ${lander} answers for it</sub>`;

const comments = (w: World): { by: number | null; body: string }[] =>
  w.access.context.sql
    .exec<{ by: number | null; body: string }>(
      "SELECT author_id AS by, body FROM issue_comments ORDER BY comment_id",
    )
    .toArray();

const runs = (w: World) =>
  PushHooksSql.selectRuns(w.access.context.sql, 100, null, true).map((r) => ({
    hook: r.hook,
    event: r.event,
    outcome: r.outcome,
    message: r.message,
    cause: r.cause,
  }));

describe("a hook on an issue", () => {
  it("comments as the repository's mods, saying why and who answers, once however often it runs", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      bug(w, WRITER);
      const [m] = queued(w, "pushhooks/event");
      await react(w);
      const calls = w.log.splice(0);
      if (m === undefined) throw new Error("nothing queued");
      await PushHooksEvents.receiveEvent(w.access, m);
      const by = w.access.context.sql
        .exec<{ id: number }>("SELECT id FROM acts WHERE hook = 'triage'")
        .toArray()
        .map((r) => ActsSql.select(w.access.context.sql, r.id));
      return { comments: comments(w), runs: runs(w), calls, again: w.log, by };
    });
    expect(got.comments).toEqual([
      {
        by: MODS_ID,
        body:
          modLine("triage", "issues.labeled", "wren", "ada") +
          "\n\nA bug: It breaks",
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
          subject: { type: "issue", id: "1" },
          by: { accountId: WRITER, login: "wren" },
        },
      },
    ]);
    // The payload's names, the leaf: the bot's own permissions are asked of no one.
    expect(got.calls).toEqual(["names", "leaf"]);
    // Its act says which hook, what set it off, and whom it answers to.
    expect(got.by).toMatchObject([
      {
        accountId: MODS_ID,
        login: "githost-mods[bot]",
        chain: [ADMIN],
        role: "write",
        credential: { kind: "mod" },
        cause: expect.any(Number) as unknown,
      },
    ]);
    expect(got.again).toEqual([]);
  });

  it("after a push names whoever landed register.ts, never whoever pushed, as who answers", async () => {
    const onPush: Register = (on) => {
      on("push", function thanks($: Dollar) {
        $.comment({ issue: 1 }, "Landed");
      });
    };
    const got = await inWorld(onPush, async (w) => {
      // wren's code; ada, an admin, only pushes.
      await land(w, onPush, landedBy(WRITER));
      bug(w, WRITER);
      push(w, ADMIN);
      await react(w);
      return comments(w);
    });
    expect(got).toEqual([
      {
        by: MODS_ID,
        body: modLine("thanks", "push", "ada", "wren") + "\n\nLanded",
      },
    ]);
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
    expect(got.comments.map((c) => c.by)).toEqual([MODS_ID, MODS_ID]);
  });

  it("tells who it names, but whoever did it, as no one's words", async () => {
    const tells: Register = (on) => {
      on("issues.opened", function tell($: Dollar, e: LabeledEvent) {
        $.notify(["ada", "wren", "sam"], "look at #" + String(e.issue.number));
      });
    };
    const got = await inWorld(tells, async (w) => {
      await land(w, tells);
      bug(w, WRITER);
      await react(w);
      return ReplicationOps.pending(w.access.context)
        .filter(
          (r) => r.dest.startsWith("inbox:") && r.event.includes("look at"),
        )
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
        now: {
          "said:tell": "when wren opened #1 · ada answers for it\nlook at #1",
        },
      },
    });
  });

  it("asks the agents it names to look now, but the one that set it off, 10 times an hour", async () => {
    const asks: Register = (on) => {
      on("issues.opened", function ask($: Dollar, e: LabeledEvent) {
        $.notify(["ada", "octo/mate"], "look at #" + String(e.issue.number));
        $.comment({ issue: e.issue.number }, "@scout, @octo/mate and @ada");
      });
    };
    const reached = (w: World): Record<string, (string | null)[]> => {
      const out: Record<string, (string | null)[]> = {};
      const { sql } = w.access.context;
      for (const r of sql
        .exec<{ dest: string; event: string }>(
          "SELECT dest, event FROM replication_out WHERE dest LIKE 'inbox:%' ORDER BY seq",
        )
        .toArray()) {
        const { delivery } = JSON.parse(r.event) as {
          delivery: Inbox.Delivery;
        };
        const to = PEOPLE.get(Number(/^inbox:(\d+)/.exec(r.dest)?.[1]))?.login;
        if (to === undefined || delivery.look) continue;
        (out[`${to} ${delivery.reason}`] ??= []).push(delivery.reach ?? null);
      }
      sql.exec("DELETE FROM replication_out");
      return out;
    };
    const got = await inWorld(asks, async (w) => {
      w.roles.set(MATE, "write");
      w.roles.set(SCOUT, "write");
      await land(w, asks);
      const opened = async (who: number) => {
        bug(w, who);
        w.access.context.sql.exec("DELETE FROM replication_out");
        await react(w);
        return reached(w);
      };
      const first = await opened(WRITER);
      // Each is one ask, however often the hook names it: scout set this one off.
      const own = await opened(SCOUT);
      let last: Record<string, (string | null)[]> = {};
      // 3 so far, and 2 each: the hour's tenth is the fourth's first.
      for (let i = 0; i < 4; i += 1) last = await opened(WRITER);
      const over = await opened(WRITER);
      w.access.context.sql.exec("UPDATE push_hook_wakes SET at = at - 3600000");
      return { first, own, last, over, later: await opened(WRITER) };
    });
    const now = {
      "ada hook": ["send"],
      "octo/mate hook": ["now"],
      "octo/mate mention": ["now"],
      "octo/scout mention": ["now"],
      "ada mention": ["send"],
      "wren comment": ["send"],
    };
    expect(got.first).toEqual(now);
    expect(got.own).toMatchObject({
      "octo/mate mention": ["now"],
      "octo/scout mention": ["send"],
    });
    expect(got.last).toMatchObject({
      "octo/mate hook": ["now"],
      "octo/mate mention": ["now"],
      "octo/scout mention": ["send"],
    });
    expect(got.over).toMatchObject({
      "octo/mate hook": ["send"],
      "octo/mate mention": ["send"],
      "octo/scout mention": ["send"],
    });
    expect(got.later).toEqual(now);
  });

  it("wakes no one its comment doesn't name, and says first whose comment it is", async () => {
    // An HTML comment left open hides the rest of the text, so the credit comes before it.
    const hides: Register = (on) => {
      on("issues.labeled", { name: "x<!--" }, ($: Dollar, e: LabeledEvent) => {
        $.comment({ issue: e.issue.number }, "ada says so\n\n<!--");
      });
    };
    const got = await inWorld(hides, async (w) => {
      await land(w, hides);
      bug(w, WRITER);
      ReplicationOps.forgetPending(w.access.context);
      await react(w);
      return {
        body: comments(w)[0]?.body,
        told: ReplicationOps.pending(w.access.context)
          .filter((r) => r.dest.startsWith("inbox:"))
          .map((r) => ({
            to: r.dest.split("@")[0],
            d: (JSON.parse(r.event) as { delivery: Inbox.Delivery }).delivery,
          }))
          .filter((r) => !r.d.look)
          .map((r) => [r.to, r.d.reach]),
      };
    });
    expect(got.body).toBe(
      modLine("x\\<\\!--", "issues.labeled", "wren", "ada") +
        "\n\nada says so\n\n<!--",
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

  it("isn't set off by the check or status a CI job makes, which is no account's", async () => {
    const any: Register = (on) => {
      on("check_run", { from: "anyone" }, function check() {});
      on("status", { from: "anyone" }, function status() {});
    };
    const got = await inWorld(any, async (w) => {
      await land(w, any);
      const made = (actor: Events.Def["actor"]): number => {
        const record = (
          type: Events.Type,
          subject: Events.Subject,
          payload: Events.Def["payload"],
        ): number =>
          RecordEvent.event(
            w.access.context,
            { type, actor, subject, payload },
            Date.now(),
            byOf(w.access.context.sql, "writer"),
          );
        record(
          "checks.completed",
          { kind: "check", id: "1" },
          { name: "build", headOid: HEAD, conclusion: "success" },
        );
        record(
          "statuses.created",
          { kind: "status", id: "1" },
          { oid: HEAD, context: "build", state: "success" },
        );
        return queued(w, "pushhooks/event").length;
      };
      return [made(null), made({ accountId: WRITER, ownerId: null })];
    });
    expect(got).toEqual([0, 2]);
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
    permissions?: unknown,
  ): Promise<{ message: string | null; commented: boolean }> =>
    inWorld(onBug, async (w) => {
      await land(w, onBug, landing, permissions);
      change(w);
      bug(w, WRITER);
      await react(w);
      const [run] = runs(w);
      return {
        message: run?.message ?? null,
        commented: comments(w).length > 0,
      };
    });
  it("doesn't change when whoever landed it leaves, on a public repository too", async () => {
    const gone = await attempt(LANDED, (w) => {
      w.roles.delete(ADMIN);
    });
    expect(gone).toEqual({ message: null, commented: true });
    // Nor when it's an agent whose manager then loses their access, or which is given another.
    const agent = AGENT_IDS + 44;
    const under = landedBy(agent, { ownerId: ADMIN, chain: [WRITER, ADMIN] });
    const reassigned = await attempt(under, (w) => {
      w.roles.clear();
      w.roles.set(WRITER, "read");
    });
    expect(reassigned.commented).toBe(true);
    const shown = await inWorld(
      onBug,
      async (w) => {
        await land(w, onBug);
        w.roles.delete(ADMIN);
        bug(w, WRITER);
        await react(w);
        return comments(w).map((c) => c.by);
      },
      "public",
    );
    expect(shown).toEqual([MODS_ID]);
  });

  it("is what its permissions declare, whatever it was landed with", async () => {
    const as = (permissions: unknown, landing: Landing = LANDED) =>
      attempt(landing, undefined, permissions);
    expect((await as(undefined)).commented).toBe(true);
    expect((await as({ issues: "write" })).commented).toBe(true);
    for (const none of [{}, { issues: "read" }, { contents: "write" }]) {
      const got = await as(none);
      expect(got.commented).toBe(false);
      expect(got.message).toContain(
        "register.ts's permissions don't include issues:write",
      );
    }
    const token = landedBy(ADMIN, {
      credential: {
        kind: "token",
        id: "t-1",
        scopes: { contents: "write", workflows: "write" },
        refs: [],
        paths: [],
      },
    });
    expect((await as({ issues: "write" }, token)).commented).toBe(true);
  });

  it("is nothing while no one is known to answer for it", async () => {
    const got = await attempt({ ...LANDED, act: Acts.nobody });
    expect(got.commented).toBe(false);
    expect(got.message).toContain("doesn't know who put register.ts in place");
  });

  it("is refused as it's registered when it declares what no mod is given", async () => {
    const problem = async (permissions: unknown) => {
      const got = checkRegistered(
        await sandboxRuntime(EVENTS).register({ register: onBug, permissions }),
      );
      return "error" in got ? got.error : got.permissions;
    };
    expect(await problem({ issues: "write" })).toEqual({
      contents: "none",
      issues: "write",
      pull_requests: "none",
    });
    expect(await problem({ administration: "write" })).toContain(
      "not administration",
    );
    expect(await problem({ secrets: "read" })).toContain("not secrets");
    expect(await problem({ issues: "admin" })).toContain(
      'issues is "read", "write" or "none"',
    );
    expect(await problem("write")).toContain("permissions is an object");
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
        {
          act: Acts.nobody,
          reason: "push",
          session: null,
        },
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
  it("is accepted for every event, and every action of one", async () => {
    const every: Register = (on) => {
      // A schedule says when, and nothing else does.
      for (const e of EVENTS)
        on(
          e,
          e === "schedule" ? { name: e, every: "day" } : { name: e },
          () => {},
        );
    };
    const got = checkRegistered(
      await sandboxRuntime(EVENTS).register({ register: every }),
    );
    expect("error" in got ? got.error : got.hooks.map((h) => h.event)).toEqual([
      ...EVENTS,
    ]);
  });

  it("names the agent a hook starts in its matcher, and never from inside it", async () => {
    const starts = (matcher: object, ask: unknown): Register =>
      ((on) => {
        on("issues.labeled", matcher, function go($: Starts) {
          $.start(ask);
        });
      }) satisfies Register;
    interface Starts {
      start(ask: unknown): void;
    }
    const listed = async (matcher: object) =>
      checkRegistered(
        await sandboxRuntime(EVENTS).register({
          register: starts(matcher, {}),
        }),
      );
    expect(await listed({ start: "ines/fixer" })).toMatchObject({
      hooks: [{ name: "go", start: "ines/fixer" }],
    });
    expect(JSON.stringify(await listed({}))).not.toContain("start");
    for (const start of ["fixer", "", 7, ["ines/fixer"]])
      expect(JSON.stringify(await listed({ start }))).toContain("whole login");
    const asked = async (matcher: object, ask: unknown) => {
      const got = await sandboxRuntime(EVENTS).event(
        { register: starts(matcher, ask) },
        { event: "issues.labeled", key: "#7", payload: {}, hooks: [0] },
      );
      const [run] = checkReactions(got, ["go"], 1_000).runs;
      return run?.outcome === "pass" ? run.effects : run?.message;
    };
    const named = { start: "ines/fixer" };
    expect(await asked(named, { goal: 7, message: "Fix it" })).toEqual([
      { kind: "start", goal: 7, message: "Fix it" },
    ]);
    // An agent named inside is nobody's: it isn't read.
    expect(
      await asked(named, { message: "Fix it", agent: "ada/other" }),
    ).toEqual([{ kind: "start", goal: null, message: "Fix it" }]);
    expect(await asked({}, { message: "Fix it" })).toContain(
      "name the agent in the matcher",
    );
    expect(await asked(named, { goal: "7", message: "Fix it" })).toContain(
      "an issue's number",
    );
    expect(await asked(named, {})).toContain("the message");
  });

  it("says what a matcher for it can have", async () => {
    const said = async (register: Register) =>
      checkRegistered(await sandboxRuntime(EVENTS).register({ register }));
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
      error:
        'matcher key "paths": a matcher for issues.labeled has from, start, name',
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

/** One of the repository's events for each of GitHub's, as its write records it. */
const HAPPENINGS: readonly (readonly [
  Events.Type,
  Events.SubjectKind,
  Events.Def["payload"],
])[] = (() => {
  const each = (
    aspect: string,
    kind: Events.SubjectKind,
    actions: readonly string[],
    payload: Events.Def["payload"] = {},
  ) =>
    actions.map(
      (a) => [`${aspect}.${a}` as Events.Type, kind, payload] as const,
    );
  const ref = "refs/heads/new";
  const conversation = WEBHOOK_EVENTS.issues;
  return [
    ["refs.pushed", "ref", { ref, old: ZERO_OID, new: NEW }],
    ["refs.pushed", "ref", { ref, old: NEW, new: ZERO_OID }],
    ["repo.forked", "repo", {}],
    ["statuses.created", "status", { oid: NEW }],
    ...each("issues", "issue", conversation),
    ...each("issues", "issue", [
      "sub_issue_added",
      "sub_issue_removed",
      "parent_issue_added",
      "parent_issue_removed",
      "blocked_by_added",
      "blocked_by_removed",
      "blocking_added",
      "blocking_removed",
    ]),
    ...each("issues", "issue-comment", [
      "comment_created",
      "comment_edited",
      "comment_deleted",
    ]),
    ...each("pulls", "pull", [
      ...conversation,
      "ready_for_review",
      "converted_to_draft",
      "review_requested",
      "review_request_removed",
      "auto_merge_enabled",
      "auto_merge_disabled",
      "synchronized",
    ]),
    ...each("merge_queue", "pull", ["added", "removed"]),
    ...each("pulls", "review", ["review_submitted", "review_edited"]),
    ...each("pulls", "pull", ["review_dismissed"]),
    ...each("pulls", "review-comment", [
      "review_comment_created",
      "review_comment_edited",
      "review_comment_deleted",
      "thread_resolved",
      "thread_unresolved",
    ]),
    // Publishing is `published` and `released` (or `prereleased`); an edit may unpublish.
    ...each("releases", "release", ["created", "edited", "deleted"]),
    ["releases.published", "release", { was: { prerelease: false } }],
    ["releases.published", "release", { was: { prerelease: true } }],
    ["releases.edited", "release", { unpublished: true }],
    ...each("repo", "repo", ["created", "deleted", "transferred", "edited"]),
    ["repo.edited", "repo", { renamedFrom: "old" }],
    [
      "repo.edited",
      "repo",
      { visibilityFrom: "private", visibility: "public" },
    ],
    [
      "repo.edited",
      "repo",
      { visibilityFrom: "public", visibility: "private" },
    ],
    ...each("runs", "run", WEBHOOK_EVENTS.workflow_run),
    ...each("jobs", "job", WEBHOOK_EVENTS.workflow_job),
    ...each("suites", "suite", WEBHOOK_EVENTS.check_suite),
    ...each("checks", "check", WEBHOOK_EVENTS.check_run),
    ["budget.spent", "budget", { issue: 1, path: null, title: "Fix it" }],
    ...each(
      "issues",
      "label",
      WEBHOOK_EVENTS.label.map((a) => "label_" + a),
    ),
    ...each(
      "issues",
      "milestone",
      WEBHOOK_EVENTS.milestone.map((a) => "milestone_" + a),
    ),
    ...each("protection", "protection", WEBHOOK_EVENTS.branch_protection_rule),
    [
      "provenance.session_attached",
      "commit",
      { session: "https://claude.ai/code/session_01Hook", commits: [NEW] },
    ],
  ];
})();

describe("everything a webhook is told", () => {
  it("reaches a hook, under the same name: an event added for webhooks must be added here", async () => {
    const all: Register = (on) => {
      for (const e of Object.keys(WEBHOOK_EVENTS))
        on(e, { name: e }, ($: Dollar, x: { readonly event: string }) => {
          $.log(x.event);
        });
    };
    const got = await inWorld(all, async (w) => {
      await land(w, all);
      for (const [type, kind, payload] of HAPPENINGS)
        happen(w, type, { kind, id: "1" }, payload);
      await react(w);
      return runs(w).map((r) => [r.event, r.outcome, r.message]);
    });
    // Every event without an action, and every action of the rest.
    const names = Object.entries(WEBHOOK_EVENTS).flatMap(([e, actions]) =>
      actions.length === 0 ? [e] : actions.map((a) => `${e}.${a}`),
    );
    expect(new Set(got.map(([event]) => event))).toEqual(new Set(names));
    for (const [event, outcome, message] of got)
      expect([outcome, message]).toEqual([
        "pass",
        `${String(event).split(".")[0] ?? ""}: ${String(event)}`,
      ]);
  });

  it("says who and what in a comment, whatever it was about", async () => {
    const says: Register = (on) => {
      for (const e of ["issue_comment", "pull_request", "create", "push"])
        on(e, { name: e }, ($: Dollar) => {
          $.comment({ issue: 1 }, "Noted");
        });
    };
    const got = await inWorld(says, async (w) => {
      await land(w, says);
      bug(w, WRITER);
      IssuesOps.commentOn(
        w.access,
        acting(WRITER),
        { number: 1, body: "Me too", mentions: [] },
        Date.now(),
      );
      push(w, WRITER, { ref: "refs/heads/new", old: ZERO_OID });
      await react(w);
      return {
        said: comments(w)
          .slice(1)
          .map((c) => c.body.split("\n")[0]),
        // Its own comments set nothing off.
        after: queued(w, "pushhooks/event").length,
      };
    });
    expect(got.said).toEqual([
      modLine("issue\\_comment", "issue\\_comment.created", "wren", "ada"),
      modLine("push", "push", "wren", "ada"),
      modLine("create", "create", "wren", "ada"),
    ]);
    expect(got.after).toBe(0);
  });
});

describe("a file registered before `push` was the webhook's", () => {
  it("keeps working: a refusing `push` is `pre-receive`, and a `pushed` reaction is `push`", async () => {
    const got = await inWorld(
      () => undefined,
      (w) => {
        const { storage, sql } = w.access.context;
        sql.exec("DROP TABLE push_hook_spent");
        sql.exec("ALTER TABLE push_hook_runs DROP COLUMN draft");
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'pushhooks' AND version = 4",
        );
        PushHooksSql.writeRegistration(
          sql,
          {
            ref: "refs/heads/main",
            registration: {
              tree: OLD,
              bundle: NEW,
              permissions: null,
              hooks: [
                {
                  module: "register.ts",
                  name: "freeze",
                  event: "push",
                  ref: null,
                  paths: null,
                  content: false,
                  partial: false,
                  work: false,
                  catches: false,
                  from: null,
                },
                {
                  module: "register.ts",
                  name: "tell",
                  // Gone since: only an old registration has it.
                  event: "pushed" as "push",
                  ref: null,
                  paths: null,
                  content: false,
                  partial: false,
                  work: false,
                  catches: false,
                  from: null,
                },
              ],
            },
            code: "export function register() {}",
          },
          landedBy(OWNER),
          1,
        );
        applyAspectMigrations(storage, PushHooksSql.migrations);
        const stored = PushHooksSql.selectRegistration(sql);
        return Promise.resolve(
          stored === null
            ? null
            : {
                problem: registrationProblem(stored.registration),
                events: stored.registration.hooks.map((h) => [h.name, h.event]),
              },
        );
      },
    );
    expect(got).toEqual({
      problem: null,
      events: [
        ["freeze", "pre-receive"],
        ["tell", "push"],
      ],
    });
  });
});

describe("a push", () => {
  const onPaths: Register = (on) => {
    on(
      "push",
      { ref: "refs/heads/main", paths: ["docs/**"], content: true },
      function docs(
        $: Dollar,
        e: {
          readonly after: string;
          readonly pulls: readonly unknown[];
          readonly changes: readonly { path: string; new?: string }[];
        },
      ) {
        $.log(
          e.after.slice(0, 4),
          e.pulls.length,
          ...e.changes.map((c) => c.path + "=" + String(c.new)),
        );
      },
    );
  };
  const change = (path: string, m: number[]) => ({
    path,
    status: "M" as const,
    m,
    new: "text",
  });

  it("is seen by a hook on its branch and paths, with only those changes", async () => {
    const got = await inWorld(onPaths, async (w) => {
      await land(w, onPaths);
      w.changed.refs = [
        {
          ref: "refs/heads/main",
          changes: [change("docs/a.md", [0]), change("src/a.ts", [])],
        },
      ];
      push(w, WRITER);
      push(w, WRITER, { ref: "refs/heads/side" });
      const waiting = queued(w, "pushhooks/event").length;
      await react(w);
      const heard = runs(w);
      w.changed.refs = [
        { ref: "refs/heads/main", changes: [change("src/a.ts", [])] },
      ];
      push(w, WRITER);
      await react(w);
      return { waiting, heard, after: runs(w).length };
    });
    expect(got.waiting).toBe(1);
    expect(got.heard.map((r) => [r.outcome, r.message, r.cause])).toEqual([
      ["pass", "docs: 2222 0 docs/a.md=text", undefined],
    ]);
    expect(got.after).toBe(1);
  });

  it("too large to see whole is said, not half shown, unless the hook takes part of one", async () => {
    const part: Register = (on) => {
      onPaths(on);
      on(
        "push",
        { paths: ["**"], partial: true },
        function some($: Dollar, e: { readonly truncated: boolean }) {
          $.log("truncated", e.truncated);
        },
      );
    };
    const got = await inWorld(part, async (w) => {
      await land(w, part);
      w.changed.refs = [
        {
          ref: "refs/heads/main",
          changes: [change("docs/a.md", [0, 1])],
          cut: [0, 1],
        },
      ];
      push(w, WRITER);
      await react(w);
      return runs(w).map((r) => [r.hook, r.outcome, r.message]);
    });
    expect(got).toEqual([
      ["some", "pass", "some: truncated true"],
      [
        "docs",
        "cut",
        expect.stringContaining("couldn't see all of this push") as unknown,
      ],
    ]);
  });
});

describe("one push of many issue files", () => {
  it("lets a hook notify at most 50 times over the whole push, not 50 an issue", async () => {
    const onOpened: Register = (on) => {
      on("issues.opened", function tell($: Dollar, e: LabeledEvent) {
        $.notify("ada", "opened #" + String(e.issue.number));
      });
    };
    const got = await inWorld(onOpened, async (w) => {
      const now = Date.now();
      // The issues first, before any hook hears: then one push raises an opened event for each.
      const numbers = Array.from(
        { length: 150 },
        (_, i) =>
          IssuesOps.openIssue(
            w.access,
            acting(WRITER),
            { create: { title: `Issue ${String(i)}` }, mentions: [] },
            now,
          ).number,
      );
      await land(w, onOpened);
      for (const n of numbers)
        happen(
          w,
          "issues.opened",
          { kind: "issue", id: String(n) },
          { file: `issues/${String(n)}.md`, commit: HEAD, push: HEAD },
        );
      await react(w);
      return {
        told: ReplicationOps.pending(w.access.context).filter(
          (r) => r.dest.startsWith("inbox:") && r.event.includes("opened #"),
        ).length,
        // More than a page of them: read whole.
        runs: w.access.context.sql
          .exec<{ message: string | null }>(
            "SELECT message FROM push_hook_runs WHERE hook = 'tell'",
          )
          .toArray(),
      };
    });
    expect(got.runs).toHaveLength(150);
    expect(got.told).toBe(PushHooks.EFFECTS_PER_CAUSE);
    expect(
      got.runs.filter((r) => r.message?.startsWith("did nothing") === true),
    ).toHaveLength(150 - PushHooks.EFFECTS_PER_CAUSE);
  });
});

describe("a build", () => {
  const onBuilt: Register = (on) => {
    on("workflow_job.completed", function built($: Dollar) {
      $.notify("wren", "done");
    });
  };
  /** Jobs of run 1 that finished, begun by WRITER. */
  const finish = (w: World, jobs: number, standing: Events.Standing): void => {
    for (let i = 0; i < jobs; i++)
      happen(
        w,
        "jobs.completed",
        { kind: "job", id: String(i + 1) },
        {
          workflow_job: { id: i + 1, run_id: 1, head_sha: HEAD, name: "test" },
          sender: { login: "wren" },
        },
        WRITER,
        standing,
      );
  };
  const told = (w: World): string[] =>
    ReplicationOps.pending(w.access.context)
      .filter((r) => r.dest.startsWith("inbox:") && r.event.includes("done"))
      .map((r) => r.dest.split("@")[0] ?? "");

  it("tells whoever began it, which another act of theirs wouldn't", async () => {
    const got = await inWorld(onBuilt, async (w) => {
      await land(w, onBuilt);
      finish(w, 1, "writer");
      await react(w);
      return { told: told(w), runs: runs(w) };
    });
    expect(got.told).toEqual([`inbox:${String(WRITER)}`]);
    expect(got.runs[0]?.cause).toEqual({
      event: "workflow_job.completed",
      subject: { type: "workflow_job", id: "1" },
      by: { accountId: WRITER, login: "wren" },
    });
  });

  it("of a stranger's code reaches only hooks that hear anyone, and a hook's own reaches none", async () => {
    const got = await inWorld(onBuilt, async (w) => {
      await land(w, onBuilt);
      finish(w, 1, "mod");
      const mod = queued(w, "pushhooks/event").length;
      finish(w, 2, "stranger");
      await react(w);
      return { mod, told: told(w), runs: runs(w) };
    });
    expect(got.mod).toBe(0);
    expect(got.told).toEqual([]);
    expect(got.runs).toMatchObject([
      {
        outcome: "skipped",
        message: expect.stringContaining(
          "runs code from someone who can't write here",
        ) as unknown,
      },
    ]);
  });

  it("has one limit on what a hook does, over all its jobs", async () => {
    const got = await inWorld(onBuilt, async (w) => {
      await land(w, onBuilt);
      finish(w, 51, "writer");
      await react(w);
      return runs(w).map((r) => [r.outcome, r.message]);
    });
    expect(got).toHaveLength(51);
    expect(got.filter(([o]) => o === "pass")).toHaveLength(50);
    expect(got[0]).toEqual([
      "threw",
      expect.stringContaining("at most 50 times about one commit's builds"),
    ]);
  });
});

describe("a draft release", () => {
  const onRelease: Register = (on) => {
    on("release", function seen($: Dollar, e: { readonly action: string }) {
      $.log(e.action);
    });
  };
  const draft = (w: World, is: boolean): void => {
    happen(
      w,
      "releases.created",
      { kind: "release", id: "1" },
      { tag: "v1", was: { draft: is } },
    );
  };
  const heard = (permissions: unknown, is: boolean) =>
    inWorld(onRelease, async (w) => {
      await land(w, onRelease, LANDED, permissions);
      draft(w, is);
      await react(w);
      return runs(w).map((r) => [r.outcome, r.message]);
    });

  it("is heard only by mods that may write here, as who else sees one", async () => {
    expect(await heard(undefined, true)).toEqual([["pass", "seen: created"]]);
    expect(await heard({ issues: "write" }, true)).toEqual([
      [
        "skipped",
        expect.stringContaining("permissions don't include contents: write"),
      ],
    ]);
    // Published, anyone who reads the repository sees it.
    expect(await heard({ issues: "write" }, false)).toEqual([
      ["pass", "seen: created"],
    ]);
  });

  it("has its runs listed only for those who can write, and no tag in its hook's words", async () => {
    const says: Register = (on) => {
      on("release", function tell($: Dollar) {
        $.notify("ada", "look");
      });
    };
    const got = await inWorld(
      says,
      async (w) => {
        await land(w, says);
        draft(w, true);
        await react(w);
        const listed = async (who: number): Promise<number> => {
          const response = await routePushHooks(
            {
              ...w.access,
              iss: "auth",
              claims: {
                kind: "user",
                id: who,
                login: PEOPLE.get(who)?.login ?? "",
                owner: null,
                chain: [],
                token: null,
                grantVersion: null,
                credential: { kind: "signed-in" },
                session: null,
              },
            },
            {
              env,
              url: new URL("https://repo/push-hooks"),
              path: "/push-hooks",
              request: new Request("https://repo/push-hooks"),
            },
          );
          expect(response.status).toBe(200);
          return (await response.json<Listing>()).runs.length;
        };
        return {
          stranger: await listed(STRANGER),
          writer: await listed(WRITER),
          said: ReplicationOps.pending(w.access.context)
            .filter(
              (r) => r.dest.startsWith("inbox:") && r.event.includes("look"),
            )
            .map((r) => r.event),
        };
      },
      "public",
    );
    expect(got.stranger).toBe(0);
    expect(got.writer).toBe(1);
    expect(got.said).toHaveLength(1);
    expect(got.said[0]).toContain("when wren created a draft release");
    expect(got.said[0]).not.toContain("v1");
  });
});

describe("a hook that starts an agent", () => {
  const onBugStart: Register = (on) => {
    on(
      "issues.labeled",
      { start: "octo/fixer" },
      function fix($: Starts, e: Labeled) {
        if (e.label?.name === "bug")
          $.start({ goal: e.issue.number, message: "Find the cause." });
      },
    );
  };
  interface Starts {
    start(ask: { goal: number; message: string }): void;
  }
  interface Labeled {
    readonly label?: { readonly name: string };
    readonly issue: { readonly number: number };
  }
  /** Run the starts queued so far: each to auth's queue. */
  const starting = async (w: World): Promise<void> => {
    for (const m of take<PushHooksStart.StartMessage>(w, "pushhooks/start"))
      await PushHooksStart.receiveStart(w.access, m);
  };

  it("asks auth to start the agent its matcher names, and records auth's answer on the run once", async () => {
    await inWorld(onBugStart, async (w) => {
      await land(w, onBugStart);
      bug(w, WRITER);
      await react(w);
      await starting(w);
      expect(w.sent).toHaveLength(1);
      const [sent] = w.sent;
      expect(sent).toMatchObject({
        kind: "mod-start",
        agentId: FIXER,
        repo: { name: "octo/flows" },
        hook: "fix",
        lander: { id: ADMIN, kind: "user", login: "ada" },
        goal: 1,
        message: "Find the cause.",
        cause: {
          event: "issues.labeled",
          by: { accountId: WRITER, login: "wren" },
          brought: false,
        },
      });
      expect(Inbound.isModStartMessage(sent)).toBe(true);
      if (sent === undefined) return;
      const now = Date.now();
      PushHooksStart.answerStart(
        w.access.context,
        { key: sent.key, session: "s1", why: null },
        now,
      );
      // A repeat, or a different answer to the same key, changes nothing.
      PushHooksStart.answerStart(
        w.access.context,
        { key: sent.key, session: null, why: "no budget" },
        now,
      );
      expect(runs(w).find((r) => r.hook === "fix")).toMatchObject({
        outcome: "pass",
        message: "asked githost to start octo/fixer (session s1)",
      });
    });
  });

  it("says on the run why auth refused", async () => {
    await inWorld(onBugStart, async (w) => {
      await land(w, onBugStart);
      bug(w, WRITER);
      await react(w);
      await starting(w);
      const key = w.sent[0]?.key ?? "";
      PushHooksStart.answerStart(
        w.access.context,
        { key, session: null, why: "octo/fixer has no budget" },
        Date.now(),
      );
      expect(runs(w).find((r) => r.hook === "fix")?.message).toBe(
        "didn't start octo/fixer: octo/fixer has no budget",
      );
    });
  });

  it("never starts one for someone whose credential can't push, though the hook hears them", async () => {
    await inWorld(onBugStart, async (w) => {
      await land(w, onBugStart);
      const now = Date.now();
      const limited = cantPush(acting(WRITER));
      const issue = IssuesOps.openIssue(
        w.access,
        limited,
        { create: { title: "It breaks" }, mentions: [] },
        now,
      );
      IssuesOps.editIssue(
        w.access,
        limited,
        { number: issue.number, patch: { labels: ["bug"] }, mentions: [] },
        now,
      );
      await react(w);
      expect(queued(w, "pushhooks/start")).toEqual([]);
      // Noted on the run, which passed: the hook did what it should.
      expect(runs(w).find((r) => r.hook === "fix")).toMatchObject({
        outcome: "pass",
        message:
          "didn't start octo/fixer: wren can't push here, and only someone who can sets off a start",
      });
    });
  });

  /** What starts when the file landed so: the starts queued, and the run's message. */
  const startedBy = (
    credential: Partial<Acts.Credential>,
    over: Partial<Acts.Def> = {},
  ) =>
    inWorld(onBugStart, async (w) => {
      await land(
        w,
        onBugStart,
        landedBy(ADMIN, {
          ...over,
          credential: { ...LANDED.act.credential, ...credential },
        }),
      );
      bug(w, WRITER);
      await react(w);
      const run = runs(w).find((r) => r.hook === "fix");
      return {
        starts: queued(w, "pushhooks/start").length,
        outcome: run?.outcome,
        message: run?.message ?? "",
      };
    });
  const anAgents = { ownerId: OWNER, chain: [OWNER] };
  const granted = {
    scopes: { contents: "write", issues: "write", workflows: "write" },
  } as const;

  it.each([
    ["signed in", {}, {}],
    ["a full-access token", { kind: "token", id: "t", limited: false }, {}],
    ["an agent's session", { kind: "session", ...granted }, anAgents],
    [
      "an agent's full token, whatever its grant",
      { kind: "token", id: "t", limited: false, ...granted },
      anAgents,
    ],
  ] as const)("starts it when register.ts was landed with %s", async (...c) => {
    const got = await startedBy(c[1], c[2]);
    expect([got.starts, got.outcome]).toEqual([1, "pass"]);
    expect(got.message).not.toContain("didn't start");
  });

  it.each([
    [
      "a fine-grained token, whatever it may write",
      { kind: "token", id: "t", limited: true, ...granted },
      {},
      "a fine-grained token",
    ],
    [
      "an agent's fine-grained token",
      { kind: "token", id: "t", limited: true, ...granted },
      anAgents,
      "a fine-grained token",
    ],
    [
      "a token limited to some branches",
      { kind: "token", id: "t", limited: true, refs: [["docs/*"]] },
      {},
      "a fine-grained token",
    ],
    [
      "an agent's token, not recorded as limited or not",
      { kind: "token", id: "t", ...granted },
      anAgents,
      "didn't record whether the token",
    ],
    [
      "a connected app",
      { kind: "connector", id: "app" },
      {},
      "a connected app",
    ],
    ["a CI job's token", { kind: "job" }, {}, "no one's own credential"],
    [
      "no one githost knows",
      {},
      { accountId: null, login: null },
      "doesn't know who put register.ts in place",
    ],
  ] as const)(
    "starts nothing when register.ts was landed with %s, and the run says why",
    async (_, credential, over, why) => {
      const got = await startedBy(credential, over);
      // The hook did what it should, so its run passes.
      expect([got.starts, got.outcome]).toEqual([0, "pass"]);
      expect(got.message).toContain("didn't start octo/fixer: ");
      expect(got.message).toContain(why);
    },
  );

  it("starts at most 10 an hour from one hook", async () => {
    await inWorld(onBugStart, async (w) => {
      await land(w, onBugStart);
      for (let i = 0; i <= PushHooksStart.STARTS_PER_HOUR; i += 1)
        bug(w, WRITER);
      await react(w);
      expect(queued(w, "pushhooks/start")).toHaveLength(
        PushHooksStart.STARTS_PER_HOUR,
      );
      expect(
        runs(w)
          .filter((r) => r.message?.startsWith("didn't start") === true)
          .map((r) => r.message),
      ).toEqual([
        "didn't start octo/fixer: a hook starts at most 10 agents an hour here",
      ]);
    });
  });

  it("keeps what the hook logged and its other effects when its start is refused, saying so first", async () => {
    const onBugLog: Register = (on) => {
      on(
        "issues.labeled",
        { start: "octo/fixer" },
        function fix(
          $: Starts & {
            log(line: string): void;
            notify(to: string, text: string): void;
          },
          e: Labeled,
        ) {
          $.log("asking for a fixer");
          $.notify("ada", "a bug");
          $.start({ goal: e.issue.number, message: "Find the cause." });
        },
      );
    };
    await inWorld(onBugLog, async (w) => {
      await land(w, onBugLog);
      bug(w, WRITER);
      await react(w);
      await starting(w);
      PushHooksStart.answerStart(
        w.access.context,
        {
          key: w.sent[0]?.key ?? "",
          session: null,
          why: "octo/fixer is already running, and a mod starts only an agent that isn't",
        },
        Date.now(),
      );
      expect(runs(w).find((r) => r.hook === "fix")).toMatchObject({
        outcome: "pass",
        message:
          "didn't start octo/fixer: octo/fixer is already running, and a mod starts only an agent that isn't; fix: asking for a fixer",
      });
      // The notice went all the same.
      expect(
        ReplicationOps.pending(w.access.context).filter(
          (r) => r.dest.startsWith("inbox:") && r.event.includes("a bug"),
        ),
      ).toHaveLength(1);
    });
  });

  it("says so when its matcher names nobody githost knows", async () => {
    const onBugNobody: Register = (on) => {
      on(
        "issues.labeled",
        { start: "octo/nobody" },
        function fix($: Starts, e: Labeled) {
          $.start({ goal: e.issue.number, message: "Hello" });
        },
      );
    };
    await inWorld(onBugNobody, async (w) => {
      await land(w, onBugNobody);
      bug(w, WRITER);
      await react(w);
      await starting(w);
      expect(w.sent).toEqual([]);
      expect(runs(w).find((r) => r.hook === "fix")?.message).toBe(
        "didn't start octo/nobody: there's no such agent",
      );
    });
  });
});

describe("a hook that starts the agent the event names", () => {
  interface Starts {
    start(ask: { goal?: number; message: string; agent?: string }): void;
  }
  interface Labeled {
    readonly label?: { readonly name: string };
    readonly issue: { readonly number: number };
  }
  /** "Assign an agent and move the card to doing." */
  const onDoing =
    (agent?: string): Register =>
    (on) => {
      on(
        "issues.labeled",
        { start: { assignee: "octo/*" } },
        function go($: Starts, e: Labeled) {
          if (e.label?.name === "doing")
            $.start({
              goal: e.issue.number,
              message: "It's yours: go.",
              ...(agent === undefined ? {} : { agent }),
            });
        },
      );
    };
  const starting = async (w: World): Promise<void> => {
    for (const m of take<PushHooksStart.StartMessage>(w, "pushhooks/start"))
      await PushHooksStart.receiveStart(w.access, m);
  };
  /** An issue `by` assigned to `assignees`, then labeled doing by wren. */
  const assigned = (
    w: World,
    by: Issues.Acting,
    assignees: readonly number[],
  ): number => {
    const now = Date.now();
    const { number } = IssuesOps.openIssue(
      w.access,
      acting(WRITER),
      { create: { title: "Do it" }, mentions: [] },
      now,
    );
    IssuesOps.editIssue(
      w.access,
      by,
      { number, patch: { assignees: [...assignees] }, mentions: [] },
      now,
    );
    return number;
  };
  const doing = (w: World, number: number): void => {
    IssuesOps.editIssue(
      w.access,
      acting(WRITER),
      { number, patch: { labels: ["doing"] }, mentions: [] },
      Date.now(),
    );
  };
  /** What the run says after the start is planned and picked, and what went to auth. */
  const outcome = async (
    register: Register,
    arrange: (w: World) => void,
  ): Promise<{
    readonly message: string | null | undefined;
    readonly sent: readonly Inbound.ModStartMessage[];
  }> =>
    inWorld(register, async (w) => {
      await land(w, register);
      arrange(w);
      await react(w);
      await starting(w);
      return {
        message: runs(w).find((r) => r.hook === "go")?.message,
        sent: w.sent,
      };
    });

  it("starts the one agent a writer assigned, saying who chose it, and records auth's answer as that agent's", async () => {
    await inWorld(onDoing(), async (w) => {
      await land(w, onDoing());
      doing(w, assigned(w, acting(WRITER), [FIXER, WRITER, OUTSIDE]));
      await react(w);
      await starting(w);
      const [sent] = w.sent;
      expect(sent).toMatchObject({
        agentId: FIXER,
        picker: { id: WRITER, kind: "user", login: "wren" },
        goal: 1,
        message: "It's yours: go.",
      });
      expect(Inbound.isModStartMessage(sent)).toBe(true);
      PushHooksStart.answerStart(
        w.access.context,
        { key: sent?.key ?? "", session: "s1", why: null },
        Date.now(),
      );
      expect(runs(w).find((r) => r.hook === "go")?.message).toBe(
        "asked githost to start octo/fixer (session s1)",
      );
    });
  });

  it("refuses, saying why, when the assignment isn't a writer's other than the agent's own", async () => {
    const cases: [string, (w: World) => void][] = [
      [
        "didn't start an agent: no agent matching octo/* is assigned to #1",
        (w) => doing(w, assigned(w, acting(WRITER), [WRITER, OUTSIDE])),
      ],
      [
        // Triage may assign; it can't push, so it doesn't pick what a mod starts.
        "didn't start an agent: octo/fixer was assigned by sam, who can't push here, and only someone who can picks the agent a mod starts",
        (w) =>
          doing(w, assigned(w, withRole(acting(STRANGER), "triage"), [FIXER])),
      ],
      [
        "didn't start an agent: octo/fixer was assigned by sam, who can't push here, and only someone who can picks the agent a mod starts",
        (w) =>
          doing(
            w,
            assigned(w, cantPush(withRole(acting(STRANGER), "write")), [FIXER]),
          ),
      ],
      [
        "didn't start an agent: octo/fixer assigned itself, and a mod doesn't start an agent that picked itself",
        (w) =>
          doing(
            w,
            assigned(
              w,
              recorded({
                actor: { accountId: FIXER, ownerId: OWNER },
                role: "write",
                relation: "none",
                act: actOf(FIXER, OWNER),
              }),
              [FIXER],
            ),
          ),
      ],
      [
        "didn't start an agent: githost doesn't know who assigned octo/fixer to #1: assign it again",
        (w) => {
          const n = assigned(w, acting(WRITER), [FIXER]);
          w.access.context.sql.exec("UPDATE issue_assignees SET act = 0");
          doing(w, n);
        },
      ],
      [
        "didn't start an agent: more than one agent matching octo/* is assigned to #1 (octo/fixer, octo/helper): say which with $.start({agent})",
        (w) => doing(w, assigned(w, acting(WRITER), [FIXER, HELPER])),
      ],
    ];
    for (const [said, arrange] of cases) {
      const got = await outcome(onDoing(), arrange);
      expect(got.message).toBe(said);
      expect(got.sent).toEqual([]);
    }
  });

  it("takes the one $.start({agent}) names, of those the event names", async () => {
    const two = (w: World): void =>
      doing(w, assigned(w, acting(WRITER), [FIXER, HELPER]));
    expect((await outcome(onDoing("octo/helper"), two)).sent).toMatchObject([
      { agentId: HELPER },
    ]);
    expect((await outcome(onDoing("ines/bot"), two)).message).toBe(
      "didn't start an agent: ines/bot isn't an agent matching octo/* assigned to #1",
    );
  });

  it("still starts nothing for an act that isn't a writer's", async () => {
    const got = await outcome(onDoing(), (w) => {
      const n = assigned(w, acting(WRITER), [FIXER]);
      IssuesOps.editIssue(
        w.access,
        cantPush(acting(WRITER)),
        { number: n, patch: { labels: ["doing"] }, mentions: [] },
        Date.now(),
      );
    });
    expect(got.message).toBe(
      "didn't start an agent: wren can't push here, and only someone who can sets off a start",
    );
    expect(got.sent).toEqual([]);
  });

  it("takes an issue file's assignee by name, as the commit that assigned it was pushed", async () => {
    const got = await inWorld(onDoing(), async (w) => {
      await land(w, onDoing());
      const { sql } = w.access.context;
      const path = "issues/do-it.md";
      const n = IssuesSql.allocateNumber(sql, "file", path, Date.now());
      sql.exec(
        "INSERT INTO record_files (path, project, kind, title, front, body, body_truncated, built_from) VALUES (?, '', 'issue', 'Do it', ?, '', 0, 'x')",
        path,
        JSON.stringify({ assignees: ["octo/fixer", "@octo/helper", "wren"] }),
      );
      sql.exec(
        "INSERT INTO record_assigned (path, assignee, assigned_by, act) VALUES (?, 'octo/fixer', ?, ?), (?, 'octo/helper', ?, ?)",
        path,
        WRITER,
        ActsSql.put(sql, acting(WRITER).act),
        path,
        STRANGER,
        ActsSql.put(sql, acting(STRANGER).act),
      );
      PushHooksStart.planStart(
        w.access.context,
        {
          run: 1,
          hook: "go",
          start: { assignee: ["octo/*"] },
          goal: n,
          message: "Go",
        },
        {
          standing: "writer",
          sender: "wren",
          cause: {
            event: "issues.labeled",
            subject: { type: "issue", id: String(n) },
            by: { accountId: WRITER, login: "wren" },
          },
          brought: true,
        },
        ActsSql.put(sql, LANDED.act),
        Date.now(),
      );
      await starting(w);
      return w.sent;
    });
    expect(got).toMatchObject([
      { agentId: FIXER, picker: { id: WRITER, login: "wren" } },
    ]);
  });

  describe("on a pull request", () => {
    const onAsked: Register = (on) => {
      on(
        "pull_request.review_requested",
        { start: { reviewer: "octo/*" }, from: "anyone" },
        function go($: Starts) {
          $.start({ message: "Review it." });
        },
      );
    };
    /** A pull request from sam's fork, its author sam. */
    const forked = (w: World): number => {
      const { entity, sql } = w.access.context;
      const number = IssuesSql.allocateNumber(sql, "pull", null, 1);
      IssuesSql.insert(sql, {
        repoId: entity.repoId,
        number,
        title: "A change",
        body: "",
        author: { accountId: STRANGER, ownerId: null },
        isPull: true,
        authorRelation: "none",
        milestone: null,
        createdAt: 1,
      });
      PullsSql.insert(sql, {
        number,
        head: {
          ref: "refs/heads/change",
          oid: HEAD,
          repoId: entity.repoId + 1000,
        },
        base: { ref: "refs/heads/main", oid: OLD, repoId: entity.repoId },
        draft: false,
        maintainerCanModify: false,
        waitingOn: { kind: "reviewers", accounts: [] },
        act: Acts.nobody,
        topic: null,
      });
      return number;
    };
    const ask = (w: World, by: Issues.Acting, number: number, who: number) =>
      PullsOps.requestReviewers(
        w.access,
        by,
        { number, accounts: [who], teams: [], mode: "add" },
        Date.now(),
      );

    it("starts the reviewer a writer asked, saying it's a fork's pull request", async () => {
      const got = await outcome(onAsked, (w) => {
        ask(w, acting(WRITER), forked(w), FIXER);
      });
      expect(got.sent).toMatchObject([
        {
          agentId: FIXER,
          picker: { id: WRITER },
          cause: { event: "pull_request.review_requested", fork: true },
        },
      ]);
    });

    it("sets nothing off when the fork's author asks, and their request counts for nothing after", async () => {
      const own = await outcome(onAsked, (w) => {
        ask(w, acting(STRANGER), forked(w), FIXER);
      });
      expect(own.message).toBe(
        "didn't start an agent: sam can't push here, and only someone who can sets off a start",
      );
      expect(own.sent).toEqual([]);
      const after = await outcome(onAsked, (w) => {
        const n = forked(w);
        ask(w, acting(STRANGER), n, FIXER);
        ask(w, acting(WRITER), n, ADMIN);
      });
      expect(after.message).toBe(
        "didn't start an agent: octo/fixer was asked to review by sam, who can't push here, and only someone who can picks the agent a mod starts",
      );
    });
  });

  it("is checked as it's registered: the widest set is on the page, and fits the event", async () => {
    const listed = async (event: string, start: unknown) =>
      checkRegistered(
        await sandboxRuntime(EVENTS).register({
          register: ((on) => {
            on(event, { start }, function go() {});
          }) satisfies Register,
        }),
      );
    expect(
      await listed("issues.labeled", { assignee: "octo/*" }),
    ).toMatchObject({ hooks: [{ start: { assignee: ["octo/*"] } }] });
    expect(
      await listed("pull_request", { reviewer: ["octo/*", "ines/bot"] }),
    ).toMatchObject({
      hooks: [{ start: { reviewer: ["octo/*", "ines/bot"] } }],
    });
    const refused: [string, unknown, string][] = [
      [
        "issues.labeled",
        "assignee",
        'list them, as start: {assignee: "owner/*"}',
      ],
      ["issues.labeled", { assignee: [] }, "one to 20 agents' logins"],
      ["issues.labeled", { assignee: "octo" }, "one to 20 agents' logins"],
      ["issues.labeled", { assignee: "*/*", reviewer: "*/*" }, "one of them"],
      ["issues.labeled", { reviewer: "octo/*" }, "isn't about a pull request"],
      [
        "push",
        { assignee: "octo/*" },
        "isn't about an issue or a pull request",
      ],
    ];
    for (const [event, start, said] of refused) {
      const got = await listed(event, start);
      expect("error" in got ? got.error : got).toContain(said);
    }
  });
});

describe("a push hook that hears the other work on its paths (program #360)", () => {
  interface Work {
    readonly ref: string;
    readonly branch: string | null;
    readonly pull: number | null;
    readonly by: string | null;
    readonly paths: readonly string[];
    readonly more: number;
    readonly pushed_at: string;
  }
  interface Pushed {
    readonly work?: readonly Work[];
    readonly work_truncated?: boolean;
  }
  const line = (x: Work): string =>
    [
      x.branch ?? x.ref,
      String(x.pull),
      String(x.by),
      x.paths.join(","),
      String(x.more),
    ].join(" ");
  const onMain: Register = (on) => {
    on(
      "push",
      { ref: "refs/heads/main", work: true },
      function all($: Dollar, e: Pushed) {
        $.log(String(e.work_truncated), ...(e.work ?? []).map(line));
      },
    );
    on(
      "push",
      { ref: "refs/heads/main", paths: ["src/old.ts", "src/b.ts"], work: true },
      function renamed($: Dollar, e: Pushed) {
        $.log(...(e.work ?? []).map(line));
      },
    );
    on("push", { ref: "refs/heads/main" }, function deaf($: Dollar, e: Pushed) {
      $.log(String("work" in e));
    });
  };

  /** Pushes within the week, so the work is open (Overlaps.OPEN_MS). */
  const NOW = Date.now() - 60_000;
  /** Branches that exist here, each at `oid`. */
  const branches = (w: World, names: readonly string[]): void => {
    for (const name of names)
      RefsSql.apply(
        w.access.context.sql,
        [{ name, old: ZERO_OID, new: C1 }],
        {
          act: Acts.nobody,
          reason: "push",
          session: null,
        },
        1,
        false,
      );
  };
  const rows = (
    w: World,
    ref: string,
    paths: readonly string[],
    by: number,
    at: number,
    pull: number | null = null,
  ): boolean =>
    OverlapsSql.putMeasure(w.access.context.sql, {
      ref,
      baseRef: "main",
      headOid: C1,
      paths: [...paths].toSorted(),
      wide: null,
      pull,
      pushedAt: at,
      agentId: by,
      ownerId: null,
    });

  /** An open pull request from `flow` into main. */
  const pull = (w: World): number => {
    const { entity, sql } = w.access.context;
    const number = IssuesSql.allocateNumber(sql, "pull", null, 1);
    IssuesSql.insert(sql, {
      repoId: entity.repoId,
      number,
      title: "Flow",
      body: "",
      author: { accountId: WRITER, ownerId: null },
      isPull: true,
      authorRelation: "none",
      milestone: null,
      createdAt: 1,
    });
    PullsSql.insert(sql, {
      number,
      head: { ref: "flow", oid: C1, repoId: entity.repoId },
      base: { ref: "main", oid: OLD, repoId: entity.repoId },
      draft: false,
      maintainerCanModify: false,
      waitingOn: { kind: "reviewers", accounts: [] },
      act: Acts.nobody,
      topic: null,
    });
    return number;
  };

  it("lists each other live branch and pull request on the paths it covers, newest first, never the pusher's own", async () => {
    const got = await inWorld(onMain, async (w) => {
      await land(w, onMain);
      branches(w, [
        "refs/heads/feat",
        "refs/heads/ren",
        "refs/heads/mine",
        "refs/heads/flow",
      ]);
      const n = pull(w);
      rows(w, "refs/heads/feat", ["src/a.ts", "src/c.ts"], FIXER, NOW + 100);
      rows(w, "refs/heads/ren", ["src/old.ts"], WRITER, NOW + 200);
      rows(w, "refs/heads/flow", ["src/a.ts"], WRITER, NOW + 300, n);
      // ada's own branch, which a landing from it overlaps whole.
      rows(w, "refs/heads/mine", ["src/a.ts"], ADMIN, NOW + 400);
      w.changed.refs = [
        {
          ref: "refs/heads/main",
          changes: [
            { path: "src/a.ts", status: "M", m: [0] },
            { path: "src/b.ts", from: "src/old.ts", status: "R", m: [0, 1] },
          ],
          cut: [],
        },
      ];
      push(w, ADMIN);
      w.log.splice(0);
      await react(w);
      return { n, runs: runs(w), calls: w.log };
    });
    const said = new Map(got.runs.map((r) => [r.hook, r.message]));
    // A pull request into main is exactly who should hear main moved: one line of work or not.
    expect(said.get("all")).toBe(
      [
        "all: false",
        `flow ${String(got.n)} wren src/a.ts 0`,
        "ren null wren src/old.ts 0",
        "feat null octo/fixer src/a.ts 0",
      ].join(" "),
    );
    expect(said.get("renamed")).toBe("renamed: ren null wren src/old.ts 0");
    expect(said.get("deaf")).toBe("deaf: false");
    // One engine read for the paths, and one call for the logins of all the work.
    expect(got.calls.filter((c) => c === "logins")).toEqual(["logins"]);
    expect(got.calls.filter((c) => c === "engine push-hooks")).toEqual([
      "engine push-hooks",
    ]);
  });

  it("caps the paths it names, says how many more, and asks no one's login when there's no work", async () => {
    const one: Register = (on) => {
      on("push", { work: true }, function all($: Dollar, e: Pushed) {
        $.log(String(e.work_truncated), ...(e.work ?? []).map(line));
      });
    };
    const got = await inWorld(one, async (w) => {
      await land(w, one);
      const paths = Array.from(
        { length: 25 },
        (_, i) => `p/${String(i).padStart(2, "0")}`,
      );
      w.changed.refs = [
        {
          ref: "refs/heads/main",
          changes: paths.map((path) => ({
            path,
            status: "M" as const,
            m: [0],
          })),
          cut: [],
        },
      ];
      push(w, ADMIN);
      w.log.splice(0);
      await react(w);
      const before = { runs: runs(w), calls: w.log.splice(0) };
      branches(w, ["refs/heads/wide"]);
      rows(w, "refs/heads/wide", paths, WRITER, NOW + 100);
      push(w, ADMIN);
      await react(w);
      return { before, after: runs(w)[0]?.message };
    });
    expect(got.before.runs[0]?.message).toBe("all: false");
    expect(got.before.calls).not.toContain("logins");
    expect(got.after).toBe(
      `all: false wide null wren ${Array.from({ length: 20 }, (_, i) => `p/${String(i).padStart(2, "0")}`).join(",")} 5`,
    );
  });

  it("is a push hook's alone", async () => {
    const wrong: Register = (on) => {
      on("issues", { work: true }, function x() {});
    };
    expect(
      await sandboxRuntime(EVENTS).register({ register: wrong }),
    ).toMatchObject({
      error: expect.stringContaining("work") as unknown,
    });
  });
});
