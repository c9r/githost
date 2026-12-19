// What a push does to issue files, as issues' events (record-events.ts), over real DO SQL with a
// scripted engine: each commit's own change, as whoever githost saw push it and never its author
// line; a writer's words told from a stranger's, through a fork, a squash and a rebase; what history
// couldn't say; a state key that isn't `state`; and what raises nothing (a move, an edited comment,
// a rebuild). Nobody is told twice, the feed names the file's title, and no event is dropped.
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeRecordAnswer,
  CodeRecordCommit,
  CodeRecordFile,
  CodeRecordHistoryEntry,
  CodeRecordIssues,
  Granted,
} from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Events from "../src/events/events.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import type * as PushHooksEvents from "../src/pushhooks/pushhooks-events.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import * as RecordEvents from "../src/record/record-events.ts";
import * as RecordOps from "../src/record/record-ops.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as WebhooksBody from "../src/webhooks/webhooks-body.ts";
import * as WebhooksOps from "../src/webhooks/webhooks-ops.ts";
import type * as Refs from "../src/refs/refs.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { T0, withCollab } from "./fixtures/collab-world.ts";

const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);
const AT = 1_700_000_000_000;
const PATH = "issues/wrap.md";

const ANN = 7;
const BEN = 8;
/** Whom the commits' author lines name, which nothing here may believe. */
const FORGED = 99;
const IDS: ReadonlyMap<string, number> = new Map([
  ["ann", ANN],
  ["ben", BEN],
]);

type IssueFile = Extract<CodeRecordFile, { kind: "issue" | "comment" }>;
type Diff = Extract<CodeRecordIssues, { mode: "diff" }>;

const commit = (sha: string): CodeRecordCommit => ({
  sha,
  subject: "a change",
  at: AT,
  author: { name: "Forged", email: `${String(FORGED)}+x@noreply.127.0.0.1` },
});

const issue = (over: Partial<IssueFile> = {}): CodeRecordFile => ({
  path: PATH,
  project: "",
  kind: "issue",
  title: "Wrap the header",
  front: { state: "open" },
  body: "It overflows.",
  body_truncated: false,
  oid: "f".repeat(40),
  added_by: commit(C1),
  changed_by: commit(C1),
  ...over,
});

const comment = (name: string, over: Partial<IssueFile> = {}): CodeRecordFile =>
  issue({
    path: `issues/wrap/${name}.md`,
    kind: "comment",
    issue: PATH,
    front: {},
    body: "Seen it too.",
    ...over,
  });

const step = (
  sha: string,
  over: Partial<CodeRecordHistoryEntry> = {},
): CodeRecordHistoryEntry => ({
  subject: PATH,
  sha,
  at: AT,
  author: commit(sha).author,
  changed: {},
  body: false,
  comments: [],
  created: false,
  ...over,
});

/** A pass's answer at `at`: a rebuild of `files`, or their diff with its history (newest first). */
function answer(
  at: string,
  files: CodeRecordFile[],
  history?: Diff["history"],
  projects: readonly string[] = [""],
): CodeRecordAnswer {
  const base = { sig: "s", built_from: at, sources: {}, at: AT, files };
  return {
    githost: true,
    config: {
      tree: null,
      parsed: { keys: { issues: "issues" }, warnings: [] },
    },
    places: { from: at, sig: "p", projects: [...projects], truncated: false },
    built_from: at,
    ref: "refs/heads/main",
    status: null,
    plan: null,
    projects: [],
    projects_truncated: false,
    notes: [],
    branches: [],
    branches_total: 0,
    activity: [],
    issues:
      history === undefined
        ? { ...base, mode: "page", next: null, truncated: false }
        : { ...base, mode: "diff", history },
  };
}

interface World {
  readonly access: Repo.ContextAccess;
  /** Say `who` pushed `oids` to `ref`, as `more` says. */
  readonly pushed: (
    who: number,
    oids: readonly string[],
    ref?: string,
    more?: Partial<Refs.Write>,
  ) => void;
  /** Say pull request `number`, opened by `opener` from a fork at `head`, merged into main as `as`. */
  readonly merged: (
    number: number,
    opener: number,
    head: string,
    as: string,
  ) => void;
}

