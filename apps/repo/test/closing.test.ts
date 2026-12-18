// "Closes #n" (issues-closing.ts) over real DO SQL, with an engine that answers `log` from a list of
// commits: a move of the default branch arms one range per pusher (widened while it waits), each step
// reads one page of `new ^old` and closes the issues its commits (and a merged pull's body) name,
// crediting the merger or the pusher, and nothing else: no other repository, no pull request, nothing
// in code, no other branch.
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeEngineCommit,
  Granted,
} from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as IssuesClosing from "../src/issues/issues-closing.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as ProjectItemsSql from "../src/project-items/project-items-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Refs from "../src/refs/refs.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  queued,
  withCollab,
} from "./fixtures/collab-world.ts";

const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);

const fail = (): never => {
  throw new Error("missing");
};

const sig = { name: "Octo", email: "octo@example.com", at: T0 };
const commitOf = (oid: string, message: string): CodeEngineCommit => ({
  oid,
  tree: "f".repeat(40),
  parents: [],
  author: sig,
  committer: sig,
  message,
});

type LogParams = {
  start: string[];
  hide: string[];
  limit: number;
};

/** `commits` (newest first) as one line of history, each the parent of the one before it. */
const chain = (commits: CodeEngineCommit[]): CodeEngineCommit[] =>
  commits.map((c, i) => {
    const parent = commits[i + 1]?.oid;
    return { ...c, parents: parent === undefined ? [] : [parent] };
  });

/** Every commit `from` reaches in `commits`, itself included. */
function reach(
  commits: ReadonlyMap<string, CodeEngineCommit>,
  from: readonly string[],
): Set<string> {
  const seen = new Set<string>();
  const todo = [...from];
  for (let oid = todo.pop(); oid !== undefined; oid = todo.pop()) {
    if (seen.has(oid)) continue;
    seen.add(oid);
    todo.push(...(commits.get(oid)?.parents ?? []));
  }
  return seen;
}

/**
 * An engine whose `log` walks `commits` as git does: what `start` reaches and `hide` doesn't, in
 * the list's order (newest first; their times are equal), at most `limit`, recording each call's
 * params. `during` runs inside the read and may answer instead.
 */
function withLog(
  access: Repo.ContextAccess,
  commits: CodeEngineCommit[],
  calls: LogParams[],
  during?: (call: number) => Engine.Answer<CodeEngineCommit[]> | undefined,
): Repo.ContextAccess {
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
      if (action !== "log")
        return Promise.reject(new Error("unexpected " + action));
      const p = params as LogParams;
      calls.push(p);
      const instead = during?.(calls.length);
      if (instead !== undefined)
        return Promise.resolve(instead as Engine.Answer<T>);
      const byOid = new Map(commits.map((c) => [c.oid, c]));
      const hidden = reach(byOid, p.hide);
      const shown = reach(byOid, p.start);
      return Promise.resolve({
        ok: true,
        value: commits
          .filter((c) => shown.has(c.oid) && !hidden.has(c.oid))
          .slice(0, p.limit),
      } as Engine.Answer<T>);
    },
  };
  return {
    ...access,
    context: {
      ...access.context,
      ports: {
        ...access.context.ports,
        engine,
        directory: {
          ...access.context.ports.directory,
          placeholders: () => Promise.resolve(new Map()),
          codeOwners: () =>
            Promise.resolve({
              owner: { login: "acme", organization: true },
              ids: new Map(),
            }),
        },
      },
    },
  };
}

function move(
  access: Repo.ContextAccess,
  by: number,
  name: string,
  old: string,
  next: string,
  ownerId: number | null = null,
  over: Partial<Acts.Def> = {},
): void {
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name, old, new: next }],
      {
        act: actOf(by, ownerId, over),
        reason: "push",
        session: null,
      },
      T0,
      true,
    ),
  );
}

/** A token that writes, held to `paths`; []: any. */
const onToken = (paths: readonly string[]): Acts.Credential => ({
  kind: "token",
  id: "t-1",
  scopes: { contents: "write", issues: "write" },
  refs: [],
  paths: paths.length === 0 ? [] : [{ source: "this token", paths }],
});

const issue = (access: Repo.ContextAccess, title: string): number =>
  IssuesOps.openIssue(
    access,
    acting(OWNER, "admin"),
    { create: { title }, mentions: [] },
    T0,
  ).number;

