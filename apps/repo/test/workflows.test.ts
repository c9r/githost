// `issues` hooks in the Workers runtime (pushhooks-issues.ts, pushhooks-landing.ts): the Repo object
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
import type { HooksService } from "@githost/hooks/client";
import { sandboxRuntime } from "@githost/hooks/sandbox";
import type { SandboxIssueInput } from "@githost/hooks/types";
import { EVENTS, ISSUE_ACTIONS } from "@githost/hooks/types";
import type { Account } from "@githost/github-shapes/users";
import { webhookEvents } from "@githost/github-shapes/webhooks";
import type { Sub } from "@githost/lib/claims";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import type * as Issues from "../src/issues/issues.ts";
import { checkRegistered } from "../src/pushhooks/pushhooks-check.ts";
import * as PushHooksIssues from "../src/pushhooks/pushhooks-issues.ts";
import * as PushHooksLanding from "../src/pushhooks/pushhooks-landing.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import type { Landing } from "../src/pushhooks/pushhooks.ts";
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
}

let nextRepo = 8_100;

/** Run `fn` in a private repository of OWNER's, its ports faked, with `register` on its leaf. */
async function inWorld<T>(
  register: Register,
  fn: (w: World) => Promise<T>,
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
      visibility: "private",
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
      const hooks: HooksService = {
        fetch: async (_url, init) => {
          log.push("leaf");
          const body = JSON.parse(init.body) as {
            readonly input: SandboxIssueInput;
          };
          const result = await sandboxRuntime().issue({ register }, body.input);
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
            role: async (_t, q) => {
              log.push("role " + String(q.accountId));
              const role = roles.get(q.accountId) ?? null;
              return {
                role,
                inside: role !== null,
                epoch: 1,
                refs: [],
                paths: [],
                hooks: false,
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
      });
    },
  );
}

const acting = (accountId: number): Issues.Acting => ({
  actor: { accountId, ownerId: null },
  role: "write",
  relation: "none",
});

/** `by`, with `role` here. */
const withRole = (by: Issues.Acting, role: Role): Issues.Acting => ({
  ...by,
  role,
  act: { ...by.act, role },
});

/** ada landed it, signed in. */
const LANDED: Landing = {
  by: { accountId: ADMIN, ownerId: null },
  login: "ada",
  chain: [],
  carried: { kind: "signed-in", id: null, scopes: null, narrowed: false },
};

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

/** Open an issue, and label it `bug`, as `who`. */
function bug(w: World, who: number): void {
  const now = Date.now();
  const issue = IssuesOps.openIssue(
    w.access,
    acting(who),
    { create: { title: "It breaks" }, mentions: [] },
    now,
  );
  IssuesOps.editIssue(
    w.access,
    acting(who),
    { number: issue.number, patch: { labels: ["bug"] }, mentions: [] },
    now,
  );
}

const queued = (w: World, type: string): PushHooksIssues.IssueMessage[] =>
  w.access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
      type,
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as PushHooksIssues.IssueMessage);

/** Run every reaction queued so far. */
async function react(w: World): Promise<void> {
  const all = queued(w, "pushhooks/issue");
  w.access.context.sql.exec(
    "DELETE FROM actor_queue WHERE type = 'pushhooks/issue'",
  );
  for (const m of all) await PushHooksIssues.receiveIssue(w.access, m);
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
      const [m] = queued(w, "pushhooks/issue");
      await react(w);
      const calls = w.log.splice(0);
      if (m === undefined) throw new Error("nothing queued");
      await PushHooksIssues.receiveIssue(w.access, m);
      return { comments: comments(w), runs: runs(w), calls, again: w.log };
    });
    expect(got.comments).toEqual([
      {
        by: ADMIN,
        body: "A bug: It breaks\n\n<sub>register.ts's hook triage, when wren labeled #1</sub>",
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
    // Who labeled it, the payload's names, the leaf, whoever it writes as.
    expect(got.calls).toEqual(["role 33", "names", "leaf", "role 44"]);
    expect(got.again).toEqual([]);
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
    // A hook that writes nothing asks about no one's access but whoever set it off.
    expect(got.log).not.toContain("role 44");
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

  it("isn't set off by githost itself or a CI job, even with from: anyone", async () => {
    const any: Register = (on) => {
      on("issues", { from: "anyone" }, function watch() {});
    };
    const got = await inWorld(any, async (w) => {
      await land(w, any);
      bug(w, -1);
      const before = queued(w, "pushhooks/issue").length;
      bug(w, STRANGER);
      return [before, queued(w, "pushhooks/issue").length];
    });
    expect(got).toEqual([0, 2]);
  });

  it("never sets another off with its comment", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      bug(w, WRITER);
      await react(w);
      return [comments(w).length, queued(w, "pushhooks/issue").length];
    });
    expect(got).toEqual([1, 0]);
  });

  it("runs again later when the names it needs aren't there yet, and says so after the last try", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      w.names.down = true;
      bug(w, WRITER);
      await react(w);
      const [next] = queued(w, "pushhooks/issue");
      const early = runs(w);
      if (next === undefined) throw new Error("not tried again");
      await PushHooksIssues.receiveIssue(w.access, { ...next, attempt: 11 });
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
  const token = (
    scopes: Readonly<Record<string, "read" | "write">>,
  ): Landing => ({
    ...LANDED,
    carried: { kind: "token", id: "t-1", scopes, narrowed: false },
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
    ).toMatchObject({ error: expect.stringContaining("issues.labeled") });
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
    ).toMatchObject({ error: expect.stringContaining('from: "anyone"') });
  });
});