const write = (who: number) => ({
  act: actOf(who),
  reason: "push" as const,
  session: null,
});

/**
 * The index built at A over `before`, then the branch moved to B by `mover` and `after`'s pass run,
 * and every event it queued recorded: what was raised, as `[type, who, standing, about]`.
 */
async function raised(
  before: CodeRecordFile[],
  after: CodeRecordAnswer,
  prepare: (w: World) => void,
  mover = BEN,
  /** Read in the world once the events are recorded. */
  look?: (access: Repo.ContextAccess) => Promise<unknown>,
) {
  return withCollab(async (plain) => {
    const { context } = plain;
    const answers = [answer(A, before), after];
    const engine: Engine.Port = {
      ...noEngine,
      code: async <T>(_g: Granted, _a: unknown): Promise<Engine.Answer<T>> => ({
        ok: true,
        value: answers.shift() as T,
      }),
    };
    const access: Repo.ContextAccess = {
      ...plain,
      context: {
        ...context,
        ports: {
          ...context.ports,
          engine,
          directory: {
            ...context.ports.directory,
            placeholders: () => Promise.resolve(new Map()),
            codeOwners: async (_o, logins) => ({
              owner: null,
              ids: new Map(
                logins.flatMap((l) => {
                  const id = IDS.get(l);
                  return id === undefined ? [] : [[l, id] as const];
                }),
              ),
            }),
          },
        },
      },
    };
    const { sql } = context;
    const move = (old: string, to: string, who: number) =>
      context.storage.transactionSync(() =>
        RefsOps.apply(
          access,
          [{ name: "refs/heads/main", old, new: to }],
          write(who),
          T0,
          true,
        ),
      );
    move(ZERO, A, ANN);
    await RecordOps.compute(access, T0 + 1_500);
    const from = EventsSql.selectAfter(sql, 0, 500).at(-1)?.seq ?? 0;
    prepare({
      access,
      pushed: (who, oids, ref = "refs/heads/main", more = {}) => {
        ProvenanceSql.recordCommits(
          sql,
          oids,
          { ...write(who), ...more },
          1,
          T0,
          "push",
          ref,
        );
      },
      merged: (number, opener, head, as) => {
        sql.exec(
          "INSERT INTO issue_numbers (number, kind, at) VALUES (?, 'pull', 1)",
          number,
        );
        sql.exec(
          "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (?, 1, 't', ?, 'none', 'closed', 1, 1)",
          number,
          opener,
        );
        sql.exec(
          "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, merged_oid, merged_at, act) VALUES (?, 'fix', ?, 99, 'main', ?, ?, ?, 0)",
          number,
          head,
          A,
          as,
          T0,
        );
      },
    });
    move(A, B, mover);
    await RecordOps.compute(access, T0 + 3_000);
    const messages = sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = 'record/events' ORDER BY messageId",
      )
      .toArray()
      .map((r) => JSON.parse(r.payload) as RecordEvents.Message);
    const told = EventsSql.selectAfter(sql, from, 500);
    sql.exec("DELETE FROM actor_queue");
    for (const m of messages) await RecordEvents.receive(context, m);
    const queued = sql
      .exec<{ type: string; payload: string }>(
        "SELECT type, payload FROM actor_queue ORDER BY messageId",
      )
      .toArray();
    const events = messages.flatMap((m) => m.events);
    const looked = look === undefined ? undefined : await look(access);
    return {
      looked,
      messages: messages.map((m) => m.events.length),
      told: told.filter((e) => e.type === "record.file_changed").length,
      queued,
      /** Whose act each event a register.ts hook is to hear was. */
      heard: queued
        .filter((q) => q.type === "pushhooks/event")
        .map((q) =>
          EventsSql.standingOf(
            sql,
            JSON.parse(q.payload) as PushHooksEvents.EventMessage,
          ),
        ),
      outgoing: sql
        .exec<{ body: string }>("SELECT event AS body FROM replication_out")
        .toArray()
        .map((r) => r.body),
      events: events.map(({ event, by }) => [
        event.type,
        event.actor?.accountId ?? null,
        EventsSql.standingOf(sql, by),
        aboutOf(event),
      ]),
      payloads: events.map(({ event }) => event.payload),
    };
  });
}