/** Run every queued issues/closes step, as the alarm would. */
async function drain(access: Repo.ContextAccess): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    const rows = access.context.sql
      .exec<{ id: number; payload: string }>(
        "SELECT messageId AS id, payload FROM actor_queue WHERE type = 'issues/closes' ORDER BY messageId LIMIT 1",
      )
      .toArray();
    const row = rows[0];
    if (row === undefined) return;
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId = ?",
      row.id,
    );
    await IssuesClosing.closesStep(
      access,
      JSON.parse(row.payload) as IssuesClosing.ClosesMessage,
      T0 + 10,
    );
  }
}

describe("closes #n", () => {
  it("reads only the default branch's new commits, closes this repository's issues they name, and credits the pusher", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const one = issue(plain, "One");
      const two = issue(plain, "Two");
      const three = issue(plain, "Three");
      const four = issue(plain, "Four");
      const access = withLog(
        plain,
        [
          commitOf(
            C,
            "Fixes #" + String(one) + ", closes acme/web#" + String(two),
          ),
          commitOf(
            B,
            "Resolves other/web#" +
              String(three) +
              "; see `fixes #" +
              String(four) +
              "`",
          ),
        ],
        calls,
      );
      move(access, PERSON, "refs/heads/feature", ZERO, A);
      move(access, PERSON, "refs/heads/feature", A, B);
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      const state = (n: number) => IssuesSql.selectRow(access.context.sql, n);
      return {
        states: [one, two, three, four].map((n) => state(n)?.state),
        closedBy: state(one)?.closedById ?? null,
        left: access.context.sql.exec("SELECT id FROM issue_closing").toArray()
          .length,
      };
    });
    // Only main's move from A (not its creation, not feature), read as C ^A.
    expect(calls).toEqual([{ start: [C], hide: [A], limit: 100 }]);
    // #1 and acme/web#2 close; other/web#3 isn't here, and #4 is in code.
    expect(out.states).toEqual(["closed", "closed", "open", "open"]);
    expect(out.closedBy).toBe(PERSON);
    expect(out.left).toBe(0);
  });

  it("is heard by an `issues` hook as the pusher's, and a hook's own commit closes nothing", async () => {
    const out = await withCollab(async (plain) => {
      const one = issue(plain, "One");
      const two = issue(plain, "Two");
      const access = withLog(
        plain,
        [
          commitOf(C, "Comment on: closes #" + String(two)),
          commitOf(B, "Closes #" + String(one)),
        ],
        [],
      );
      const { sql } = access.context;
      PushHooksSql.writeRegistration(
        sql,
        {
          ref: "refs/heads/main",
          registration: {
            tree: "f".repeat(40),
            bundle: "e".repeat(40),
            hooks: [
              {
                module: "register.ts",
                name: "say",
                event: "issues.closed",
                ref: null,
                paths: null,
                content: false,
                partial: false,
                work: false,
                catches: false,
                from: null,
              },
            ],
            builtins: { "keep-comments": null },
            permissions: null,
          },
          code: "export default () => {};",
        },
        {
          act: actOf(PERSON, null, { login: "octo" }),
          ref: "refs/heads/main",
          old: ZERO,
          new: A,
          pull: null,
        },
        T0,
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      await drain(access);
      move(access, PERSON, "refs/heads/main", B, C, null, { hook: "say" });
      await drain(access);
      return {
        states: [one, two].map((n) => IssuesSql.selectRow(sql, n)?.state),
        heard: sql
          .exec<{ event: string; act: number; actor: number }>(
            "SELECT e.type AS event, q.payload ->> '$.act' AS act, e.actor_id AS actor " +
              "FROM actor_queue q JOIN repo_events e ON e.seq = q.payload ->> '$.seq' " +
              "WHERE q.type = 'pushhooks/event'",
          )
          .toArray()
          .map(({ act, ...e }) => ({
            ...e,
            standing: Acts.standingOf(ActsSql.select(sql, act), false),
          })),
      };
    });
    expect(out.states).toEqual(["closed", "open"]);
    expect(out.heard).toEqual([
      { event: "issues.closed", standing: "writer", actor: PERSON },
    ]);
  });

  it("widens a waiting range for the same pusher, and keeps another pusher's apart", async () => {
    const out = await withCollab((access) => {
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      move(access, PERSON, "refs/heads/main", B, C);
      move(access, OTHER, "refs/heads/main", C, A);
      // Not past OTHER's: PERSON's range would take in OTHER's commits.
      move(access, PERSON, "refs/heads/main", A, D);
      return Promise.resolve({
        ranges: access.context.sql
          .exec<{ actor_id: number; old: string; new: string }>(
            "SELECT actor_id, old, new FROM issue_closing ORDER BY id",
          )
          .toArray(),
        steps: queued(access).filter((m) => m.type === "issues/closes").length,
      });
    });
    expect(out.ranges).toEqual([
      { actor_id: PERSON, old: A, new: C },
      { actor_id: OTHER, old: C, new: A },
      { actor_id: PERSON, old: A, new: D },
    ]);
    expect(out.steps).toBe(3);
  });

  it("closes nothing by the words of an issue or a comment githost wrote, alone or between two pushes", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const aimed = issue(plain, "Aimed at");
      const fixed = issue(plain, "Fixed");
      const access = withLog(
        plain,
        chain([
          commitOf(D, "Fixes #" + String(fixed)),
          commitOf(C, "Open Fixes #" + String(aimed)),
          commitOf(B, "Work"),
          commitOf(A, "Start"),
        ]),
        calls,
      );
      const opened = (old: string, oid: string): void => {
        const write: Refs.Write = {
          act: actOf(OTHER),
          reason: "push",
          session: null,
          as: "issue",
        };
        access.context.storage.transactionSync(() => {
          RefsOps.apply(
            access,
            [{ name: "refs/heads/main", old, new: oid }],
            write,
            T0,
            true,
          );
          ProvenanceSql.recordCommits(access.context.sql, [oid], write, 1, T0);
        });
      };
      const states = () =>
        [aimed, fixed].map(
          (n) => IssuesSql.selectRow(access.context.sql, n)?.state,
        );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      await drain(access);
      opened(B, C);
      const armed = queued(access).filter(
        (m) => m.type === "issues/closes",
      ).length;
      await drain(access);
      const alone = states();
      // Back to before both, then all three with nothing read between: one range over the issue's commit.
      move(access, PERSON, "refs/heads/main", C, A);
      await drain(access);
      calls.length = 0;
      move(access, PERSON, "refs/heads/main", A, B);
      opened(B, C);
      move(access, PERSON, "refs/heads/main", C, D);
      await drain(access);
      return { armed, alone, after: states() };
    });
    expect(out.armed).toBe(0);
    expect(out.alone).toEqual(["open", "open"]);
    expect(calls).toEqual([{ start: [D], hide: [A], limit: 100 }]);
    expect(out.after).toEqual(["open", "closed"]);
  });

  it("pages a long push a hundred commits at a time", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const n = issue(plain, "Deep");
      const commits = chain(
        Array.from({ length: 150 }, (_, i) =>
          commitOf(
            (i + 1).toString(16).padStart(40, "0"),
            i === 149 ? "fix #" + String(n) : "work",
          ),
        ),
      );
      const access = withLog(plain, commits, calls);
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, commits[0]?.oid ?? B);
      await drain(access);
      return IssuesSql.selectRow(access.context.sql, n)?.state;
    });
    // The second page walks from where the first stopped, not through it again.
    expect(calls.map((c) => c.start)).toEqual([
      [(1).toString(16).padStart(40, "0")],
      [(101).toString(16).padStart(40, "0")],
    ]);
    expect(out).toBe("closed");
  });

  it("closes what a merged pull's body names, credited to its merger, and never a pull request", async () => {
    const out = await withCollab(async (plain) => {
      const n = issue(plain, "Bug");
      const pull = PullsOps.openPull(
        plain,
        acting(PERSON, "write"),
        {
          create: {
            title: "Fix it",
            body: "Fixes #" + String(n),
            head: { ref: "fix", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      PullsSql.update(plain.context.sql, {
        number: pull,
        merged: {
          at: T0,
          by: { accountId: OWNER, ownerId: null },
          oid: C,
          method: "squash",
        },
      });
      const access = withLog(
        plain,
        [
          commitOf(
            C,
            "Fix it (#" + String(pull) + "), closes #" + String(pull),
          ),
        ],
        [],
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      const row = IssuesSql.selectRow(access.context.sql, n);
      return {
        state: row?.state,
        by: row?.closedById,
        pull: IssuesSql.selectRow(access.context.sql, pull)?.state,
      };
    });
    expect(out).toEqual({ state: "closed", by: OWNER, pull: "open" });
  });

  it("closes what a squashed pull's own commits name, credited to its merger with the squash commit, and reads only the pull's (githost#18)", async () => {
    const H1 = "1".repeat(40);
    const H2 = "2".repeat(40);
    const S = "5".repeat(40);
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const described = issue(plain, "Named by the description");
      const committed = issue(plain, "Named by a commit of the pull");
      const before = issue(plain, "Named on the branch before");
      const pull = PullsOps.openPull(
        plain,
        acting(PERSON, "write"),
        {
          create: {
            title: "Fix it",
            body: "Closes #" + String(described),
            head: { ref: "fix", oid: H2, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      PullsSql.update(plain.context.sql, {
        number: pull,
        merged: {
          at: T0,
          by: { accountId: OWNER, ownerId: null },
          oid: S,
          method: "squash",
        },
      });
      // main: A; the pull: A ← H1 ← H2; squashed onto A as S, whose message is the pull's title.
      const access = withLog(
        plain,
        [
          { ...commitOf(S, "Fix it (#" + String(pull) + ")"), parents: [A] },
          { ...commitOf(H2, "Tidy up"), parents: [H1] },
          {
            ...commitOf(H1, "Fixes #" + String(committed)),
            parents: [A],
          },
          commitOf(A, "Fixes #" + String(before)),
        ],
        calls,
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      access.context.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'issues/closes'",
      );
      move(access, PERSON, "refs/heads/main", A, S);
      for (let i = 0; i < 10; i += 1) {
        const [row] = access.context.sql
          .exec<{ id: number; type: string; payload: string }>(
            "SELECT messageId AS id, type, payload FROM actor_queue WHERE type IN ('issues/closes', 'issues/pull-closes') ORDER BY messageId LIMIT 1",
          )
          .toArray();
        if (row === undefined) break;
        access.context.sql.exec(
          "DELETE FROM actor_queue WHERE messageId = ?",
          row.id,
        );
        if (row.type === "issues/closes")
          await IssuesClosing.closesStep(
            access,
            JSON.parse(row.payload) as IssuesClosing.ClosesMessage,
            T0 + 10,
          );
        else
          await IssuesClosing.pullClosesStep(
            access,
            JSON.parse(row.payload) as IssuesClosing.PullClosesMessage,
            T0 + 10,
          );
      }
      const closed = (n: number) =>
        access.context.sql
          .exec<{ actor: number | null; data: string }>(
            "SELECT actor_id AS actor, data FROM issue_events WHERE number = ? AND json_extract(data, '$.event') = 'closed'",
            n,
          )
          .toArray()
          .map((r): [number | null, unknown] => [r.actor, JSON.parse(r.data)]);
      return {
        described: closed(described),
        committed: closed(committed),
        before: IssuesSql.selectRow(access.context.sql, before)?.state,
        pull,
      };
    });
    const event = {
      event: "closed",
      stateReason: "completed",
      commitOid: S,
      pull: out.pull,
    };
    expect(out.described).toEqual([[OWNER, event]]);
    expect(out.committed).toEqual([[OWNER, event]]);
    // What the branch already had isn't the pull's: hidden from the walk.
    expect(out.before).toBe("open");
    expect(calls.at(-1)).toMatchObject({ start: [H2], hide: [A] });
  });

  it("leaves a range being read as it is: a push meanwhile is a range of its own", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const one = issue(plain, "One");
      const two = issue(plain, "Two");
      const history = [
        commitOf(C, "fixes #" + String(two)),
        commitOf(B, "fixes #" + String(one)),
      ];
      let access: Repo.ContextAccess = plain;
      access = withLog(plain, history, calls, (call) => {
        // The push lands while the first read awaits the engine.
        if (call === 1) move(access, PERSON, "refs/heads/main", B, C);
        return undefined;
      });
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      await drain(access);
      return [one, two].map(
        (n) => IssuesSql.selectRow(access.context.sql, n)?.state,
      );
    });
    expect(calls.map((c) => [c.start, c.hide])).toEqual([
      [[B], [A]],
      [[C], [B]],
    ]);
    expect(out).toEqual(["closed", "closed"]);
  });

  it("keeps a range the engine can't read yet, backing off to hourly, and drops it only after two days", async () => {
    const out = await withCollab(async (plain) => {
      const access = withLog(plain, [], [], () => ({
        ok: false,
        status: 500,
        message: "engine down",
      }));
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      const id = access.context.sql
        .exec<{ id: number }>("SELECT id FROM issue_closing")
        .one().id;
      const delays: number[] = [];
      let at = T0;
      for (let i = 0; i < 12; i += 1) {
        access.context.sql.exec(
          "DELETE FROM actor_queue WHERE type = 'issues/closes'",
        );
        await IssuesClosing.closesStep(
          access,
          { type: "issues/closes", id },
          at,
        );
        const next = access.context.sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'issues/closes'",
          )
          .one().scheduled;
        delays.push(next - at);
        at = next;
      }
      const kept =
        IssuesSql.selectClosing(access.context.sql, id) !== undefined;
      await IssuesClosing.closesStep(
        access,
        { type: "issues/closes", id },
        T0 + IssuesClosing.CLOSING_GIVE_UP_MS,
      );
      return {
        delays,
        kept,
        dropped: IssuesSql.selectClosing(access.context.sql, id) === undefined,
      };
    });
    const minute = 60_000;
    expect(out.delays).toEqual([
      minute,
      2 * minute,
      4 * minute,
      8 * minute,
      16 * minute,
      32 * minute,
      60 * minute,
      60 * minute,
      60 * minute,
      60 * minute,
      60 * minute,
      60 * minute,
    ]);
    expect(out.kept).toBe(true);
    expect(out.dropped).toBe(true);
  });

  it("says which commit mentioned an issue it didn't close, once, and not on the pull request it merged", async () => {
    const out = await withCollab(async (plain) => {
      const named = issue(plain, "Named");
      const closed = issue(plain, "Closed");
      const pull = PullsOps.openPull(
        plain,
        acting(PERSON, "write"),
        {
          create: {
            title: "Fix it",
            head: { ref: "fix", oid: D, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      PullsSql.update(plain.context.sql, {
        number: pull,
        merged: {
          at: T0,
          by: { accountId: OWNER, ownerId: null },
          oid: C,
          method: "squash",
        },
      });
      const access = withLog(
        plain,
        chain([
          commitOf(C, `Fix it (#${String(pull)}), after #${String(named)}`),
          commitOf(B, `See #${String(named)}; fixes #${String(closed)}`),
        ]),
        [],
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      // The same commits read again add nothing.
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      const { sql, entity } = access.context;
      return [named, closed, pull].map((n) =>
        IssuesSql.selectEvents(sql, entity.repoId, n, 0, 100).items.flatMap(
          (e) =>
            e.data.event === "referenced"
              ? [[e.actor?.accountId, e.data.commitOid]]
              : [],
        ),
      );
    });
    expect(out).toEqual([
      [
        [PERSON, B],
        [OWNER, C],
      ],
      [],
      [],
    ]);
  });

  it("closes at most fifty references a message names, and at most a hundred a step, carrying the rest", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const numbers = Array.from({ length: 160 }, (_, i) =>
        issue(plain, "Issue " + String(i)),
      );
      const names = (from: number, to: number) =>
        numbers
          .slice(from, to)
          .map((n) => "fixes #" + String(n))
          .join(", ");
      const access = withLog(
        plain,
        chain([
          // Newest first: the oldest, B, is read first.
          commitOf(D, names(100, 160)),
          commitOf(C, names(50, 100)),
          commitOf(B, names(0, 50)),
        ]),
        calls,
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, D);
      const steps: number[] = [];
      const closed = () =>
        numbers.filter(
          (n) => IssuesSql.selectRow(access.context.sql, n)?.state === "closed",
        ).length;
      for (let i = 0; i < 3; i += 1) {
        const row = access.context.sql
          .exec<{ id: number; payload: string }>(
            "SELECT messageId AS id, payload FROM actor_queue WHERE type = 'issues/closes' LIMIT 1",
          )
          .toArray()[0];
        if (row === undefined) break;
        access.context.sql.exec(
          "DELETE FROM actor_queue WHERE messageId = ?",
          row.id,
        );
        await IssuesClosing.closesStep(
          access,
          JSON.parse(row.payload) as IssuesClosing.ClosesMessage,
          T0 + 10,
        );
        steps.push(closed());
      }
      return {
        steps,
        last: numbers
          .slice(150)
          .map((n) => IssuesSql.selectRow(access.context.sql, n)?.state),
      };
    });
    // B and C (100) in the first step; D in the second, its first fifty only.
    expect(out.steps).toEqual([100, 150]);
    expect(out.last.every((s) => s === "open")).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("walks every branch a merge brings, past the starts one page takes, and the old tip's side never", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const branches = 400;
      const numbers = Array.from({ length: branches }, (_, i) =>
        issue(plain, "Branch " + String(i)),
      );
      const tips = numbers.map((n, i) =>
        commitOf((i + 1).toString(16).padStart(40, "0"), "fixes #" + String(n)),
      );
      // The merge's first parent is the old tip, as a merge into main has it.
      const merge = {
        ...commitOf(D, "Merge the branches"),
        parents: [A, ...tips.map((t) => t.oid)],
      };
      const access = withLog(
        plain,
        [merge, commitOf(A, "fixes #1"), ...tips],
        calls,
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, D);
      await drain(access);
      return {
        open: numbers.filter(
          (n) => IssuesSql.selectRow(access.context.sql, n)?.state !== "closed",
        ).length,
        starts: calls.map((c) => c.start.length),
        hidden: calls.every((c) => c.hide.length === 1 && c.hide[0] === A),
        left: access.context.sql.exec("SELECT id FROM issue_closing").toArray()
          .length,
      };
    });
    expect(out.open).toBe(0);
    // The old tip is a start the walk never reads: a short page drops it, and the range is done.
    expect(out.left).toBe(0);
    expect(Math.max(...out.starts)).toBeLessThanOrEqual(256);
    expect(out.hidden).toBe(true);
  });

  it("doesn't close again an issue reopened since, when a later page reads its commit again", async () => {
    const out = await withCollab(async (plain) => {
      const n = issue(plain, "Flaky");
      const commits = chain(
        Array.from({ length: IssuesClosing.CLOSING_PAGE + 1 }, (_, i) =>
          commitOf(
            (i + 1).toString(16).padStart(40, "0"),
            i === IssuesClosing.CLOSING_PAGE - 1
              ? "fixes #" + String(n)
              : "work",
          ),
        ),
      );
      const last = commits[IssuesClosing.CLOSING_PAGE - 1];
      let access: Repo.ContextAccess = plain;
      access = withLog(plain, commits, [], (call) => {
        if (call !== 2 || last === undefined) return undefined;
        // Reopened between the pages; commits with equal times bring its closer back.
        IssuesOps.setState(
          access,
          acting(OWNER, "admin"),
          IssuesSql.selectRow(access.context.sql, n) ?? fail(),
          { state: "open", stateReason: null },
          T0 + 5,
        );
        return { ok: true, value: [last] };
      });
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, commits[0]?.oid ?? B);
      await drain(access);
      return IssuesSql.selectRow(access.context.sql, n)?.state;
    });
    expect(out).toBe("open");
  });

  it("drops a range the engine says it can't read, at once", async () => {
    const out = await withCollab(async (plain) => {
      const access = withLog(plain, [], [], () => ({
        ok: false,
        status: 404,
        message: "not found",
      }));
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      await drain(access);
      return access.context.sql.exec("SELECT id FROM issue_closing").toArray()
        .length;
    });
    expect(out).toBe(0);
  });

  it("tries a page again when the owner's login can't be read, rather than skip its qualified references", async () => {
    const out = await withCollab(async (plain) => {
      const n = issue(plain, "One");
      const logged = withLog(
        plain,
        [commitOf(C, "closes acme/web#" + String(n))],
        [],
      );
      let reads = 0;
      const access: Repo.ContextAccess = {
        ...logged,
        context: {
          ...logged.context,
          ports: {
            ...logged.context.ports,
            directory: {
              ...logged.context.ports.directory,
              placeholders: () => Promise.resolve(new Map()),
              codeOwners: (...args) => {
                reads += 1;
                return reads === 1
                  ? Promise.reject(new Error("directory down"))
                  : logged.context.ports.directory.codeOwners(...args);
              },
            },
          },
        },
      };
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      return {
        reads,
        state: IssuesSql.selectRow(access.context.sql, n)?.state,
      };
    });
    expect(out.reads).toBe(2);
    expect(out.state).toBe("closed");
  });
});

describe("closes #n for issue files", () => {
  it("queues the issue files a commit names as record/close jobs of twenty, as the pusher, leaving the database's own to close here", async () => {
    const out = await withCollab(async (plain) => {
      const one = issue(plain, "One");
      // Twenty-five numbers held by issue files (the record aspect numbers them in the same sequence).
      const files = Array.from({ length: 25 }, (_, i) =>
        plain.context.sql
          .exec<{ number: number }>(
            "INSERT INTO issue_numbers (kind, path, at) VALUES ('file', ?, ?) RETURNING number",
            "issues/file-" + String(i) + ".md",
            T0,
          )
          .one(),
      ).map((r) => r.number);
      const access = withLog(
        plain,
        [
          commitOf(
            C,
            "Fixes #" +
              String(one) +
              "\n\n" +
              files.map((n) => "closes #" + String(n)).join(", "),
          ),
        ],
        [],
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      return {
        files,
        state: IssuesSql.selectRow(access.context.sql, one)?.state,
        jobs: access.context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'record/close' ORDER BY messageId",
          )
          .toArray()
          .map((r) => JSON.parse(r.payload) as { readonly act: number })
          .map(({ act, ...job }) => {
            const { accountId, chain } = ActsSql.select(
              access.context.sql,
              act,
            );
            return { ...job, by: { accountId, chain } };
          }),
      };
    });
    expect(out.state).toBe("closed");
    expect(out.jobs).toEqual([
      {
        type: "record/close",
        numbers: out.files.slice(0, 20),
        pull: null,
        commit: C,
        by: { accountId: PERSON, chain: [] },
        tries: 0,
      },
      {
        type: "record/close",
        numbers: out.files.slice(20),
        pull: null,
        commit: C,
        by: { accountId: PERSON, chain: [] },
        tries: 0,
      },
    ]);
  });

  it("closes as the act that pushed, and starts a new range once what the pusher could do changed", async () => {
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      const file = sql
        .exec<{ number: number }>(
          "INSERT INTO issue_numbers (kind, path, at) VALUES ('file', 'issues/a.md', ?) RETURNING number",
          T0,
        )
        .one().number;
      const access = withLog(
        plain,
        chain([commitOf(D, "More"), commitOf(C, "Fixes #" + String(file))]),
        [],
      );
      const narrowed = { credential: onToken(["issues/"]) };
      move(access, AGENT, "refs/heads/main", ZERO, A, OWNER);
      move(access, AGENT, "refs/heads/main", A, C, OWNER);
      move(access, AGENT, "refs/heads/main", C, D, OWNER, narrowed);
      const acts = (from: string) =>
        sql
          .exec<{ act: number }>("SELECT " + from)
          .toArray()
          .map((r) => {
            const {
              accountId,
              chain: above,
              credential,
            } = ActsSql.select(sql, r.act);
            return [accountId, above, credential.paths.length];
          });
      const ranges = acts("act FROM issue_closing ORDER BY id");
      await drain(access);
      return {
        ranges,
        jobs: acts(
          "payload ->> '$.act' AS act FROM actor_queue WHERE type = 'record/close'",
        ),
      };
    });
    expect(out.ranges).toEqual([
      [AGENT, [OWNER], 0],
      [AGENT, [OWNER], 1],
    ]);
    // An organization's agent holds a role only through its chain: the job judges it with it.
    expect(out.jobs).toEqual([[AGENT, [OWNER], 0]]);
  });

  it("closes an issue of a folder's Project only when the pusher's paths cover the folder, else says why it stays open", async () => {
    const HOOKS = 70;
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      ProjectItemsSql.setFolder(sql, HOOKS, "projects/hooks");
      const filed = (title: string): number => {
        const n = issue(plain, title);
        ProjectItemsSql.join(sql, n, { projectId: HOOKS, itemId: n }, T0);
        return n;
      };
      const outside = filed("Outside the token");
      const loose = issue(plain, "In no folder");
      const inside = filed("Within the token");
      const queuedOne = filed("Moved by nobody");
      const access = withLog(
        plain,
        chain([
          commitOf(D, "Fixes #" + String(queuedOne)),
          commitOf(C, "Fixes #" + String(inside)),
          commitOf(
            B,
            "Fixes #" + String(outside) + ", fixes #" + String(loose),
          ),
        ]),
        [],
      );
      // As can() records a token held to `paths`.
      const on = (old: string, next: string, paths: readonly string[]): void =>
        move(access, OWNER, "refs/heads/main", old, next, null, {
          credential: onToken(paths),
        });
      const state = (n: number) => IssuesSql.selectRow(sql, n)?.state;
      const held = (n: number) =>
        sql
          .exec<{ why: string | null }>(
            "SELECT json_extract(data, '$.heldOpen') AS why FROM issue_events WHERE number = ? AND json_extract(data, '$.event') = 'referenced'",
            n,
          )
          .toArray()
          .map((r) => r.why);
      on(ZERO, A, ["projects/other/"]);
      on(A, B, ["projects/other/"]);
      await drain(access);
      const first = {
        outside: state(outside),
        loose: state(loose),
        why: held(outside),
      };
      on(B, C, ["projects/hooks/"]);
      await drain(access);
      // Moved by nobody githost can name: nothing says what they may do, so nothing closes.
      move(access, OWNER, "refs/heads/main", C, D, null, Acts.nobody);
      await drain(access);
      return {
        first,
        inside: state(inside),
        queued: state(queuedOne),
        queuedWhy: held(queuedOne),
      };
    });
    expect(out.first.outside).toBe("open");
    expect(out.first.loose).toBe("closed");
    expect(out.first.why).toHaveLength(1);
    expect(out.first.why[0]).toContain("projects/hooks/");
    expect(out.inside).toBe("closed");
    expect(out.queued).toBe("open");
    expect(out.queuedWhy[0]).toContain("can't write here now");
  });

  it("closes an issue of a folder's Project from a queue's landing on its enqueuer's token as they enqueued (githost#58)", async () => {
    const TEAM = 71;
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      ProjectItemsSql.setFolder(sql, TEAM, "team");
      const filed = (title: string): number => {
        const n = issue(plain, title);
        ProjectItemsSql.join(sql, n, { projectId: TEAM, itemId: n }, T0);
        return n;
      };
      const covered = filed("Landed on a token for team/");
      const elsewhere = filed("Landed on a token for other/");
      const unlimited = filed("Landed on a token with no paths");
      const access = withLog(
        plain,
        chain([
          commitOf(D, "Closes #" + String(unlimited)),
          commitOf(C, "Closes #" + String(elsewhere)),
          commitOf(B, "Closes #" + String(covered)),
        ]),
        [],
      );
      // The landing as queueApplyLand writes it: queued work (no caller's claims), as the act that
      // entered it in the queue (merge-queue-ops.ts enqueue).
      const land = (old: string, next: string, paths: readonly string[]) =>
        access.context.storage.transactionSync(() =>
          RefsOps.apply(
            access,
            [{ name: "refs/heads/main", old, new: next }],
            {
              act: actOf(OWNER, null, { credential: onToken(paths) }),
              reason: "queue",
              session: null,
            },
            T0,
            true,
          ),
        );
      const state = (n: number) => IssuesSql.selectRow(sql, n)?.state;
      const events = (n: number) =>
        sql
          .exec<{ actor: number | null; why: string | null }>(
            "SELECT actor_id AS actor, json_extract(data, '$.heldOpen') AS why FROM issue_events WHERE number = ? AND json_extract(data, '$.event') IN ('referenced', 'closed') ORDER BY rowid",
            n,
          )
          .toArray();
      move(access, OWNER, "refs/heads/main", ZERO, A);
      land(A, B, ["team/"]);
      await drain(access);
      land(B, C, ["other/"]);
      await drain(access);
      land(C, D, []);
      await drain(access);
      return {
        covered: { state: state(covered), events: events(covered) },
        elsewhere: { state: state(elsewhere), events: events(elsewhere) },
        unlimited: state(unlimited),
      };
    });
    // A token covering team/ closes it, credited to the enqueuer.
    expect(out.covered.state).toBe("closed");
    expect(out.covered.events).toContainEqual({ actor: OWNER, why: null });
    // A token for other/ holds it open, saying the folder and the token, not queued work.
    expect(out.elsewhere.state).toBe("open");
    const why = out.elsewhere.events.map((e) => e.why).find((w) => w !== null);
    expect(why).toContain("team/");
    expect(why).toContain("token");
    expect(why).not.toContain("queued work");
    // A token with no paths narrows nothing: the role's grants (an admin's) cover the folder.
    expect(out.unlimited).toBe("closed");
  });
});