function aboutOf(e: Events.Def): unknown {
  const { label, assignee } = e.payload;
  return typeof label === "object" && label !== null && "name" in label
    ? label["name"]
    : (assignee ?? null);
}

/** A register.ts hook's act, for ANN. */
const MOD = actOf(ANN, null, { hook: "answer" });
/** ANN's, as someone who can't push here. */
const TRIAGER = actOf(ANN, null, { role: "triage" });

describe("issue files' events", () => {
  it("are each commit's own, as whoever pushed it, whatever its author line says", async () => {
    const got = await raised(
      [],
      answer(
        B,
        [
          issue({
            front: { state: "done", labels: ["bug"], assignees: ["ann"] },
            changed_by: commit(C3),
          }),
        ],
        {
          cut: [],
          entries: [
            step(C3, { changed: { state: { old: "open", new: "done" } } }),
            step(C2, {
              body: true,
              changed: { assignees: { old: null, new: ["ann"] } },
            }),
            step(C1, {
              created: true,
              body: true,
              changed: {
                state: { old: null, new: "open" },
                labels: { old: null, new: "bug" },
              },
            }),
          ],
        },
      ),
      (w) => {
        w.pushed(ANN, [C1, C3]);
        w.pushed(BEN, [C2]);
      },
    );
    expect(got.events).toEqual([
      ["issues.opened", ANN, "writer", null],
      ["issues.labeled", ANN, "writer", "bug"],
      ["issues.edited", BEN, "writer", null],
      ["issues.assigned", BEN, "writer", ANN],
      ["issues.closed", ANN, "writer", null],
    ]);
    expect(got.payloads[0]).toMatchObject({
      title: "Wrap the header",
      file: PATH,
      commit: C1,
      push: B,
      pushed: true,
    });
  });

  it("are no writer's when githost didn't see the commit pushed here, and whoever landed it did them", async () => {
    const diff = answer(
      B,
      [issue({ front: { state: "open", labels: ["bug"] } })],
      {
        cut: [],
        entries: [
          step(C1, {
            created: true,
            body: true,
            changed: { labels: { old: null, new: ["bug"] } },
          }),
        ],
      },
    );
    const fork = await raised([], diff, () => {});
    const proposed = await raised([], diff, (w) => {
      w.pushed(ANN, [C1], "refs/for/main");
    });
    expect(fork.events).toEqual([
      ["issues.opened", BEN, "stranger", null],
      ["issues.labeled", BEN, "stranger", "bug"],
    ]);
    expect(proposed.events.map((e) => [e[1], e[2]])).toEqual([
      [ANN, "stranger"],
      [ANN, "stranger"],
    ]);
  });

  it("are raised for an issue file on a project's own branch, as whoever brought it there", async () => {
    const PROJECT = "refs/heads/project/web";
    const diff = answer(
      B,
      [
        issue({
          branch: "project/web",
          front: { state: "open", labels: ["bug"] },
        }),
      ],
      {
        cut: [],
        entries: [
          step(C1, {
            created: true,
            body: true,
            changed: { labels: { old: null, new: ["bug"] } },
          }),
        ],
      },
    );
    const pushed = await raised([], diff, (w) => {
      w.pushed(ANN, [C1], PROJECT);
    });
    // Nobody githost saw pushed it: the project branch's mover, not main's, as no writer.
    const unseen = await raised([], diff, (w) => {
      w.access.context.storage.transactionSync(() =>
        RefsOps.apply(
          w.access,
          [{ name: PROJECT, old: ZERO, new: C1 }],
          write(ANN),
          T0,
          true,
        ),
      );
    });
    expect(pushed.events).toEqual([
      ["issues.opened", ANN, "writer", null],
      ["issues.labeled", ANN, "writer", "bug"],
    ]);
    expect(unseen.events.map((e) => [e[1], e[2]])).toEqual([
      [ANN, "stranger"],
      [ANN, "stranger"],
    ]);
  });

  it("follow a rebase to whoever pushed the original", async () => {
    const diff = answer(B, [issue()], {
      cut: [],
      entries: [step(C2, { created: true, body: true })],
    });
    const seen = await raised([], diff, (w) => {
      w.pushed(ANN, [C1], "refs/heads/topic");
      ProvenanceSql.recordRewrites(
        w.access.context.sql,
        [[C1, C2]],
        write(BEN),
        2,
        T0,
        "refs/heads/main",
      );
    });
    const unseen = await raised([], diff, (w) => {
      ProvenanceSql.recordRewrites(
        w.access.context.sql,
        [[C1, C2]],
        write(BEN),
        2,
        T0,
        "refs/heads/main",
      );
    });
    expect(seen.events).toEqual([["issues.opened", ANN, "writer", null]]);
    expect(unseen.events).toEqual([["issues.opened", BEN, "stranger", null]]);
  });

  it("are the opener's of the pull request that brought a fork's commit, merged or squashed, as a stranger's", async () => {
    const CY = 9;
    const diff = (...shas: string[]) =>
      answer(B, [issue()], {
        cut: [],
        entries: shas.map((sha, i) =>
          step(sha, {
            body: true,
            created: i === shas.length - 1,
          }),
        ),
      });
    // Merged as C3 over the fork's two commits, which nobody pushed here: BEN merged, CY opened.
    const merged = await raised([], diff(C2, C1), (w) => {
      w.merged(1, CY, C2, C3);
      w.pushed(BEN, [C3]);
    });
    expect(merged.events).toEqual([
      ["issues.opened", CY, "stranger", null],
      ["issues.edited", CY, "stranger", null],
    ]);
    // Squashed as C3: the commit is BEN's own, over CY's words.
    const squashed = await raised([], diff(C3), (w) => {
      w.merged(1, CY, C2, C3);
      w.pushed(BEN, [C3]);
    });
    expect(squashed.events).toEqual([["issues.opened", CY, "stranger", null]]);
    // Squashed from a branch here: whoever pushed the branch, who could write.
    const ours = await raised([], diff(C3), (w) => {
      w.merged(1, CY, C2, C3);
      w.pushed(BEN, [C3]);
      w.pushed(ANN, [C2], "refs/heads/fix");
    });
    expect(ours.events).toEqual([["issues.opened", ANN, "writer", null]]);
    // Two openers' merged at once: the head says whose C2 is, and nothing says whose C1 is.
    const two = await raised([], diff(C2, C1), (w) => {
      w.merged(1, CY, C2, C3);
      w.merged(2, ANN, "e".repeat(40), B);
      w.access.context.sql.exec(
        "INSERT INTO pull_revisions (number, revision, head_oid, base_oid, act, at) VALUES (1, 1, ?, ?, 0, 1)",
        C2,
        A,
      );
    });
    expect(two.events).toEqual([
      ["issues.opened", BEN, "stranger", null],
      ["issues.edited", CY, "stranger", null],
    ]);
  });

  it("keep the standing the act had: a mod's, a writer's, and a stranger's githost committed for", async () => {
    const diff = answer(B, [issue()], {
      cut: [],
      entries: [step(C1, { created: true, body: true })],
    });
    const by = async (more: Partial<Refs.Write>) =>
      (
        await raised([], diff, (w) => {
          w.pushed(ANN, [C1], undefined, more);
        })
      ).events.map((e) => [e[1], e[2]]);
    expect(await by({ act: MOD, as: "issue" })).toEqual([[ANN, "mod"]]);
    expect(await by({ act: TRIAGER, as: "issue" })).toEqual([
      [ANN, "stranger"],
    ]);
    expect(await by({ as: "issue" })).toEqual([[ANN, "writer"]]);
    expect(await by({})).toEqual([[ANN, "writer"]]);
  });

  it("say whether the change was pushed with git, or committed by githost for an API or MCP act", async () => {
    const diff = answer(B, [issue()], {
      cut: [],
      entries: [step(C1, { created: true, body: true })],
    });
    const pushed = async (more: Partial<Refs.Write>) =>
      (
        await raised([], diff, (w) => w.pushed(ANN, [C1], undefined, more))
      ).payloads.map((p) => p["pushed"]);
    expect(await pushed({})).toEqual([true]);
    expect(await pushed({ as: "issue" })).toEqual([false]);
  });

  it("set off no hook when a mod wrote them, so one that answers every comment answers once", async () => {
    const heard = async (more: Partial<Refs.Write>) =>
      (
        await raised(
          [issue()],
          answer(B, [comment("new")], {
            cut: [],
            entries: [step(C1, { comments: ["issues/wrap/new.md"] })],
          }),
          (w) => {
            w.pushed(ANN, [C1], undefined, { as: "issue", ...more });
            PushHooksSql.writeRegistration(
              w.access.context.sql,
              {
                ref: "refs/heads/main",
                registration: {
                  tree: "d".repeat(40),
                  bundle: "e".repeat(40),
                  permissions: null,
                  hooks: [
                    {
                      module: "register.ts",
                      name: "answer",
                      event: "issue_comment.created",
                      ref: null,
                      paths: null,
                      content: false,
                      partial: false,
                      work: false,
                      catches: false,
                      from: "anyone",
                    },
                  ],
                },
                code: "export default 1;",
              },
              {
                act: actOf(ANN, null, { login: "ann" }),
                ref: "refs/heads/main",
                old: "0".repeat(40),
                new: "a".repeat(40),
                pull: null,
              },
              T0,
            );
          },
        )
      ).heard;
    expect(await heard({})).toEqual(["writer"]);
    expect(await heard({ act: TRIAGER })).toEqual(["stranger"]);
    expect(await heard({ act: MOD })).toEqual([]);
  });

  it("are a mod's when they can't be told apart from one", async () => {
    const got = await raised(
      [issue()],
      answer(B, [comment("new")], { cut: [], entries: [step(C1), step(C2)] }),
      (w) => {
        w.pushed(ANN, [C1], undefined, { act: MOD });
        w.pushed(BEN, [C2]);
      },
    );
    expect(got.events).toEqual([["issues.comment_created", BEN, "mod", null]]);
  });

  it("keep two people's changes to one file apart, and both", async () => {
    const got = await raised(
      [issue({ front: { state: "open", labels: ["old"] } })],
      answer(B, [issue({ front: { state: "open", labels: ["x", "y"] } })], {
        cut: [],
        entries: [
          // Made on two branches from one commit: neither says the other's.
          step(C2, {
            changed: { labels: { old: ["old"], new: ["old", "y"] } },
          }),
          step(C1, { changed: { labels: { old: ["old"], new: ["x"] } } }),
        ],
      }),
      (w) => {
        w.pushed(ANN, [C1]);
        w.pushed(BEN, [C2], "refs/heads/topic");
      },
    );
    expect(got.events).toEqual([
      ["issues.unlabeled", ANN, "writer", "old"],
      ["issues.labeled", ANN, "writer", "x"],
      ["issues.labeled", BEN, "writer", "y"],
    ]);
  });

  it("raise each change a later commit in the same pass undid, though the file ends as it began", async () => {
    // githost/githost#304: the engine lists such a file unchanged, with its commits' history.
    const front = { state: "open", labels: ["fork"] };
    const C4 = "4".repeat(40);
    const got = await raised(
      [issue({ front })],
      answer(B, [issue({ front })], {
        cut: [],
        entries: [
          step(C4, { changed: { state: { old: "done", new: "open" } } }),
          step(C3, { changed: { state: { old: "open", new: "done" } } }),
          step(C2, { changed: { labels: { old: null, new: ["fork"] } } }),
          step(C1, { changed: { labels: { old: ["fork"], new: null } } }),
        ],
      }),
      (w) => {
        w.pushed(ANN, [C1, C2, C3, C4]);
      },
    );
    expect(got.events).toEqual([
      ["issues.unlabeled", ANN, "writer", "fork"],
      ["issues.labeled", ANN, "writer", "fork"],
      ["issues.closed", ANN, "writer", null],
      ["issues.reopened", ANN, "writer", null],
    ]);
  });

  it("tell what history cut short as no writer's, done by whoever moved the branch", async () => {
    const got = await raised(
      [issue()],
      answer(B, [issue({ front: { state: "done" }, body: "Longer." })], {
        cut: [PATH],
        entries: [],
      }),
      () => {},
      ANN,
    );
    expect(got.events).toEqual([
      ["issues.edited", ANN, "stranger", null],
      ["issues.closed", ANN, "stranger", null],
    ]);
  });

  it("comment once for a new comment, and nothing for an edited one", async () => {
    const got = await raised(
      [issue(), comment("old")],
      answer(B, [comment("old", { body: "Edited." }), comment("new")], {
        cut: [],
        entries: [
          step(C2, { comments: ["issues/wrap/new.md"] }),
          step(C1, { comments: ["issues/wrap/new.md", "issues/wrap/old.md"] }),
        ],
      }),
      (w) => {
        w.pushed(ANN, [C1, C2]);
      },
    );
    expect(got.events).toEqual([
      ["issues.comment_created", ANN, "writer", null],
    ]);
    expect(got.payloads[0]).toMatchObject({
      issue: 1,
      isPull: false,
      excerpt: { text: "Seen it too.", truncated: false },
      commit: C1,
    });
  });

  it("raise nothing for a move, whose comments come with it, nor for a rebuild", async () => {
    const to = "issues/done/wrap.md";
    const moved = await raised(
      [issue(), comment("old")],
      answer(
        B,
        [
          { path: PATH, project: "", kind: "issue", deleted: true },
          {
            path: "issues/wrap/old.md",
            project: "",
            kind: "comment",
            deleted: true,
          },
          issue({ path: to }),
          comment("old", { path: "issues/done/wrap/old.md", issue: to }),
        ],
        {
          cut: [],
          entries: [
            step(C1, {
              subject: to,
              created: true,
              body: true,
              changed: { state: { old: null, new: "open" } },
              comments: ["issues/done/wrap/old.md"],
            }),
          ],
        },
      ),
      (w) => {
        w.pushed(ANN, [C1]);
      },
    );
    const rebuilt = await raised(
      [issue()],
      answer(B, [issue({ front: { state: "done" } })]),
      () => {},
    );
    expect(moved.events).toEqual([]);
    expect(rebuilt.events).toEqual([]);
  });

  it("comment for a comment added in the push that moves its issue", async () => {
    const to = "issues/done/wrap.md";
    const got = await raised(
      [issue(), comment("old")],
      answer(
        B,
        [
          { path: PATH, project: "", kind: "issue", deleted: true },
          {
            path: "issues/wrap/old.md",
            project: "",
            kind: "comment",
            deleted: true,
          },
          issue({ path: to }),
          comment("old", { path: "issues/done/wrap/old.md", issue: to }),
          comment("new", { path: "issues/done/wrap/new.md", issue: to }),
        ],
        {
          cut: [],
          entries: [
            step(C1, {
              subject: to,
              created: true,
              body: true,
              comments: ["issues/done/wrap/old.md", "issues/done/wrap/new.md"],
            }),
          ],
        },
      ),
      (w) => {
        w.pushed(ANN, [C1]);
      },
    );
    expect(got.events).toEqual([
      ["issues.comment_created", ANN, "writer", null],
    ]);
  });

  it("are issues.deleted for an issue file deleted, not moved, as whoever brought the push", async () => {
    const got = await raised(
      [issue()],
      answer(B, [{ path: PATH, project: "", kind: "issue", deleted: true }], {
        cut: [],
        entries: [],
      }),
      (w) => {
        w.pushed(ANN, [B]);
      },
      BEN,
      // What a webhook and a hook are sent: the issue as it last stood, since its file is gone.
      async (plain) => {
        const access: Repo.ContextAccess = {
          ...plain,
          context: {
            ...plain.context,
            ports: {
              ...plain.context.ports,
              webhooks: {
                ...plain.context.ports.webhooks,
                names: (ids) =>
                  Promise.resolve({
                    people: new Map(
                      ids.map((id) => [
                        id,
                        { id, login: "u" + String(id), type: "User" as const },
                      ]),
                    ),
                    forks: new Map(),
                  }),
              },
            },
          },
        };
        const ev = EventsSql.selectAfter(access.context.sql, 0, 500).find(
          (e) => e.type === "issues.deleted",
        );
        if (ev === undefined) return undefined;
        return WebhooksBody.eventBody(access, ev, WebhooksOps.eventFacts(ev), {
          event: "issues",
          action: "deleted",
        });
      },
    );
    expect(got.events).toEqual([["issues.deleted", ANN, "writer", null]]);
    expect(got.looked).toMatchObject({
      action: "deleted",
      issue: { number: 1, title: "Wrap the header", state: "open" },
    });
    expect(got.payloads[0]).toMatchObject({
      title: "Wrap the header",
      was: { number: 1, path: PATH, title: "Wrap the header" },
      file: PATH,
    });
  });

  it("judge a move between projects by each one's own closed state", async () => {
    const web = "web/issues/wrap.md";
    const schema: CodeRecordFile = {
      path: "web/issues/schema.yaml",
      project: "web",
      kind: "issue_schema",
      title: "",
      front: {},
      body: "type: object\nproperties:\n  state:\n    enum: [todo, done, shipped]\n",
      body_truncated: false,
    };
    const moved = (front: Record<string, string>) =>
      raised(
        [issue({ front: { state: "done" } }), schema],
        answer(
          B,
          [
            { path: PATH, project: "", kind: "issue", deleted: true },
            issue({ path: web, project: "web", front }),
          ],
          {
            cut: [],
            entries: [
              step(C1, {
                subject: web,
                created: true,
                body: true,
                changed: {
                  state: { old: null, new: front["state"] ?? null },
                },
              }),
            ],
          },
          ["", "web"],
        ),
        (w) => {
          w.pushed(ANN, [C1]);
        },
      );
    // Closed at the root (done), and still done in web, where shipped is closed: open again.
    expect((await moved({ state: "done" })).events).toEqual([
      ["issues.reopened", ANN, "writer", null],
    ]);
    // Closed at the root, and closed in web: nothing happened to it.
    expect((await moved({ state: "shipped" })).events).toEqual([]);
  });

  it("are an edit when only the title changed", async () => {
    const got = await raised(
      [issue()],
      answer(
        B,
        [issue({ title: "Wrap the header on phones", changed_by: commit(C2) })],
        {
          cut: [],
          // A title in front matter is no history key: the commit says nothing changed that it reads.
          entries: [step(C2)],
        },
      ),
      (w) => {
        w.pushed(ANN, [C2]);
      },
    );
    expect(got.events).toEqual([["issues.edited", ANN, "writer", null]]);
  });

  it("tell no one a second time, and name the file's title in the feed", async () => {
    const got = await raised(
      [],
      answer(
        B,
        [issue({ front: { state: "open", assignees: ["ann"] }, body: "@ben" })],
        {
          cut: [],
          entries: [
            step(C1, {
              created: true,
              body: true,
              changed: { assignees: { old: null, new: ["ann"] } },
            }),
          ],
        },
      ),
      (w) => {
        w.pushed(BEN, [C1]);
      },
    );
    // The pass's own event told them, before these were recorded.
    expect(got.told).toBe(1);
    const sent = [...got.queued.map((q) => q.payload), ...got.outgoing];
    expect(sent.filter((s) => s.includes("issues.assigned")).length).toBe(1);
    expect(
      sent.some((s) => s.includes("review/removed")),
      "an issue file is no entry of the Tenant's",
    ).toBe(false);
  });

  it("are all raised, fifty a message, however many files a push changes", async () => {
    const many = Array.from(
      { length: 120 },
      (_, n) => `issues/i${String(n)}.md`,
    );
    const got = await raised(
      [],
      answer(
        B,
        many.map((path) => issue({ path })),
        {
          cut: [],
          entries: many.map((subject) =>
            step(C1, { subject, created: true, body: true }),
          ),
        },
      ),
      (w) => {
        w.pushed(ANN, [C1]);
      },
    );
    expect(got.messages).toEqual([50, 50, 20]);
    expect(new Set(got.payloads.map((p) => p["file"])).size).toBe(120);
  });
});
