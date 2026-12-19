// The record aspect over real DO SQL, with a scripted engine: the first build taken at the first
// push's tips (an issue filed right after is a diff, not absorbed), the empty finished index a
// repository without record parts gets, "edited" by commit rather than by time, a rebuild in pages,
// comments and history, and commit authors as accounts.
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeActions,
  CodeRecordAnswer,
  CodeRecordCommit,
  CodeRecordFile,
  CodeRecordIssues,
  Granted,
} from "@githost/engine/contract";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { AGENT_IDS, JOB_ID, JOB_LOGIN } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import migration0007 from "../migrations/record/0007-parent.sql";
import credit0001 from "../migrations/record-credit/0001-credit.sql";
import credit0002 from "../migrations/record-credit/0002-workers.sql";
import { describe, expect, it, vi } from "vitest";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import * as RecordBoard from "../src/record/record-board.ts";
import * as RecordConfig from "../src/record/record-config.ts";
import * as RecordDevcontainer from "../src/record/record-devcontainer.ts";
import * as RecordGuide from "../src/record/record-guide.ts";
import * as RecordCounts from "../src/record/record-counts.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as NotifyActor from "../src/notify/notify-actor.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as RecordCredit from "../src/record/record-credit.ts";
import * as RecordNumbers from "../src/record/record-numbers.ts";
import * as RecordGridRead from "../src/record/record-grid-read.ts";
import * as RecordOps from "../src/record/record-ops.ts";
import * as RecordSchema from "../src/record/record-schema.ts";
import * as RecordSql from "../src/record/record-sql.ts";
import * as Record_ from "../src/record/record.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { OWNER, T0, queued, withCollab } from "./fixtures/collab-world.ts";
import { recorded } from "../src/repo/acting.ts";

const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const SIG = "sig-1";
/** git's times are whole seconds: these two commits share one. */
const SECOND = 1_700_000_000_000;

type RecordParams = CodeActions["record"]["params"];
/** A project as a full record answer reports it. */
type EngineProject = Extract<
  CodeRecordAnswer,
  { config: unknown }
>["projects"][number];
/** An issue, comment, readme or schema file as the engine reports it. */
type IssueFile = Extract<CodeRecordFile, { kind: "issue" | "comment" }>;

/** An engine that answers the record pass from `answers`, in order, recording each call's params. */
function scripted(
  answers: CodeRecordAnswer[],
  calls: RecordParams[],
): Engine.Port {
  return {
    ...noEngine,
    code<T>(
      _granted: Granted,
      action: CodeAction,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      if (action !== "record")
        return Promise.reject(new Error("unexpected " + action));
      calls.push(params as RecordParams);
      const next = answers.shift();
      if (next === undefined)
        return Promise.reject(new Error("no answer scripted"));
      return Promise.resolve({ ok: true, value: next as T });
    },
  };
}

function withEngine(
  access: Repo.ContextAccess,
  engine: Engine.Port,
  codeOwners?: Repo.Context["ports"]["directory"]["codeOwners"],
  ended?: Repo.Context["ports"]["directory"]["ended"],
): Repo.ContextAccess {
  const { context } = access;
  return {
    ...access,
    context: {
      ...context,
      ports: {
        ...context.ports,
        engine,
        directory: {
          ...context.ports.directory,
          ...(codeOwners === undefined ? {} : { codeOwners }),
          ...(ended === undefined ? {} : { ended }),
        },
      },
    },
  };
}

const commit = (
  sha: string,
  at: number,
  email = "7+alice@noreply.127.0.0.1",
): CodeRecordCommit => ({
  sha,
  subject: "a change",
  at,
  author: { name: "Alice", email },
});

function issue(path: string, over: Partial<IssueFile> = {}): CodeRecordFile {
  return {
    path,
    project: "",
    kind: "issue",
    title: "Wrap the header",
    front: { state: "open" },
    body: "It overflows.",
    body_truncated: false,
    oid: "f".repeat(40),
    ...over,
  };
}

function index(
  builtFrom: string,
  files: CodeRecordFile[],
  mode: "diff" | { next: string | null; truncated?: boolean } = { next: null },
  history?: Extract<CodeRecordIssues, { mode: "diff" }>["history"],
): CodeRecordIssues {
  const base = {
    sig: SIG,
    built_from: builtFrom,
    sources: {},
    at: SECOND,
    files,
  };
  return mode === "diff"
    ? { ...base, mode: "diff", ...(history === undefined ? {} : { history }) }
    : {
        ...base,
        mode: "page",
        next: mode.next,
        truncated: mode.truncated ?? false,
      };
}

/** A full answer at `builtFrom`: the root a project with a status file, and the index's part. */
function full(
  builtFrom: string,
  issues: CodeRecordIssues | null,
): Extract<CodeRecordAnswer, { projects: unknown[] }> {
  return {
    githost: true,
    config: { tree: null, parsed: { keys: {}, warnings: [] } },
    places: {
      from: builtFrom,
      sig: "places",
      projects: [""],
      truncated: false,
    },
    built_from: builtFrom,
    ref: "refs/heads/main",
    status: null,
    plan: null,
    projects: [
      {
        path: "",
        name: "",
        heading: null,
        parent: null,
        status_path: "STATUS.md",
        status_line: "Going well.",
        plan: null,
        last: commit(builtFrom, SECOND),
        authors: [{ name: "Alice", email: "7+alice@noreply.127.0.0.1" }],
        branch: null,
        activity: [],
        status: null,
      },
    ],
    projects_truncated: false,
    notes: [],
    branches: [],
    branches_total: 1,
    activity: [],
    issues,
  };
}

/** Move main to `oid` through RefsOps' one door, as a push does. */
function push(
  access: Repo.ContextAccess,
  old: string,
  oid: string,
  at: number,
  name = "refs/heads/main",
  forced?: boolean,
): void {
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name, old, new: oid, ...(forced === undefined ? {} : { forced }) }],
      {
        act: actOf(1),
        reason: "push",
        session: null,
      },
      at,
      true,
    ),
  );
}

/**
 * githost saw each commit pushed by its account (provenance's commit_pushes), as git-receive records
 * a pack's: what an issue or comment file's commits are credited to (record-credit.ts).
 */
function pushedBy(
  access: Repo.ContextAccess,
  by: Readonly<Record<string, number>>,
): void {
  for (const [sha, accountId] of Object.entries(by))
    ProvenanceSql.recordCommits(
      access.context.sql,
      [sha],
      {
        act: actOf(accountId),
        reason: "push",
        session: null,
      },
      1,
      T0,
    );
}

describe("record: reading a write at once", () => {
  it("answers past SETTLE_MS when the engine doesn't, and leaves the armed pass queued", async () => {
    vi.useFakeTimers();
    try {
      const out = await withCollab(async (plain) => {
        const asked: CodeAction[] = [];
        const stuck: Engine.Port = {
          ...noEngine,
          code<T>(_g: Granted, action: CodeAction): Promise<Engine.Answer<T>> {
            asked.push(action);
            return new Promise<Engine.Answer<T>>(() => undefined);
          },
        };
        const access = withEngine(plain, stuck);
        push(access, ZERO, A, T0);
        let settled = false;
        const settling = RecordOps.settle(access, T0).then(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(2_900);
        const early = settled;
        await vi.advanceTimersByTimeAsync(200);
        await settling;
        return {
          early,
          settled,
          asked,
          armed: queued(access).filter((m) => m.type === "record/compute")
            .length,
        };
      });
      expect(out).toEqual({
        early: false,
        settled: true,
        asked: ["record"],
        armed: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("record: two passes out at once", () => {
  it("applies the first answer and drops the second, whose base the first moved, arming a pass instead", async () => {
    const out = await withCollab(async (plain) => {
      const pending: ((a: CodeRecordAnswer) => void)[] = [];
      const answers: CodeRecordAnswer[] = [full(A, index(A, []))];
      const engine: Engine.Port = {
        ...noEngine,
        code<T>(_g: Granted, action: CodeAction): Promise<Engine.Answer<T>> {
          if (action !== "record")
            return Promise.reject(new Error("unexpected " + action));
          const now = answers.shift();
          if (now !== undefined)
            return Promise.resolve({ ok: true, value: now as T });
          return new Promise<Engine.Answer<T>>((resolve) => {
            pending.push((a) => {
              resolve({ ok: true, value: a as T });
            });
          });
        },
      };
      const access = withEngine(plain, engine);
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0 + 1_500);
      push(access, A, B, T0 + 2_000);
      access.context.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'record/compute'",
      );
      // A write's settle and the armed pass, both asking from A.
      const first = RecordOps.compute(access, T0 + 3_500);
      const second = RecordOps.compute(access, T0 + 3_600);
      await vi.waitFor(() => {
        expect(pending.length).toBe(2);
      });
      pending[0]?.(full(B, index(B, [issue("issues/wrap.md")], "diff")));
      await first;
      pending[1]?.(full(B, index(B, [issue("issues/other.md")], "diff")));
      await second;
      return {
        paths: RecordOps.files(access, {
          kind: "issue",
          project: "",
          state: null,
          is: null,
          label: null,
          assignee: null,
          author: null,
          after: "",
          limit: 30,
        }).items.map((f) => f.path),
        armed: queued(access).filter((m) => m.type === "record/compute").length,
      };
    });
    expect(out).toEqual({ paths: ["issues/wrap.md"], armed: 1 });
  });
});

describe("record: keeping the index", () => {
  it("builds first at the first push's tips, so an issue filed right after is the next pass's diff", async () => {
    const calls: RecordParams[] = [];
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            // No record parts yet: an empty, finished index (the engine's empty_index).
            full(A, index(A, [])),
            full(
              B,
              index(
                B,
                [
                  issue("issues/wrap.md", {
                    added_by: commit(B, SECOND),
                    changed_by: commit(B, SECOND),
                  }),
                ],
                "diff",
              ),
            ),
          ],
          calls,
        ),
      );
      push(access, ZERO, A, T0);
      pushedBy(access, { [B]: 7 });
      const armed = queued(access).filter((m) => m.type === "record/compute");
      // The issue, committed before the first pass runs.
      push(access, A, B, T0 + 100);
      // The drain takes the message before its pass, so what's queued after is the next pass's.
      access.context.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'record/compute'",
      );
      await RecordOps.compute(access, T0 + 1_500);
      const rearmed = queued(access).filter(
        (m) => m.type === "record/compute",
      ).length;
      await RecordOps.compute(access, T0 + 1_600);
      return {
        armed,
        rearmed,
        listed: RecordOps.files(access, {
          kind: "issue",
          project: "",
          state: null,
          is: null,
          label: null,
          assignee: null,
          author: null,
          after: "",
          limit: 30,
        }),
        summary: RecordOps.summary(access, "", {
          owner: true,
          accountId: 1,
          login: "octo",
        }),
      };
    });
    expect(out.armed).toEqual([
      { type: "record/compute", scheduled: T0 + 1_500 },
    ]);
    expect(calls[0]?.tips).toEqual([["refs/heads/main", A]]);
    expect(calls[0]?.issues).toEqual({});
    expect(out.rearmed).toBe(1);
    expect(calls[1]?.tips).toEqual([["refs/heads/main", B]]);
    expect(calls[1]?.issues).toEqual({ from: A, sig: SIG, sources: {} });
    expect(out.listed.items).toMatchObject([
      {
        path: "issues/wrap.md",
        kind: "issue",
        state: "open",
        edited: false,
        added: { sha: B, author: { accountId: 7, name: "Alice" } },
      },
    ]);
    expect(out.listed.items[0]?.number).toBeGreaterThan(0);
    expect(out.summary).toMatchObject({
      pending: false,
      projects: [],
      projectsTotal: 0,
    });
  });

  it("an agent who worked here is still named once others' commits fill every project's authors", async () => {
    const SCOUT = 2 ** 40 + 5;
    const out = await withCollab(async (plain) => {
      const scouts = full(A, index(A, []));
      const access = withEngine(
        plain,
        scripted(
          [
            {
              ...scouts,
              projects: scouts.projects.map((p) => ({
                ...p,
                activity: [
                  {
                    ...commit(
                      A,
                      SECOND,
                      `${String(SCOUT)}+ines/scout@noreply.127.0.0.1`,
                    ),
                    branch: "refs/heads/main",
                    project: "",
                  },
                ],
              })),
            },
            full(B, index(B, [], "diff")),
          ],
          [],
        ),
      );
      pushedBy(access, { [A]: SCOUT, [B]: 7 });
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0 + 1_500);
      push(access, A, B, T0 + 2_000);
      await RecordOps.compute(access, T0 + 3_500);
      return RecordOps.projects(access, "", null);
    });
    // Alice pushed the last commits, and is a person: only agents are kept.
    expect(out.projects[0]?.authors).toEqual([{ accountId: 7, name: "Alice" }]);
    expect(out.workers).toEqual([SCOUT]);
  });

  it("a project's status and its authors are whoever pushed them, whatever the commit says; its changes say both; and only who pushed here has worked here", async () => {
    const SCOUT = 2 ** 40 + 5;
    const INES = 2 ** 40 + 6;
    const asScout = (sha: string, at: number) =>
      commit(sha, at, `${String(SCOUT)}+ines/scout@noreply.127.0.0.1`);
    const row = (c: CodeRecordCommit) => ({
      ...c,
      branch: "refs/heads/main",
      project: "",
    });
    const [M, U] = ["3", "4"].map((c) => c.repeat(40)) as [string, string];
    const out = await withCollab(async (plain) => {
      const base = full(A, index(A, []));
      const said = asScout(A, SECOND);
      const access = withEngine(
        plain,
        scripted(
          [
            {
              ...base,
              status: {
                path: "STATUS.md",
                branch: "refs/heads/main",
                markdown: "Going well.",
                truncated: false,
                last: said,
              },
              activity: [row(said)],
              projects: base.projects.map((p) => ({
                ...p,
                last: said,
                activity: [
                  row(said),
                  // A merge is work, but not whose the project is.
                  { ...row(commit(M, SECOND - 1_000)), merge: true as const },
                  // No push of it seen.
                  row(asScout(U, SECOND - 2_000)),
                ],
              })),
            },
          ],
          [],
        ),
      );
      ProvenanceSql.recordCommits(
        access.context.sql,
        [A],
        {
          act: actOf(INES, 11, { login: "ines/helper" }),
          reason: "push",
          session: null,
        },
        1,
        T0,
      );
      pushedBy(access, { [M]: 7 });
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0 + 1_500);
      return RecordOps.summary(access, "", {
        owner: true,
        accountId: 1,
        login: "octo",
      });
    });
    const claimed = { name: "Alice", accountId: SCOUT };
    const ines = { accountId: INES, name: "ines/helper", ownerId: 11, claimed };
    expect(out.status?.last?.author).toEqual(ines);
    // A change reads as git names its author, with who pushed it beside.
    const change = {
      author: { accountId: SCOUT, name: "Alice" },
      pushedBy: { accountId: INES, name: "ines/helper", ownerId: 11 },
    };
    expect(
      out.activity.map((a) => ({ author: a.author, pushedBy: a.pushedBy })),
    ).toEqual([change]);
    expect(out.project?.last).toMatchObject(change);
    expect(out.project?.authors).toEqual([
      ines,
      { accountId: null, name: "ghost", claimed },
    ]);
    expect(out.workers).toEqual([INES]);
  });

  it("a summary kept before its commits were credited is read again at the next read, once", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted([full(A, index(A, [])), full(A, index(A, [], "diff"))], []),
      );
      const { sql } = access.context;
      pushedBy(access, { [A]: 7 });
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0 + 1_500);
      const passes = () =>
        queued(access).filter((m) => m.type === "record/compute").length;
      sql.exec("DELETE FROM actor_queue");
      RecordOps.projects(access, "", null);
      const current = passes();
      RecordSql.metaSet(sql, "credited", undefined);
      RecordOps.projects(access, "", null);
      RecordOps.projects(access, "", null);
      const owed = passes();
      await RecordOps.compute(access, T0 + 3_000);
      sql.exec("DELETE FROM actor_queue");
      RecordOps.projects(access, "", null);
      return { current, owed, after: passes() };
    });
    expect(out).toEqual({ current: 0, owed: 1, after: 0 });
  });

  it("forgets the agents kept by an author line alone (the record-credit migration), and keeps who pushed", () =>
    withCollab((access) => {
      const { sql } = access.context;
      pushedBy(access, { [A]: 2 ** 40 + 6, [B]: 7 });
      RecordSql.putWorkers(sql, [2 ** 40 + 5, 2 ** 40 + 6], T0);
      sql.exec(credit0002);
      expect(RecordSql.selectWorkers(sql)).toEqual([2 ** 40 + 6]);
    }));

  it("edited is a different commit, not a later time: an add and an edit in the same second", async () => {
    const out = await withCollab(async (plain) => {
      const file = (over: Partial<IssueFile>) => issue("issues/wrap.md", over);
      const access = withEngine(
        plain,
        scripted(
          [
            full(
              A,
              index(A, [
                file({
                  added_by: commit(A, SECOND),
                  changed_by: commit(A, SECOND),
                }),
              ]),
            ),
            // The edit: another commit in the same second; a diff names no adder for an edit.
            full(
              B,
              index(
                B,
                [
                  file({
                    body: "It overflows on phones.",
                    changed_by: commit(B, SECOND),
                  }),
                ],
                "diff",
              ),
            ),
            // A rebuild whose walk didn't reach the file: the same content keeps who changed it.
            full(
              B,
              index(B, [
                file({
                  body: "It overflows on phones.",
                  added_by: commit(A, SECOND),
                }),
              ]),
            ),
            // Then the content differs and the walk still didn't reach it: unknown, not edited.
            full(
              C,
              index(C, [file({ body: "Fixed.", added_by: commit(A, SECOND) })]),
            ),
          ],
          [],
        ),
      );
      const read = () =>
        RecordOps.conversation(access, "issues/wrap.md", "admin").file;
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const added = read();
      await RecordOps.compute(access, T0 + 1);
      const edited = read();
      RecordSql.metaSet(access.context.sql, "issues_from", undefined);
      await RecordOps.compute(access, T0 + 2);
      const kept = read();
      RecordSql.metaSet(access.context.sql, "issues_from", undefined);
      await RecordOps.compute(access, T0 + 3);
      return { added, edited, kept, unknown: read() };
    });
    expect(out.added).toMatchObject({
      edited: false,
      added: { sha: A },
      changed: { sha: A },
    });
    expect(out.edited).toMatchObject({
      edited: true,
      added: { sha: A, at: SECOND },
      changed: { sha: B, at: SECOND },
    });
    expect(out.edited.body).toBe("It overflows on phones.");
    expect(out.kept).toMatchObject({ edited: true, changed: { sha: B } });
    expect(out.unknown).toMatchObject({ edited: false, changed: null });
  });

  it("rebuilds in pages: staged until its last page, then the live files are replaced whole", async () => {
    const calls: RecordParams[] = [];
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [issue("issues/a.md")], { next: "issues/a.md" })),
            {
              githost: true,
              places: {
                from: A,
                sig: "places",
                projects: [""],
                truncated: false,
              },
              built_from: A,
              issues: index(A, [issue("issues/b.md")], { next: null }),
            },
          ],
          calls,
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const between = RecordOps.files(access, {
        kind: "issue",
        project: "",
        state: null,
        is: null,
        label: null,
        assignee: null,
        author: null,
        after: "",
        limit: 30,
      }).items.length;
      await RecordOps.compute(access, T0 + 1);
      return {
        between,
        after: RecordOps.files(access, {
          kind: "issue",
          project: "",
          state: null,
          is: null,
          label: null,
          assignee: null,
          author: null,
          after: "",
          limit: 30,
        }).items.map((f) => f.path),
      };
    });
    expect(calls[1]).toMatchObject({
      issues: { cursor: "issues/a.md" },
      summary: false,
    });
    expect(out.between).toBe(0);
    expect(out.after).toEqual(["issues/a.md", "issues/b.md"]);
  });

  it("seeks the adding commit of files a rebuild couldn't name one for, a few a pass, and fills them in", async () => {
    const calls: RecordParams[] = [];
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            // A rebuild of a long history: its walk named nobody for a.md, and c.md's version too.
            full(
              A,
              index(A, [
                issue("issues/a.md", { changed_by: commit(A, SECOND) }),
                issue("issues/b.md", {
                  added_by: commit(A, SECOND),
                  changed_by: commit(A, SECOND),
                }),
                issue("issues/c.md", { oid: "c".repeat(40) }),
              ]),
            ),
            {
              ...full(B, index(B, [], "diff")),
              issues: {
                ...index(B, [], "diff"),
                found: {
                  "issues/a.md": {
                    added_by: commit("1".repeat(40), SECOND - 5_000),
                    changed_by: null,
                  },
                  "issues/c.md": { added_by: null, changed_by: null },
                },
              },
            },
            full(C, index(C, [], "diff")),
          ],
          calls,
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0 + 1_500);
      push(access, A, B, T0 + 2_000);
      await RecordOps.compute(access, T0 + 3_500);
      const created = (path: string) =>
        RecordSql.selectFileRow(access.context.sql, "record_files", path)
          ?.added_at ?? null;
      const after = ["issues/a.md", "issues/c.md"].map(created);
      const meta = (k: "armed" | "seek_idle") =>
        RecordSql.metaGet(access.context.sql, k);
      // It found one, and one is still missing: it arms the next pass itself, no push needed.
      const armedAfterFind = meta("armed") !== undefined;
      push(access, B, C, T0 + 4_000);
      await RecordOps.compute(access, T0 + 5_500);
      // A sweep that found none: idle, and nothing armed for it.
      return {
        after,
        armedAfterFind,
        idle: meta("seek_idle"),
        armedAfterNone: meta("armed"),
      };
    });
    // The rebuild seeks nothing; the diff after it seeks both, c.md with its blob for its version.
    expect("seek" in (calls[0]?.issues ?? {})).toBe(false);
    expect(calls[1]?.issues).toMatchObject({
      seek: [
        { path: "issues/a.md" },
        { path: "issues/c.md", oid: "c".repeat(40) },
      ],
    });
    expect(out.after).toEqual([SECOND - 5_000, null]);
    // Fewer than a batch: the next pass starts over, and seeks only what's still unfound.
    expect(calls[2]?.issues).toMatchObject({
      seek: [{ path: "issues/c.md", oid: "c".repeat(40) }],
    });
    expect(out.armedAfterFind).toBe(true);
    expect([out.idle, out.armedAfterNone]).toEqual(["1", undefined]);
  });

  it("forgets the commits rows name when the default branch is rewritten, and rebuilds (product-head, program's comments)", async () => {
    const calls: RecordParams[] = [];
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(
              A,
              index(A, [
                issue("issues/a.md", {
                  added_by: commit(A, SECOND),
                  changed_by: commit(A, SECOND),
                }),
              ]),
            ),
            // The rewritten history's rebuild: a.md's adding commit is B's now.
            full(
              B,
              index(B, [
                issue("issues/a.md", {
                  added_by: commit(B, SECOND + 1_000),
                  changed_by: commit(B, SECOND + 1_000),
                }),
              ]),
            ),
          ],
          calls,
        ),
      );
      const row = () =>
        RecordSql.selectFileRow(
          access.context.sql,
          "record_files",
          "issues/a.md",
        );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0 + 1_500);
      const before = row()?.added_sha;
      // A push the check found not to descend from A: the history A's rows name may be gone.
      push(access, A, B, T0 + 2_000, "refs/heads/main", true);
      const forgotten = [row()?.added_sha, row()?.changed_sha];
      await RecordOps.compute(access, T0 + 3_500);
      return { before, forgotten, after: row()?.added_sha };
    });
    expect(out.before).toBe(A);
    expect(out.forgotten).toEqual([null, null]);
    // The next pass is a rebuild, not a diff from A.
    expect(calls[1]?.issues).not.toHaveProperty("from");
    expect(out.after).toBe(B);
  });

  it("keeps what githost wrote during a rebuild across its swap, where it's newer than what the rebuild read", async () => {
    const all = (access: Repo.ContextAccess) =>
      RecordOps.files(access, {
        kind: "issue",
        project: "",
        state: null,
        is: null,
        label: null,
        assignee: null,
        author: null,
        after: "",
        limit: 30,
      }).items.map((f) => f.path);
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [issue("issues/a.md")], { next: "issues/a.md" })),
            {
              githost: true,
              places: {
                from: A,
                sig: "places",
                projects: [""],
                truncated: false,
              },
              built_from: A,
              issues: index(A, [issue("issues/b.md")], { next: null }),
            },
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      // Between the pages, githost commits a new issue and one the rebuild read (record-writes note).
      const { sql } = access.context;
      const who = (): Record_.Who => ({ accountId: null, name: "ines" });
      for (const [path, oid] of [
        ["issues/new.md", "e".repeat(40)],
        ["issues/b.md", "f".repeat(40)],
      ] as const) {
        RecordSql.noteWas(sql, path);
        RecordOps.put(
          sql,
          "record_files",
          // A file present at the commit, as record-writes notes one.
          issue(path, { oid }) as Parameters<typeof RecordOps.put>[2],
          "noted",
          who,
          T0,
        );
      }
      const during = all(access);
      await RecordOps.compute(access, T0 + 1);
      return {
        during,
        after: all(access),
        // b.md as written is the blob the rebuild read: settled. new.md waits for the next pass.
        noted: ["issues/new.md", "issues/b.md"].map(
          (p) => RecordSql.selectNotedWas(sql, p) !== undefined,
        ),
      };
    });
    expect(out.during).toEqual(["issues/b.md", "issues/new.md"]);
    expect(out.after).toEqual(["issues/a.md", "issues/b.md", "issues/new.md"]);
    expect(out.noted).toEqual([true, false]);
  });
  it("keeps what githost wrote after a diff's tip when that diff lands later, and takes the next one that reaches it", async () => {
    // The board's edit-then-delete (sys-battery, 2026-12-17): a pass that read main before githost's
    // own edit landed must not put the comment's old blob back over the edit's, or the delete that
    // follows names a stale base and is refused.
    const OLD = "e".repeat(40);
    const NEW = "9".repeat(40);
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [issue("issues/a.md", { oid: OLD })])),
            // Read at B, answered after githost's commit moved main to C.
            full(
              B,
              index(
                B,
                [issue("issues/a.md", { oid: OLD, body: "Older." })],
                "diff",
              ),
            ),
            // The pass that reaches C.
            full(
              C,
              index(
                C,
                [issue("issues/a.md", { oid: NEW, body: "Newer." })],
                "diff",
              ),
            ),
          ],
          [],
        ),
      );
      const { sql } = access.context;
      const oid = () =>
        RecordSql.selectFileRow(sql, "record_files", "issues/a.md")?.oid;
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      push(access, A, B, T0 + 10);
      // githost's own commit, noted as record-writes notes one, and main moved to it.
      RecordSql.noteWas(sql, "issues/a.md");
      RecordOps.put(
        sql,
        "record_files",
        issue("issues/a.md", { oid: NEW, body: "Newer." }) as Parameters<
          typeof RecordOps.put
        >[2],
        "noted",
        (): Record_.Who => ({ accountId: null, name: "ines" }),
        T0 + 15,
      );
      push(access, B, C, T0 + 20);
      await RecordOps.compute(access, T0 + 30);
      const behind = {
        oid: oid(),
        // What the next pass compares with: the file as the behind diff read it, so its change
        // isn't told again.
        was: RecordSql.selectNotedWas(sql, "issues/a.md")?.body,
      };
      await RecordOps.compute(access, T0 + 40);
      return {
        behind,
        caught: {
          oid: oid(),
          noted: RecordSql.selectNotedWas(sql, "issues/a.md") !== undefined,
        },
      };
    });
    expect(out.behind).toEqual({ oid: NEW, was: "Older." });
    expect(out.caught).toEqual({ oid: NEW, noted: false });
  });
});

describe("record: reading it", () => {
  it("an issue's comments (with ids far above the database's) and its history, and authors as accounts", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(
              A,
              index(A, [
                issue("issues/wrap.md", {
                  added_by: commit(A, SECOND),
                  changed_by: commit(A, SECOND),
                }),
              ]),
            ),
            full(
              B,
              index(
                B,
                [
                  issue("issues/wrap.md", {
                    front: { state: "closed" },
                    changed_by: commit(B, SECOND + 1_000, "bob@agents.invalid"),
                  }),
                  {
                    path: "issues/wrap/2026-12-15-carol.md",
                    project: "",
                    kind: "comment",
                    issue: "issues/wrap.md",
                    title: "",
                    front: {},
                    body: "Done on my side.",
                    body_truncated: false,
                    oid: "c".repeat(40),
                    added_by: commit(B, SECOND + 1_000, "carol@example.com"),
                    changed_by: commit(B, SECOND + 1_000, "carol@example.com"),
                  },
                ],
                "diff",
                {
                  entries: [
                    {
                      subject: "issues/wrap.md",
                      sha: B,
                      at: SECOND + 1_000,
                      author: { name: "Bob", email: "bob@agents.invalid" },
                      changed: { state: { old: "open", new: "closed" } },
                      body: false,
                      comments: ["issues/wrap/2026-12-15-carol.md"],
                      created: false,
                    },
                  ],
                  cut: [],
                },
              ),
            ),
          ],
          [],
        ),
        (_owner, names) =>
          Promise.resolve({
            owner: null,
            ids: new Map(names.filter((n) => n === "bob").map((n) => [n, 9])),
          }),
      );
      push(access, ZERO, A, T0);
      pushedBy(access, { [A]: 7, [B]: 9 });
      await RecordOps.compute(access, T0);
      await RecordOps.compute(access, T0 + 1);
      return {
        talk: RecordOps.conversation(access, "issues/wrap.md", "admin"),
        closed: RecordOps.files(access, {
          kind: "issue",
          project: "",
          state: "closed",
          is: null,
          label: null,
          assignee: null,
          author: null,
          after: "",
          limit: 30,
        }).items.length,
      };
    });
    expect(out.talk.file).toMatchObject({
      state: "closed",
      edited: true,
      changed: { author: { accountId: 9, name: "Alice" } },
    });
    expect(out.talk.comments).toHaveLength(1);
    expect(out.talk.comments[0]?.id).toBeGreaterThan(1_500_000_000);
    // Bob (9) pushed B: the comment is his, its author line only a claim (an address no account has).
    expect(out.talk.comments[0]?.added?.author).toEqual({
      accountId: 9,
      name: "Alice",
      claimed: { name: "Alice", accountId: null },
    });
    expect(out.talk.history).toMatchObject([
      {
        sha: B,
        author: { accountId: 9 },
        changed: { state: { old: "open", new: "closed" } },
      },
    ]);
    expect(out.closed).toBe(1);
  });
});

describe("record: whose words a file is", () => {
  // Rhea (3) and Ines (11) have accounts. A comment file is credited to whoever githost saw push it.
  const RHEA = "3+rhea@noreply.127.0.0.1";
  const comment = (
    name: string,
    sha: string,
    author: { name: string; email: string },
  ): CodeRecordFile => ({
    path: `issues/wrap/${name}.md`,
    project: "",
    kind: "comment",
    issue: "issues/wrap.md",
    title: "",
    front: {},
    body: name,
    body_truncated: false,
    oid: sha,
    added_by: { sha, subject: "a comment", at: SECOND, author },
    changed_by: { sha, subject: "a comment", at: SECOND, author },
  });

  it("credits a comment to whoever githost saw push it, the author line only a claim; none seen, nobody", async () => {
    const [S, H, U] = ["5", "6", "7"].map((c) => c.repeat(40));
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(
              B,
              index(
                B,
                [
                  issue("issues/wrap.md", {
                    added_by: commit(B, SECOND),
                    changed_by: commit(B, SECOND),
                  }),
                ],
                "diff",
              ),
            ),
            // Ines pushes a commit that gives Rhea as its author.
            full(
              S!,
              index(
                S!,
                [comment("relayed", S!, { name: "rhea", email: RHEA })],
                "diff",
              ),
            ),
            // Carol (12) pushes her own; a fork's commit nobody pushed here names Rhea too.
            full(
              U!,
              index(
                U!,
                [
                  comment("honest", H!, {
                    name: "Carol",
                    email: "12+carol@noreply.127.0.0.1",
                  }),
                  comment("unpushed", U!, { name: "rhea", email: RHEA }),
                ],
                "diff",
              ),
            ),
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      pushedBy(access, { [B]: 7, [H!]: 12 });
      ProvenanceSql.recordCommits(
        access.context.sql,
        [S!],
        {
          act: actOf(11, null, { login: "ines" }),
          reason: "push",
          session: null,
        },
        2,
        T0,
      );
      for (let i = 0; i < 4; i += 1) await RecordOps.compute(access, T0 + i);
      const sql = access.context.sql;
      const number = IssuesSql.selectFileNumber(sql, "issues/wrap.md")!;
      return {
        talk: RecordOps.conversation(
          access,
          "issues/wrap.md",
          "admin",
        ).comments.map((c) => [c.path, c.added?.author]),
        rest: (
          await RecordNumbers.comments(
            access,
            RecordNumbers.fileAt(sql, number)!,
            { offset: 0, limit: 10 },
          )
        ).items.map((c) => [
          c.file?.path,
          c.author.accountId,
          c.file?.author,
          c.file?.claimed,
        ]),
        actors: sql
          .exec<{ actor_id: number | null; subject_id: string }>(
            "SELECT actor_id, subject_id FROM repo_events WHERE type = 'record.file_changed' ORDER BY seq",
          )
          .toArray()
          .map((r) => r.actor_id),
      };
    });
    expect(out.talk).toEqual([
      ["issues/wrap/honest.md", { accountId: 12, name: "Carol" }],
      [
        "issues/wrap/relayed.md",
        {
          accountId: 11,
          name: "ines",
          claimed: { name: "rhea", accountId: 3 },
        },
      ],
      [
        "issues/wrap/unpushed.md",
        {
          accountId: null,
          name: "ghost",
          claimed: { name: "rhea", accountId: 3 },
        },
      ],
    ]);
    // As the API reads it: Ines's, the claim beside it; never Rhea's.
    expect(out.rest).toEqual([
      ["issues/wrap/honest.md", 12, "Carol", undefined],
      ["issues/wrap/relayed.md", 11, "ines", "rhea"],
      // Nobody (Issues.NOBODY), as GitHub's ghost.
      ["issues/wrap/unpushed.md", 0, "ghost", "rhea"],
    ]);
    // Who hears of it hears Ines did it.
    expect(out.actors).not.toContain(3);
    expect(out.actors).toContain(11);
  });

  it("credits a comment a CI job pushed to the job's bot, in the index, the conversation and REST", async () => {
    const [S, H] = ["5", "6"].map((c) => c.repeat(40));
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(B, index(B, [issue("issues/wrap.md", {})], "diff")),
            full(
              S!,
              index(
                S!,
                [
                  // The job commits under its own name, at GitHub's address for it.
                  comment("own", S!, {
                    name: "github-actions[bot]",
                    email:
                      "41898282+github-actions[bot]@users.noreply.github.com",
                  }),
                  // And one that gives Rhea as its author.
                  comment("relayed", H!, { name: "rhea", email: RHEA }),
                ],
                "diff",
              ),
            ),
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      pushedBy(access, { [B]: 7 });
      ProvenanceSql.recordCommits(
        access.context.sql,
        [S!, H!],
        {
          act: actOf(JOB_ID, null, { login: JOB_LOGIN }),
          reason: "push",
          session: null,
        },
        2,
        T0,
      );
      for (let i = 0; i < 3; i += 1) await RecordOps.compute(access, T0 + i);
      const sql = access.context.sql;
      const number = IssuesSql.selectFileNumber(sql, "issues/wrap.md")!;
      return {
        talk: RecordOps.conversation(
          access,
          "issues/wrap.md",
          "admin",
        ).comments.map((c) => [c.path, c.added?.author]),
        rest: (
          await RecordNumbers.comments(
            access,
            RecordNumbers.fileAt(sql, number)!,
            { offset: 0, limit: 10 },
          )
        ).items.map((c) => [
          c.file?.path,
          c.author.accountId,
          c.file?.author,
          c.file?.claimed,
        ]),
      };
    });
    expect(out.talk).toEqual([
      ["issues/wrap/own.md", { accountId: JOB_ID, name: JOB_LOGIN }],
      [
        "issues/wrap/relayed.md",
        {
          accountId: JOB_ID,
          name: JOB_LOGIN,
          claimed: { name: "rhea", accountId: 3 },
        },
      ],
    ]);
    expect(out.rest).toEqual([
      ["issues/wrap/own.md", JOB_ID, JOB_LOGIN, undefined],
      ["issues/wrap/relayed.md", JOB_ID, JOB_LOGIN, "rhea"],
    ]);
  });

  it("credits stored rows a job pushed to its bot, and leaves one whose push names no account its own name, as record-credit.ts does", () =>
    withCollab((access) => {
      const sql = access.context.sql;
      // The commit's sha, who pushed it (undefined: no push seen), and what the row holds.
      const rows: readonly (readonly [
        string,
        number | null | undefined,
        Record_.Who,
      ])[] = [
        ["1", JOB_ID, { accountId: null, name: JOB_LOGIN }],
        ["2", JOB_ID, { accountId: 3, name: "rhea" }],
        ["3", JOB_ID, { accountId: null, name: "Release" }],
        ["4", null, { accountId: null, name: JOB_LOGIN }],
        ["5", null, { accountId: 3, name: "rhea" }],
        ["6", undefined, { accountId: null, name: "Release" }],
      ];
      for (const [c, pusher, who] of rows) {
        const sha = c.repeat(40);
        sql.exec(
          "INSERT INTO record_history (subject, sha, at, author, changed, body, comments, created) VALUES ('issues/wrap.md', ?, ?, ?, '[]', 0, '[]', 0)",
          sha,
          SECOND,
          JSON.stringify(who),
        );
        if (pusher === undefined) continue;
        pushedBy(access, { [sha]: JOB_ID });
        sql.exec(
          "UPDATE commit_pushes SET agent_id = ? WHERE oid = ?",
          pusher,
          sha,
        );
      }
      // Run twice: a row it credited is left alone.
      sql.exec(credit0001);
      sql.exec(credit0001);
      const stored = sql
        .exec<{ author: string }>(
          "SELECT author FROM record_history WHERE subject = 'issues/wrap.md' ORDER BY sha",
        )
        .toArray()
        .map((r): Record_.Who => {
          const { ownerId, ...who } = JSON.parse(r.author) as Record_.Who;
          expect(ownerId ?? null).toBeNull();
          return who;
        });
      const credit = RecordCredit.creditor(
        sql,
        {
          who: (a) => ({
            accountId: a.name === "rhea" ? 3 : null,
            name: a.name,
          }),
        },
        rows.map(([c]) => c.repeat(40)),
      );
      const now = rows.map(([c, , who]) =>
        credit({
          sha: c.repeat(40),
          author: { name: who.name, email: "s@x.test" },
        }),
      );
      expect(stored).toEqual(now);
      expect(now).toEqual([
        { accountId: JOB_ID, name: JOB_LOGIN },
        {
          accountId: JOB_ID,
          name: JOB_LOGIN,
          claimed: { name: "rhea", accountId: 3 },
        },
        {
          accountId: JOB_ID,
          name: JOB_LOGIN,
          claimed: { name: "Release", accountId: null },
        },
        // Seen, by no account it names: the commit's own name, unless that's an account's.
        { accountId: null, name: JOB_LOGIN },
        {
          accountId: null,
          name: "ghost",
          claimed: { name: "rhea", accountId: 3 },
        },
        {
          accountId: null,
          name: "ghost",
          claimed: { name: "Release", accountId: null },
        },
      ]);
    }));

  it("credits rows stored before (the record-credit migration): the pusher where it's someone else, nobody where none was seen", () =>
    withCollab((access) => {
      const sql = access.context.sql;
      const row = (path: string, sha: string, by: Record_.Who) =>
        RecordSql.putFile(sql, "record_files", {
          path,
          project: "",
          kind: "comment",
          issue: "issues/wrap.md",
          title: "",
          front: "{}",
          state: null,
          body: "",
          body_truncated: 0,
          branch: null,
          diverged: 0,
          oid: sha,
          added_sha: sha,
          added_at: SECOND,
          added_by: JSON.stringify(by),
          changed_sha: sha,
          changed_at: SECOND,
          changed_by: JSON.stringify(by),
          built_from: A,
          parent: null,
          parent_written: null,
          parent_rel: null,
          parent_top: null,
          changed_keys: null,
        });
      const [S, H, U, L] = ["5", "6", "7", "8"].map((c) => c.repeat(40));
      row("issues/wrap/relayed.md", S!, { accountId: 3, name: "rhea" });
      row("issues/wrap/honest.md", H!, { accountId: 12, name: "Carol" });
      row("issues/wrap/unpushed.md", U!, { accountId: 3, name: "rhea" });
      row("issues/wrap/login.md", L!, { accountId: null, name: "Ines" });
      ProvenanceSql.recordCommits(
        sql,
        [S!, L!],
        {
          act: actOf(11, null, { login: "ines" }),
          reason: "push",
          session: null,
        },
        1,
        T0,
      );
      pushedBy(access, { [H!]: 12 });
      sql.exec(credit0001);
      // Run twice: a row it credited is left alone.
      sql.exec(credit0001);
      const by = (path: string) =>
        RecordSql.selectFileRow(sql, "record_files", path);
      expect(JSON.parse(by("issues/wrap/relayed.md")!.added_by!)).toEqual({
        accountId: 11,
        // The account says who: the migration reads no login.
        name: "ghost",
        ownerId: null,
        claimed: { name: "rhea", accountId: 3 },
      });
      expect(
        JSON.parse(by("issues/wrap/relayed.md")!.changed_by!),
      ).toMatchObject({ accountId: 11 });
      expect(JSON.parse(by("issues/wrap/honest.md")!.added_by!)).toEqual({
        accountId: 12,
        name: "Carol",
      });
      // No account by its address: the pusher's, what the commit says beside it.
      expect(JSON.parse(by("issues/wrap/login.md")!.added_by!)).toEqual({
        accountId: 11,
        name: "ghost",
        ownerId: null,
        claimed: { name: "Ines", accountId: null },
      });
      expect(JSON.parse(by("issues/wrap/unpushed.md")!.added_by!)).toEqual({
        accountId: null,
        name: "ghost",
        claimed: { name: "rhea", accountId: 3 },
      });
    }));

  it("credits a stored row of a rewritten commit as record-credit.ts does, through as many rewrites", () =>
    withCollab((access) => {
      const sql = access.context.sql;
      const sha = (n: number) => n.toString(16).repeat(40);
      // 1 is 3's own push; each of 2 to 5 rewrites the one before. 7 rewrites 6, which no account pushed.
      const pushes: readonly (readonly [
        number,
        number | null,
        number | null,
      ])[] = [
        [1, 3, null],
        [2, 11, 1],
        [3, 12, 2],
        [4, 13, 3],
        [5, 14, 4],
        [6, null, 1],
        [7, 11, 6],
        // Its original's push wasn't seen.
        [8, 12, 9],
      ];
      for (const [n, who, origin] of pushes) {
        pushedBy(access, { [sha(n)]: who ?? 15 });
        sql.exec(
          "UPDATE commit_pushes SET agent_id = ?, origin = ? WHERE oid = ?",
          who,
          origin === null ? null : sha(origin),
          sha(n),
        );
      }
      const shas = pushes.map(([n]) => sha(n));
      for (const s of shas)
        sql.exec(
          "INSERT INTO record_history (subject, sha, at, author, changed, body, comments, created) VALUES ('issues/wrap.md', ?, ?, ?, '[]', 0, '[]', 0)",
          s,
          SECOND,
          JSON.stringify({ accountId: 99, name: "someone" }),
        );
      sql.exec(credit0001);
      const stored = new Map(
        sql
          .exec<{ sha: string; who: number | null }>(
            "SELECT sha, json_extract(author, '$.accountId') AS who FROM record_history WHERE subject = 'issues/wrap.md'",
          )
          .toArray()
          .map((r) => [r.sha, r.who]),
      );
      const credit = RecordCredit.creditor(
        sql,
        { who: (a) => ({ accountId: 99, name: a.name }) },
        shas,
      );
      const now = shas.map(
        (s) =>
          credit({ sha: s, author: { name: "someone", email: "s@x.test" } })
            .accountId,
      );
      expect(shas.map((s) => stored.get(s))).toEqual(now);
      expect(now).toEqual([3, 3, 3, 3, 11, 3, 11, 12]);
    }));
});
/** Run the pages of an item's people that wait on the queue (notify-actor.ts), as its alarm would. */
async function tellPages(access: Repo.ContextAccess): Promise<void> {
  for (;;) {
    const rows = access.context.sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'notify/participant-page' RETURNING payload",
      )
      .toArray();
    if (rows.length === 0) return;
    for (const r of rows)
      await NotifyActor.receive(
        access,
        JSON.parse(r.payload) as NotifyActor.Message,
      );
  }
}

describe("record: whom a diff tells", () => {
  const DIRECTORY: Record<string, number> = {
    bob: 11,
    carol: 12,
    dave: 13,
    erin: 14,
    // The owner's agent named bob: a bare @bob in the owner's repository is this agent.
    "acme/bob": 90,
    // An agent by its id's range (directory isAgentId): its mentions are kept, and heard.
    "acme/scout": AGENT_IDS + 5,
  };
  const directory = (_owner: number, names: readonly string[]) =>
    Promise.resolve({
      owner: { login: "acme", organization: true },
      ids: new Map(
        names.flatMap((n) => {
          const id = DIRECTORY[n];
          return id === undefined ? [] : [[n, id] as const];
        }),
      ),
    });

  it("delivers a comment file's mention to an agent as whoever pushed it, and as nobody when none was seen", async () => {
    // The wake judge and take_delivery take the delivery's actor at its word.
    const [P, N] = ["5", "7"].map((c) => c.repeat(40)) as [string, string];
    const rhea = { name: "rhea", email: "3+rhea@noreply.127.0.0.1" };
    const said = (name: string, sha: string): CodeRecordFile => ({
      path: `issues/wrap/${name}.md`,
      project: "",
      kind: "comment",
      issue: "issues/wrap.md",
      title: "",
      front: {},
      body: "@acme/scout please look.",
      body_truncated: false,
      oid: sha,
      added_by: { sha, subject: "a comment", at: SECOND, author: rhea },
      changed_by: { sha, subject: "a comment", at: SECOND, author: rhea },
    });
    const actors = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(B, index(B, [issue("issues/wrap.md", {})], "diff")),
            full(P, index(P, [said("pushed", P)], "diff")),
            full(N, index(N, [said("unseen", N)], "diff")),
          ],
          [],
        ),
        directory,
      );
      push(access, ZERO, A, T0);
      pushedBy(access, { [B]: 7, [P]: 11 });
      for (let i = 0; i < 4; i += 1) await RecordOps.compute(access, T0 + i);
      return access.context.sql
        .exec<{ event: string }>(
          "SELECT event FROM replication_out WHERE dest LIKE ? AND event LIKE '%inbox/delivery%' ORDER BY seq",
          `inbox:${String(AGENT_IDS + 5)}%`,
        )
        .toArray()
        .map((r) => {
          const { delivery: d } = JSON.parse(r.event) as {
            delivery: Inbox.Delivery;
          };
          return [d.reason, d.actor?.accountId ?? null];
        });
    });
    expect(actors).toEqual([
      ["mention", 11],
      ["mention", null],
    ]);
  });

  it("tells a column's new and old top card's assignees `next`, under each card's own subject", async () => {
    const out = await withCollab(async (plain) => {
      const card = (
        path: string,
        state: string,
        rank: number,
        who: string,
        sha: string,
      ): CodeRecordFile =>
        issue(path, {
          front: { state, rank: String(rank), assignees: [who] },
          ...(sha === B
            ? { added_by: commit(B, SECOND, "7+alice@noreply.127.0.0.1") }
            : {}),
          changed_by: commit(
            sha,
            SECOND,
            sha === B
              ? "7+alice@noreply.127.0.0.1"
              : "13+dave@noreply.127.0.0.1",
          ),
        });
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(
              B,
              index(
                B,
                [
                  card("issues/a.md", "todo", 1, "erin", B),
                  card("issues/b.md", "todo", 2, "carol", B),
                ],
                "diff",
              ),
            ),
            // Dave moves a to doing: b is todo's top now, and a is doing's.
            full(
              C,
              index(C, [card("issues/a.md", "doing", 1, "erin", C)], "diff"),
            ),
          ],
          [],
        ),
        directory,
      );
      push(access, ZERO, A, T0);
      for (let i = 0; i < 3; i += 1) await RecordOps.compute(access, T0 + i);
      return access.context.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM repo_events WHERE type = 'record.file_changed' ORDER BY seq",
        )
        .toArray()
        .map(
          (r) =>
            JSON.parse(r.payload) as {
              path: string;
              tell: unknown;
              own: unknown;
            },
        )
        .map((p) => [p.path, p.tell, p.own]);
    });
    // a leads a column before and after (doing's now), so whose turn it is changed only for b.
    expect(out.slice(-2)).toEqual([
      [
        "issues/b.md",
        [{ accountId: 12, reason: "next" }],
        { 12: { was: { top: "0" }, now: { top: "1" } } },
      ],
      [
        "issues/a.md",
        [{ accountId: 14, reason: "next" }],
        { 14: { was: { top: "1" }, now: { top: "1" } } },
      ],
    ]);
  });

  it("doesn't tell an agent of its own edit when it commits as <name>@agents.invalid", async () => {
    const out = await withCollab(async (plain) => {
      // Assigned to the owner's agent bob (90) and to Carol; bob edits the body under its bare name.
      const task = (body: string, sha: string): CodeRecordFile =>
        issue("issues/task.md", {
          front: { state: "todo", assignees: ["bob", "carol"] },
          body,
          ...(sha === B
            ? { added_by: commit(B, SECOND, "7+alice@noreply.127.0.0.1") }
            : {}),
          changed_by: commit(
            sha,
            SECOND,
            sha === B ? "7+alice@noreply.127.0.0.1" : "bob@agents.invalid",
          ),
        });
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(B, index(B, [task("First.", B)], "diff")),
            full(C, index(C, [task("Second.", C)], "diff")),
          ],
          [],
        ),
        directory,
      );
      push(access, ZERO, A, T0);
      pushedBy(access, { [B]: 7, [C]: 90 });
      for (let i = 0; i < 3; i += 1) await RecordOps.compute(access, T0 + i);
      return access.context.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM repo_events WHERE type = 'record.file_changed' ORDER BY seq",
        )
        .toArray()
        .map((r) => (JSON.parse(r.payload) as { tell: unknown }).tell)
        .at(-1);
    });
    // Carol hears of the edit; bob, whose edit it is, doesn't.
    expect(out).toEqual([{ accountId: 12, reason: "assign" }]);
  });

  it("tells a closed issue's confirmer (its filer, else its parent's first assignee) goal_closed, a reopen state_change, a column change no one", async () => {
    const D = "d".repeat(40);
    const E = "e".repeat(40);
    const F = "f".repeat(40);
    // Each file added in a commit of its own: one commit is one pusher's.
    const [B1, B2, B3] = ["1", "2", "3"].map((c) => c.repeat(40));
    const out = await withCollab(async (plain) => {
      const by = (sha: string, who: string) => commit(sha, SECOND, who);
      const DAVE = "13+dave@noreply.127.0.0.1";
      // Filed by Alice (7), assigned to Dave (13): Alice confirms.
      const wrap = (state: string, sha: string): CodeRecordFile =>
        issue("issues/wrap.md", {
          front: { state, assignees: ["dave"] },
          ...(sha === B
            ? { added_by: by(B1!, "7+alice@noreply.127.0.0.1") }
            : {}),
          changed_by: by(sha, DAVE),
        });
      // Filed by Dave for himself, under an epic Erin (14) holds: Erin confirms.
      const own = (state: string, sha: string): CodeRecordFile =>
        issue("issues/own.md", {
          front: { state, assignees: ["dave"], parent: "epic.md" },
          ...(sha === B ? { added_by: by(B2!, DAVE) } : {}),
          changed_by: by(sha, DAVE),
        });
      const epic = issue("issues/epic.md", {
        front: { state: "doing", assignees: ["erin"] },
        added_by: by(B3!, "14+erin@noreply.127.0.0.1"),
        changed_by: by(B3!, "14+erin@noreply.127.0.0.1"),
      });
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(B, index(B, [epic, wrap("todo", B), own("todo", B)], "diff")),
            full(C, index(C, [wrap("doing", C)], "diff")),
            full(D, index(D, [wrap("done", D), own("done", D)], "diff")),
            full(E, index(E, [wrap("doing", E)], "diff")),
            full(F, index(F, [], "diff")),
          ],
          [],
        ),
        directory,
      );
      push(access, ZERO, A, T0);
      pushedBy(access, {
        [B]: 13,
        [B1!]: 7,
        [B2!]: 13,
        [B3!]: 14,
        [C]: 13,
        [D]: 13,
        [E]: 13,
      });
      for (let i = 0; i < 5; i += 1) await RecordOps.compute(access, T0 + i);
      return access.context.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM repo_events WHERE type = 'record.file_changed' ORDER BY seq",
        )
        .toArray()
        .map((r) => JSON.parse(r.payload) as { path?: string; tell: unknown })
        .map((p) => p.tell);
    });
    expect(out.slice(-3)).toEqual([
      [{ accountId: 7, reason: "goal_closed" }],
      [{ accountId: 14, reason: "goal_closed" }],
      [{ accountId: 7, reason: "state_change" }],
    ]);
    // todo → doing (C) told no one: a column change is `next`'s.
    expect(out).not.toContainEqual([
      { accountId: 7, reason: "state_change" },
      expect.anything(),
    ]);
  });

  it("tells whoever assigned an assignee before the filer, each confirmer once; a close nobody holds its filer; a reopen its assignees (collab-lead's rules)", async () => {
    const D = "d".repeat(40);
    const E = "e".repeat(40);
    const out = await withCollab(async (plain) => {
      const ALICE = "7+alice@noreply.127.0.0.1";
      const DAVE = "13+dave@noreply.127.0.0.1";
      const ERIN = "14+erin@noreply.127.0.0.1";
      // Each filed by Alice (7) at B; at C, a commit Alice wrote and Bob (11) pushed assigns them.
      const file = (
        path: string,
        state: string,
        assignees: string[],
        sha: string,
        author: string,
      ): CodeRecordFile =>
        issue(path, {
          front: { state, assignees },
          ...(sha === B ? { added_by: commit(B, SECOND, ALICE) } : {}),
          changed_by: commit(sha, SECOND, author),
        });
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(
              B,
              index(
                B,
                [
                  file("issues/wrap.md", "todo", [], B, ALICE),
                  file("issues/solo.md", "todo", [], B, ALICE),
                  file("issues/pair.md", "todo", [], B, ALICE),
                ],
                "diff",
              ),
            ),
            full(
              C,
              index(
                C,
                [
                  file("issues/wrap.md", "todo", ["dave"], C, ALICE),
                  file("issues/pair.md", "todo", ["dave", "carol"], C, ALICE),
                ],
                "diff",
              ),
            ),
            // Dave closes all three.
            full(
              D,
              index(
                D,
                [
                  file("issues/wrap.md", "done", ["dave"], D, DAVE),
                  file("issues/solo.md", "done", [], D, DAVE),
                  file("issues/pair.md", "done", ["dave", "carol"], D, DAVE),
                ],
                "diff",
              ),
            ),
            // Erin reopens wrap.
            full(
              E,
              index(
                E,
                [file("issues/wrap.md", "todo", ["dave"], E, ERIN)],
                "diff",
              ),
            ),
          ],
          [],
        ),
        directory,
      );
      push(access, ZERO, A, T0);
      pushedBy(access, { [B]: 7, [D]: 13, [E]: 14 });
      await RecordOps.compute(access, T0);
      await RecordOps.compute(access, T0 + 1);
      ProvenanceSql.recordCommits(
        access.context.sql,
        [C],
        {
          act: actOf(11),
          reason: "push",
          session: null,
        },
        1,
        T0,
      );
      for (let i = 2; i < 5; i += 1) await RecordOps.compute(access, T0 + i);
      return access.context.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM repo_events WHERE type = 'record.file_changed' ORDER BY seq",
        )
        .toArray()
        .map((r) => JSON.parse(r.payload) as { path: string; tell: unknown })
        .map((p) => [p.path, p.tell]);
    });
    expect(out.slice(-4)).toEqual([
      // Bob assigned Dave: Bob confirms, not Alice who filed it.
      ["issues/wrap.md", [{ accountId: 11, reason: "goal_closed" }]],
      // Nobody held it: its filer hears it.
      ["issues/solo.md", [{ accountId: 7, reason: "goal_closed" }]],
      // Bob confirms both Dave and Carol: told once. (Carol hears `next`: pair left todo's top.)
      [
        "issues/pair.md",
        [
          { accountId: 11, reason: "goal_closed" },
          { accountId: 12, reason: "next" },
        ],
      ],
      // Erin's reopen: Bob, who assigned the work, and Dave, who has it back.
      [
        "issues/wrap.md",
        [
          { accountId: 11, reason: "state_change" },
          { accountId: 13, reason: "state_change" },
        ],
      ],
    ]);
  });

  it("keeps who assigned whom across a rename: a close of the moved file tells the assigner, not the mover (plat-record's review of /34)", async () => {
    const D = "d".repeat(40);
    const E = "e".repeat(40);
    const out = await withCollab(async (plain) => {
      const ALICE = "7+alice@noreply.127.0.0.1";
      const DAVE = "13+dave@noreply.127.0.0.1";
      const ERIN = "14+erin@noreply.127.0.0.1";
      const file = (
        path: string,
        state: string,
        assignees: string[],
        sha: string,
        author: string,
      ): CodeRecordFile =>
        issue(path, {
          front: { state, assignees },
          added_by: commit(sha === B ? B : D, SECOND, sha === B ? ALICE : ERIN),
          changed_by: commit(sha, SECOND, author),
        });
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(
              B,
              index(B, [file("issues/wrap.md", "todo", [], B, ALICE)], "diff"),
            ),
            // Alice wrote it, Bob (11) pushed it: Bob assigned Dave.
            full(
              C,
              index(
                C,
                [file("issues/wrap.md", "todo", ["dave"], C, ALICE)],
                "diff",
              ),
            ),
            // Erin moves it, and adds Carol.
            full(
              D,
              index(
                D,
                [
                  {
                    path: "issues/wrap.md",
                    project: "",
                    kind: "issue",
                    deleted: true,
                  },
                  file("issues/moved.md", "todo", ["dave", "carol"], D, ERIN),
                ],
                "diff",
              ),
            ),
            // Dave closes it.
            full(
              E,
              index(
                E,
                [file("issues/moved.md", "done", ["dave", "carol"], E, DAVE)],
                "diff",
              ),
            ),
          ],
          [],
        ),
        directory,
      );
      push(access, ZERO, A, T0);
      pushedBy(access, { [B]: 7, [D]: 14, [E]: 13 });
      await RecordOps.compute(access, T0);
      await RecordOps.compute(access, T0 + 1);
      ProvenanceSql.recordCommits(
        access.context.sql,
        [C],
        {
          act: actOf(11),
          reason: "push",
          session: null,
        },
        1,
        T0,
      );
      for (let i = 2; i < 5; i += 1) await RecordOps.compute(access, T0 + i);
      return {
        renamed: RecordSql.selectRenamedTo(
          access.context.sql,
          "issues/wrap.md",
        ),
        last: access.context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'record.file_changed' ORDER BY seq DESC LIMIT 2",
          )
          .toArray()
          .map(
            (r) =>
              JSON.parse(r.payload) as {
                path: string;
                tell: { accountId: number; reason: string }[];
              },
          )
          .map((p) => [p.path, p.tell]),
      };
    });
    expect(out.renamed).toBe("issues/moved.md");
    expect(out.last).toEqual([
      // Dave's confirmer is still Bob; Carol's is Erin, who added her in the move.
      [
        "issues/moved.md",
        [
          { accountId: 11, reason: "goal_closed" },
          { accountId: 14, reason: "goal_closed" },
          // The close emptied todo's top: Carol hears `next` (Dave closed it).
          { accountId: 12, reason: "next" },
        ],
      ],
      // The move told only whom it added: Dave held it already, and a moved top is the same card,
      // so no `next` (collab-watches-port).
      ["issues/moved.md", [{ accountId: 12, reason: "assign" }]],
    ]);
  });

  it("says what a file's change was, as facets: an assignment taken back, a comment deleted, the next card, a goal closed", async () => {
    const shas = ["b", "c", "d", "e", "f", "1"].map((c) => c.repeat(40));
    const CAROL = "12+carol@noreply.127.0.0.1";
    const wrap = (
      sha: string,
      state: string,
      assignees: string[],
    ): CodeRecordFile =>
      issue("issues/wrap.md", {
        front: { state, assignees },
        ...(sha === B ? { added_by: commit(B, SECOND) } : {}),
        changed_by: commit(sha, SECOND, sha === B ? undefined : CAROL),
      });
    const reply = (sha: string): CodeRecordFile => ({
      path: "issues/wrap/reply.md",
      project: "",
      kind: "comment",
      issue: "issues/wrap.md",
      title: "",
      front: {},
      body: "On it.",
      body_truncated: false,
      oid: "c".repeat(40),
      added_by: commit(sha, SECOND, CAROL),
      changed_by: commit(sha, SECOND, CAROL),
    });
    const steps: ((sha: string) => CodeRecordFile)[] = [
      (sha) => wrap(sha, "todo", []),
      (sha) => wrap(sha, "todo", ["dave"]),
      reply,
      () => ({
        path: "issues/wrap/reply.md",
        project: "",
        kind: "comment",
        deleted: true,
      }),
      (sha) => wrap(sha, "todo", []),
      (sha) => wrap(sha, "done", []),
    ];
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            ...shas.map((sha, i) =>
              full(sha, index(sha, [steps[i]!(sha)], "diff")),
            ),
          ],
          [],
        ),
        directory,
      );
      push(access, ZERO, A, T0);
      pushedBy(
        access,
        Object.fromEntries(shas.map((sha, i) => [sha, i === 0 ? 7 : 12])),
      );
      for (let i = 0; i <= steps.length; i += 1) {
        await RecordOps.compute(access, T0 + i);
        await tellPages(access);
      }
      return access.context.sql
        .exec<{ dest: string; event: string }>(
          "SELECT dest, event FROM replication_out WHERE event LIKE '%inbox/delivery%' ORDER BY seq",
        )
        .toArray()
        .map((r) => {
          const { delivery: d } = JSON.parse(r.event) as {
            delivery: Inbox.Delivery;
          };
          return [
            /^inbox:(\d+)/.exec(r.dest)?.[1],
            d.look ? "look" : d.reason,
            d.state?.was,
            d.state?.now,
          ];
        });
    });
    // The comment, quoted from its row by its id (never from the event), and taken back by its id.
    const said = "wrote:comment:1500000001";
    const words = JSON.stringify({
      by: 12,
      at: SECOND,
      words: "On it.",
      more: false,
      passages: [],
    });
    const posted = [
      { comments: "0", [said]: "" },
      { comments: "1", [said]: words },
    ];
    const deleted = [{ comments: "1" }, { comments: "0" }];
    // Its words go by themselves, to whoever may hold them: nobody's news.
    const unsaid = [null, { [said]: "" }, { [said]: "" }];
    expect(out.filter(([id]) => id === "13")).toEqual([
      // Assigned, and the only card in its column.
      ["13", "assign", { assigned: "0" }, { assigned: "1" }],
      ["13", "comment", ...posted],
      ["13", "comment", ...deleted],
      ["13", ...unsaid],
      ["13", "assign", { assigned: "1" }, { assigned: "0" }],
    ]);
    // Its filer: the same comment and its undoing, then the goal, closed with nobody on it.
    expect(out.filter(([id]) => id === "7")).toEqual([
      ["7", "comment", ...posted],
      ["7", "comment", ...deleted],
      ["7", ...unsaid],
      ["7", "goal_closed", { state: "open" }, { state: "closed" }],
    ]);
  });

  it("sends a file comment's edited words to whoever may hold the old ones, and takes them back from whom it names no more", async () => {
    const CAROL = "12+carol@noreply.127.0.0.1";
    const C = "c".repeat(40);
    const D = "d".repeat(40);
    const reply = (sha: string, body: string): CodeRecordFile => ({
      path: "issues/wrap/reply.md",
      project: "",
      kind: "comment",
      issue: "issues/wrap.md",
      title: "",
      front: {},
      body,
      body_truncated: false,
      oid: sha,
      added_by: commit(C, SECOND, CAROL),
      changed_by: commit(sha, SECOND, CAROL),
    });
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(
              B,
              index(
                B,
                [
                  issue("issues/wrap.md", {
                    front: { state: "todo", assignees: [] },
                    added_by: commit(B, SECOND),
                    changed_by: commit(B, SECOND),
                  }),
                ],
                "diff",
              ),
            ),
            full(C, index(C, [reply(C, "@dave the old secret")], "diff")),
            full(D, index(D, [reply(D, "Never mind.")], "diff")),
          ],
          [],
        ),
        directory,
      );
      push(access, ZERO, A, T0);
      // Alice (7) filed it; Carol (12) pushed the reply and its edit.
      pushedBy(access, { [B]: 7, [C]: 12, [D]: 12 });
      for (let i = 0; i < 4; i += 1) await RecordOps.compute(access, T0 + i);
      await tellPages(access);
      return access.context.sql
        .exec<{ dest: string; event: string }>(
          "SELECT dest, event FROM replication_out WHERE event LIKE '%inbox/delivery%' ORDER BY seq",
        )
        .toArray()
        .flatMap((r) => {
          const { delivery: d } = JSON.parse(r.event) as {
            delivery: Inbox.Delivery;
          };
          if (d.rewrite !== true) return [];
          return [
            [
              Number(/^inbox:(\d+)/.exec(r.dest)?.[1]),
              Object.values(d.state?.now ?? {}).map((v) =>
                v === "" ? "" : (JSON.parse(v) as { words: string }).words,
              ),
            ],
          ];
        });
    });
    // Its filer and its author; then Dave, whom only the old words named.
    expect(Object.fromEntries(out)).toEqual({
      7: ["Never mind."],
      12: ["Never mind."],
      13: [""],
    });
  });

  it("tells whom an issue file newly names (an edit only whom it adds), its new assignees, and a comment's issue's people", async () => {
    const out = await withCollab(async (plain) => {
      const wrap = (body: string, at: number, sha: string): CodeRecordFile =>
        issue("issues/wrap.md", {
          front: { state: "open", assignees: ["dave"] },
          body,
          ...(sha === B ? { added_by: commit(B, at) } : {}),
          changed_by: commit(sha, at),
        });
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(
              B,
              index(
                B,
                [wrap("@bob and @carol, see `@nobody`.", SECOND, B)],
                "diff",
              ),
            ),
            full(
              C,
              index(
                C,
                [
                  wrap(
                    "@bob and @carol, see `@nobody`. Also @erin.",
                    SECOND,
                    C,
                  ),
                ],
                "diff",
              ),
            ),
            full(
              "d".repeat(40),
              index(
                "d".repeat(40),
                [
                  {
                    path: "issues/wrap/2026-12-15-carol.md",
                    project: "",
                    kind: "comment",
                    issue: "issues/wrap.md",
                    title: "",
                    front: {},
                    body: "On it.",
                    body_truncated: false,
                    oid: "c".repeat(40),
                    added_by: commit(
                      "d".repeat(40),
                      SECOND,
                      "12+carol@noreply.127.0.0.1",
                    ),
                    changed_by: commit(
                      "d".repeat(40),
                      SECOND,
                      "12+carol@noreply.127.0.0.1",
                    ),
                  },
                ],
                "diff",
              ),
            ),
            full(
              "e".repeat(40),
              index(
                "e".repeat(40),
                [
                  {
                    path: "issues/wrap/2026-12-16-erin.md",
                    project: "",
                    kind: "comment",
                    issue: "issues/wrap.md",
                    title: "",
                    front: {},
                    body: "Done.",
                    body_truncated: false,
                    oid: "e".repeat(40),
                    added_by: commit(
                      "e".repeat(40),
                      SECOND + 1,
                      "14+erin@noreply.127.0.0.1",
                    ),
                    changed_by: commit(
                      "e".repeat(40),
                      SECOND + 1,
                      "14+erin@noreply.127.0.0.1",
                    ),
                  },
                ],
                "diff",
              ),
            ),
          ],
          [],
        ),
        directory,
      );
      push(access, ZERO, A, T0);
      pushedBy(access, {
        [B]: 7,
        [C]: 7,
        ["d".repeat(40)]: 12,
        ["e".repeat(40)]: 14,
      });
      for (let i = 0; i < 5; i += 1) await RecordOps.compute(access, T0 + i);
      const sql = access.context.sql;
      return {
        tells: sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'record.file_changed' ORDER BY seq",
          )
          .toArray()
          .map((r) => (JSON.parse(r.payload) as { tell: unknown }).tell),
        delivered: sql
          .exec<{ dest: string; event: string }>(
            "SELECT dest, event FROM replication_out WHERE event LIKE '%inbox/delivery%' ORDER BY seq",
          )
          .toArray()
          .map((r) => {
            const d = (
              JSON.parse(r.event) as {
                delivery: {
                  reason: string;
                  subject: { type: string; path: string };
                };
              }
            ).delivery;
            return [r.dest, d.reason, d.subject.type, d.subject.path];
          }),
      };
    });
    expect(out.tells).toEqual([
      // Opened by Alice (account 7): the bare @bob is the owner's agent; code spans name no one.
      [
        { accountId: 90, reason: "mention" },
        { accountId: 12, reason: "mention" },
        { accountId: 13, reason: "assign" },
      ],
      // The edit adds @erin only, and tells Dave, whose work the description is.
      [
        { accountId: 14, reason: "mention" },
        { accountId: 13, reason: "assign" },
      ],
      // Carol's comment: the issue's assignee and its filer, never Carol herself.
      [
        { accountId: 13, reason: "comment" },
        { accountId: 7, reason: "comment" },
      ],
      // Erin's: the same. Carol, who commented before, is told by notify (below), not by the tells.
      [
        { accountId: 13, reason: "comment" },
        { accountId: 7, reason: "comment" },
      ],
    ]);
    // Carol hears Erin's comment, as on GitHub (her only `comment`); Erin doesn't hear her own.
    expect(
      out.delivered.filter(
        (d) => String(d[0]).startsWith("inbox:12@") && d[1] === "comment",
      ).length,
    ).toBe(1);
    expect(
      out.delivered.filter(
        (d) => String(d[0]).startsWith("inbox:14@") && d[1] === "comment",
      ).length,
    ).toBe(0);
    expect(out.delivered[0]).toEqual([
      expect.stringContaining("90"),
      "mention",
      "File",
      "issues/wrap.md",
    ]);
  });
  it("keeps on an issue file's comment the agents it mentions, heard when they hear the push's tell (program#379)", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [])),
            full(
              B,
              index(
                B,
                [
                  issue("issues/wrap.md", {
                    front: { state: "open" },
                    body: "Wrap it up.",
                    added_by: commit(B, SECOND),
                    changed_by: commit(B, SECOND),
                  }),
                ],
                "diff",
              ),
            ),
            full(
              C,
              index(
                C,
                [
                  {
                    path: "issues/wrap/2026-12-17-carol.md",
                    project: "",
                    kind: "comment",
                    issue: "issues/wrap.md",
                    title: "",
                    front: {},
                    body: "@acme/scout and @erin, can you take it?",
                    body_truncated: false,
                    oid: C,
                    added_by: commit(C, SECOND, "12+carol@noreply.127.0.0.1"),
                    changed_by: commit(C, SECOND, "12+carol@noreply.127.0.0.1"),
                  },
                ],
                "diff",
              ),
            ),
          ],
          [],
        ),
        directory,
      );
      push(access, ZERO, A, T0);
      for (let i = 0; i < 3; i += 1) await RecordOps.compute(access, T0 + i);
      const sql = access.context.sql;
      const commentId =
        RecordSql.selectListed(sql, "issues/wrap/2026-12-17-carol.md")
          ?.comment_id ?? null;
      const told = sql
        .exec<{ seq: number }>(
          "SELECT seq FROM repo_events WHERE type = 'record.file_changed' ORDER BY seq DESC LIMIT 1",
        )
        .one().seq;
      const before = IssuesSql.selectMentionsHeard(
        sql,
        commentId === null ? [] : [commentId],
      );
      const kept = IssuesSql.insertMentionsHeard(sql, [
        { seq: told, accountId: AGENT_IDS + 5, at: T0 + 9, session: "s-9" },
      ]);
      const after = IssuesSql.selectMentionsHeard(
        sql,
        commentId === null ? [] : [commentId],
      );
      return { commentId, before, kept, after };
    });
    expect(out.commentId).not.toBeNull();
    const id = out.commentId ?? 0;
    // The agent only: erin, a person, reads the thread.
    expect(out.before.get(id)).toEqual([
      { accountId: AGENT_IDS + 5, heard: null },
    ]);
    expect(out.kept).toBe(1);
    expect(out.after.get(id)).toEqual([
      { accountId: AGENT_IDS + 5, heard: { at: T0 + 9, session: "s-9" } },
    ]);
  });
});

describe("record: the board", () => {
  const schemaFile: CodeRecordFile = {
    path: "issues/schema.yaml",
    project: "",
    kind: "issue_schema",
    title: "",
    front: {},
    body: "type: object\nproperties:\n  state:\n    enum: [todo, doing, done]\n",
    body_truncated: false,
  };
  const card = (
    path: string,
    title: string,
    front: Record<string, string | string[]>,
  ) => issue(path, { title, front });

  it("shows a repository's numbered issues as cards on the default columns, with no .githost folder, wherever they were moved", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const open = (
        title: string,
        minutes: number,
        place?: [string, number],
      ) => {
        const n = IssuesSql.allocateNumber(sql, "issue", null, T0);
        sql.exec(
          "INSERT INTO issues (number, title, author_id, author_relation, created_at, updated_at, board_state, board_rank) VALUES (?, ?, 1, 'owner', ?, ?, ?, ?)",
          n,
          title,
          T0 + minutes * 60_000,
          T0 + minutes * 60_000,
          place?.[0] ?? null,
          place?.[1] ?? null,
        );
        return n;
      };
      const first = open("Reported first", 1);
      const later = open("Reported later", 2);
      const doing = open("Being done", 3, ["doing", 1]);
      const shut = open("Fixed", 4, ["doing", 2]);
      IssuesSql.update(sql, {
        number: shut,
        state: "closed",
        updatedAt: T0 + 5 * 60_000,
      });
      const pull = IssuesSql.allocateNumber(sql, "pull", null, T0);
      sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, created_at, updated_at) VALUES (?, 1, 'A pull request', 1, 'owner', ?, ?)",
        pull,
        T0,
        T0,
      );
      const lay = (b: Record_.Board) =>
        b.columns.map((c) => [c.value, c.cards.map((k) => [k.path, k.number])]);
      const board = RecordOps.board(access, "", null, T0);
      const viewed = RecordOps.board(access, "", null, T0, {
        q: "is:open",
        me: undefined,
      });
      // A view's assignee: sees a numbered issue's assignees by the names the query wrote for them.
      sql.exec(
        "INSERT INTO issue_assignees (number, account_id, act) VALUES (?, 7, 0), (?, 8, 0)",
        later,
        doing,
      );
      const whose = (q: string, accounts: ReadonlyMap<number, string>) =>
        lay(RecordOps.board(access, "", null, T0, { q, me: "ines", accounts }));
      const assigned = {
        mona: whose("assignee:mona", new Map([[7, "mona"]])),
        mine: whose("assignee:@me", new Map([[8, "ines"]])),
        notMona: whose("is:open -assignee:mona", new Map([[7, "mona"]])),
        anyone: whose("has:assignee", new Map()),
        nobody: whose("no:assignee", new Map()),
      };
      // The roadmap's list: a numbered issue has no dates, so it's among the undated open cards.
      const listed = (q: string, undated: boolean) =>
        RecordOps.list(access, "", T0, {
          q,
          me: undefined,
          undated,
          after: null,
          writes: () => null,
          accounts: new Map([[7, "mona"]]),
        }).cards.map((c) => [c.path, c.number, c.movable, c.accounts]);
      const list = {
        dated: listed("", false),
        undated: listed("", true),
        mona: listed("assignee:mona", true),
      };
      // A reopen takes it out of the column it was moved to, as a close does: where its state puts it.
      IssuesSql.update(sql, {
        number: doing,
        state: "closed",
        updatedAt: T0 + 6 * 60_000,
      });
      IssuesSql.update(sql, {
        number: doing,
        state: "open",
        updatedAt: T0 + 7 * 60_000,
      });
      return {
        numbers: [first, later, doing, shut],
        schema: board.schema?.states,
        editable: board.columnsEditable,
        board: lay(board),
        viewed: lay(viewed),
        assigned,
        list,
        reopened: lay(RecordOps.board(access, "", null, T0)),
      };
    });
    const [first, later, doing, shut] = out.numbers;
    const card = (n: number | undefined) => [`#${String(n)}`, n];
    expect(out.schema).toEqual(["todo", "doing", "done"]);
    expect(out.editable).toBe(false);
    // Open ones with no place in the first column, newest first; the moved one where it was moved;
    // the closed one in the closed column; never the pull request.
    expect(out.board).toEqual([
      ["todo", [card(later), card(first)]],
      ["doing", [card(doing)]],
      ["done", [card(shut)]],
    ]);
    expect(out.viewed).toEqual([
      ["todo", [card(later), card(first)]],
      ["doing", [card(doing)]],
      ["done", []],
    ]);
    expect(out.assigned).toEqual({
      mona: [
        ["todo", [card(later)]],
        ["doing", []],
        ["done", []],
      ],
      mine: [
        ["todo", []],
        ["doing", [card(doing)]],
        ["done", []],
      ],
      notMona: [
        ["todo", [card(first)]],
        ["doing", [card(doing)]],
        ["done", []],
      ],
      anyone: [
        ["todo", [card(later)]],
        ["doing", [card(doing)]],
        ["done", []],
      ],
      nobody: [
        ["todo", [card(first)]],
        ["doing", []],
        ["done", [card(shut)]],
      ],
    });
    expect(out.list).toEqual({
      dated: [],
      undated: [
        [`#${String(first)}`, first, false, []],
        [`#${String(later)}`, later, false, [7]],
        [`#${String(doing)}`, doing, false, [8]],
      ],
      mona: [[`#${String(later)}`, later, false, [7]]],
    });
    expect(out.reopened).toEqual([
      ["todo", [card(doing), card(later), card(first)]],
      ["doing", []],
      ["done", [card(shut)]],
    ]);
  });

  it("moves a numbered issue on the board where it's kept, closing it in the closed column, with its move in its timeline", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const open = (title: string, minutes: number) => {
        const n = IssuesSql.allocateNumber(sql, "issue", null, T0);
        sql.exec(
          "INSERT INTO issues (number, title, author_id, author_relation, created_at, updated_at) VALUES (?, ?, 1, 'owner', ?, ?)",
          n,
          title,
          T0 + minutes * 60_000,
          T0 + minutes * 60_000,
        );
        return n;
      };
      const acting = (role: "read" | "triage"): Issues.Acting =>
        recorded({
          actor: { accountId: 7, ownerId: null },
          relation: "collaborator",
          role,
          act: actOf(7, null, { role }),
        });
      const columns = { closed: "done", first: "todo" };
      const a = open("First", 1);
      const b = open("Second", 2);
      const refused = (() => {
        try {
          IssuesOps.placeOnBoard(
            access,
            acting("read"),
            [{ number: a, column: "doing" }],
            columns,
            T0,
          );
          return null;
        } catch (e) {
          return e instanceof HttpError ? e.status : "other";
        }
      })();
      IssuesOps.placeOnBoard(
        access,
        acting("triage"),
        [
          { number: a, column: "doing", rank: "2" },
          { number: b, column: "done" },
        ],
        columns,
        T0 + 10,
      );
      const lay = (x: Record_.Board) =>
        x.columns.map((c) => [
          c.value,
          c.cards.map((k) => [k.number, k.rank, k.movable]),
        ]);
      const board = lay(
        RecordOps.board(access, "", null, T0, null, () => null),
      );
      // A move into an assignee's lane: whom it's for, set as the issue's own assignees are.
      IssuesOps.placeOnBoard(
        access,
        acting("triage"),
        [{ number: a, assignees: [7, 8] }],
        columns,
        T0 + 20,
      );
      const lane = RecordOps.board(access, "", null, T0)
        .columns.flatMap((c) => c.cards)
        .find((k) => k.number === a)?.accounts;
      return {
        lane,
        numbers: [a, b],
        refused,
        board,
        states: [a, b].map((n) => IssuesSql.selectRow(sql, n)?.state),
        events: sql
          .exec<{ number: number; event: string; data: string }>(
            "SELECT number, event, data FROM issue_events ORDER BY event_id",
          )
          .toArray()
          .map((r) => {
            const d = JSON.parse(r.data) as { from?: string; column?: string };
            return [r.number, r.event, d.from ?? null, d.column ?? null];
          }),
      };
    });
    const [a, b] = out.numbers;
    expect(out.refused).toBe(403);
    expect(out.lane).toEqual([7, 8]);
    expect(out.board).toEqual([
      ["todo", []],
      ["doing", [[a, "2", true]]],
      ["done", [[b, null, true]]],
    ]);
    expect(out.states).toEqual(["open", "closed"]);
    // Moved from where it stood (the first open column); the closed one says it closed, no more.
    expect(out.events).toEqual([
      [a, "moved_columns_in_project", "todo", "doing"],
      [b, "closed", null, null],
      // The lane move: each assignee, as the issue's own assignees say it.
      [a, "assigned", null, null],
      [a, "assigned", null, null],
    ]);
  });

  it("lists a column's unranked cards newest first after its ranked ones, so a card just made is on the first page", async () => {
    const at = (path: string, minutes: number | null, rank?: string) =>
      issue(path, {
        front: { state: "todo", ...(rank === undefined ? {} : { rank }) },
        ...(minutes === null
          ? {}
          : { added_by: commit(A, SECOND + minutes * 60_000) }),
      });
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(
              A,
              index(A, [
                schemaFile,
                at("issues/a-old.md", 1),
                at("issues/b-ranked.md", 0, "1"),
                at("issues/c-unknown.md", null),
                at("issues/z-new.md", 9),
                at("issues/m-mid.md", 5),
              ]),
            ),
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const paths = (b: Record_.Board) =>
        b.columns.find((c) => c.value === "todo")?.cards.map((k) => k.path);
      const page = { column: "todo", offset: 2 };
      return {
        plain: paths(RecordOps.board(access, "", null, T0)),
        // A view's query reads the board another way (BOARD_ALL, sorted here): the same order.
        viewed: paths(
          RecordOps.board(access, "", null, T0, {
            q: "is:open",
            me: undefined,
          }),
        ),
        // One column from an offset (an agent paging it), both ways, with its whole count.
        paged: RecordOps.board(access, "", null, T0, null, null, null, page)
          .columns.filter((c) => c.cards.length > 0)
          .map((c) => [c.value, c.count, c.cards.map((k) => k.path)]),
        pagedViewed: paths(
          RecordOps.board(
            access,
            "",
            null,
            T0,
            { q: "is:open", me: undefined },
            null,
            null,
            page,
          ),
        ),
      };
    });
    const order = [
      "issues/b-ranked.md",
      "issues/z-new.md",
      "issues/m-mid.md",
      "issues/a-old.md",
      "issues/c-unknown.md",
    ];
    expect(out.plain).toEqual(order);
    expect(out.viewed).toEqual(order);
    expect(out.paged).toEqual([["todo", 5, order.slice(2)]]);
    expect(out.pagedViewed).toEqual(order.slice(2));
  });

  it("columns by the schema's states (none first, unlisted before the closed one), cards by rank as a number, and a due filter", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(
              A,
              index(A, [
                schemaFile,
                card("issues/a.md", "Wrap the header", {
                  state: "todo",
                  rank: "10",
                }),
                card("issues/b.md", "Fix the footer", {
                  state: "todo",
                  rank: "2",
                  due: "2020-01-01",
                }),
                card("issues/c.md", "Wrap the footer text", { state: "doing" }),
                card("issues/d.md", "Blocked thing", { state: "blocked" }),
                card("issues/e.md", "No state yet", {
                  labels: ["ui", "ui", "bug"],
                }),
                card("issues/f.md", "Shipped header wrap", {
                  state: "done",
                  due: "2020-01-01",
                }),
              ]),
            ),
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      return {
        counts: RecordCounts.readCounts(access, ""),
        noCounts: (() => {
          try {
            RecordCounts.readCounts(access, "nowhere");
            return null;
          } catch (e) {
            return e instanceof HttpError ? e.status : e;
          }
        })(),
        board: RecordOps.board(access, "", null, Date.UTC(2026, 11, 15)),
        due: RecordOps.board(access, "", "2020-06-01", Date.UTC(2026, 11, 15)),
        schema: RecordOps.schema(access, ""),
        noProject: (() => {
          try {
            RecordOps.schema(access, "nowhere");
            return null;
          } catch (e) {
            return e instanceof HttpError ? e.status : e;
          }
        })(),
      };
    });
    expect(out.board.schema).toMatchObject({
      source: "issues/schema.yaml",
      states: ["todo", "doing", "done"],
      closed: "done",
    });
    // GET /record/schema: the same schema, its text, and where the project's own file goes.
    expect(out.schema).toMatchObject({
      project: "",
      source: "issues/schema.yaml",
      text: schemaFile.body,
      writeTo: "issues/schema.yaml",
      state: {
        key: "state",
        values: ["todo", "doing", "done"],
        closed: "done",
      },
    });
    expect(out.noProject).toBe(404);
    // GET /record/counts (main's readValueCounts): keys by use, each type, values by use, a list's
    // items once an issue.
    expect(out.noCounts).toBe(404);
    expect(out.counts).toEqual({
      project: "",
      issues: 6,
      keys: [
        {
          key: "state",
          count: 5,
          types: { string: 5 },
          values: [
            { value: "todo", count: 2 },
            { value: "blocked", count: 1 },
            { value: "doing", count: 1 },
            { value: "done", count: 1 },
          ].toSorted((x, y) =>
            x.count === y.count
              ? x.value < y.value
                ? -1
                : 1
              : y.count - x.count,
          ),
          values_complete: true,
        },
        {
          key: "due",
          count: 2,
          types: { date: 2 },
          values: [{ value: "2020-01-01", count: 2 }],
          values_complete: true,
        },
        {
          key: "rank",
          count: 2,
          types: { number: 2 },
          values: [
            { value: "10", count: 1 },
            { value: "2", count: 1 },
          ],
          values_complete: true,
        },
        {
          key: "labels",
          count: 1,
          types: { list: 1 },
          values: [
            { value: "bug", count: 1 },
            { value: "ui", count: 1 },
          ],
          values_complete: true,
        },
      ],
      keys_complete: true,
      issues_complete: true,
      pending: false,
    });
    expect(
      out.board.columns.map((c) => [c.value, c.cards.map((x) => x.path)]),
    ).toEqual([
      [null, ["issues/e.md"]],
      ["todo", ["issues/b.md", "issues/a.md"]],
      ["doing", ["issues/c.md"]],
      ["blocked", ["issues/d.md"]],
      ["done", ["issues/f.md"]],
    ]);
    expect(out.board.columns[3]?.unlisted).toBe(true);
    expect(out.board.columns[1]?.cards[0]).toMatchObject({
      pastDue: true,
      due: "2020-01-01",
    });
    expect(out.board.columns[4]?.cards[0]?.pastDue).toBe(false);
    expect(out.due.columns.flatMap((c) => c.cards.map((x) => x.path))).toEqual([
      "issues/b.md",
      "issues/f.md",
    ]);
  });

  it("a state a project below lists in a schema of its own is the board's, not unlisted (old main's)", async () => {
    const answer = full(
      A,
      index(A, [
        schemaFile,
        {
          ...schemaFile,
          path: "billing/issues/schema.yaml",
          project: "billing",
          body: "type: object\nproperties:\n  state:\n    enum: [todo, doing, blocked, done]\n",
        },
        card("issues/a.md", "Root work", { state: "todo" }),
        issue("billing/issues/runbook.md", {
          project: "billing",
          title: "Cutover runbook",
          front: { state: "blocked" },
        }),
        card("issues/w.md", "Waiting on someone", { state: "waiting" }),
      ]),
    );
    const billing = {
      ...answer.projects[0]!,
      path: "billing",
      name: "billing",
      parent: "",
    };
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            {
              ...answer,
              places: { ...answer.places, projects: ["", "billing"] },
              projects: [...answer.projects, billing],
            },
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      return RecordOps.board(access, "", null, Date.UTC(2026, 11, 15));
    });
    // blocked: billing's own state, before the unlisted waiting, both before the closed column.
    expect(out.columns.map((c) => [c.value, c.unlisted])).toEqual([
      ["todo", false],
      ["doing", false],
      ["blocked", false],
      ["waiting", true],
      ["done", false],
    ]);
    // Only waiting is suggested as a state to add.
    expect(out.outside.map((o) => o.value)).toEqual(["waiting"]);
  });

  it("GitHub's open and closed go in the first open column and the closed one, unless the schema lists them", async () => {
    const answer = full(
      A,
      index(A, [
        schemaFile,
        card("issues/a.md", "Written for GitHub", { state: "open" }),
        card("issues/b.md", "Shipped", { state: "Closed" }),
        card("issues/c.md", "Ours", { state: "doing" }),
      ]),
    );
    const out = await withCollab(async (plain) => {
      const access = withEngine(plain, scripted([answer], []));
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      return {
        board: RecordOps.board(access, "", null, Date.UTC(2026, 11, 15)),
        queried: RecordOps.board(access, "", null, Date.UTC(2026, 11, 15), {
          q: "is:open",
          me: undefined,
        }),
      };
    });
    const where = (b: typeof out.board) =>
      b.columns.flatMap((c) => c.cards.map((k) => [k.path, c.value, k.state]));
    expect(where(out.board)).toEqual([
      ["issues/a.md", "todo", "open"],
      ["issues/c.md", "doing", "doing"],
      ["issues/b.md", "done", "Closed"],
    ]);
    expect(out.board.outside).toEqual([]);
    expect(out.board.columns.every((c) => !c.unlisted)).toBe(true);
    // A view's query reads them the same way: closed is closed.
    expect(where(out.queried)).toEqual([
      ["issues/a.md", "todo", "open"],
      ["issues/c.md", "doing", "doing"],
    ]);
  });

  it("a column's look, limit and sums, and a card's start and number fields, from the schema", async () => {
    const fields: CodeRecordFile = {
      ...schemaFile,
      body:
        "type: object\n" +
        "x-githost:\n" +
        "  columns:\n" +
        "    doing: {color: yellow, description: Being worked on, limit: 2}\n" +
        "    done: {color: magenta, limit: 0}\n" +
        "properties:\n" +
        "  state:\n    enum: [todo, doing, done]\n" +
        "  rank:\n    type: number\n" +
        "  estimate:\n    type: number\n" +
        "  points:\n    type: integer\n",
    };
    const out = await withCollab(async (plain) => {
      const cards = [
        fields,
        // Past the shown page of a column too: the sums count every card the board read.
        ...Array.from({ length: Record_.PAGE_CARDS + 2 }, (_, i) =>
          card("issues/t" + String(i).padStart(3, "0") + ".md", "Todo", {
            state: "todo",
            estimate: "1",
          }),
        ),
        card("issues/a.md", "Wrap the header", {
          state: "doing",
          estimate: "2.5",
          points: "3",
          start: "2026-12-14",
          due: "2026-12-20",
        }),
        card("issues/b.md", "Fix the footer", {
          state: "doing",
          estimate: "lots",
          start: "soon",
        }),
      ];
      const access = withEngine(
        plain,
        scripted([full(A, index(A, cards))], []),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      return RecordOps.board(access, "", null, Date.UTC(2026, 11, 15));
    });
    expect(out.schema).toMatchObject({
      start: "start",
      sums: ["estimate", "points"],
    });
    expect(out.schema?.warnings).toEqual([
      "issues/schema.yaml: x-githost.columns.done.color is one of gray, blue, green, yellow, orange, red, pink, purple",
      "issues/schema.yaml: x-githost.columns.done.limit is a whole number above 0",
    ]);
    const [todo, doing, done] = out.columns;
    expect(todo).toMatchObject({
      count: Record_.PAGE_CARDS + 2,
      color: null,
      limit: null,
      sums: { estimate: Record_.PAGE_CARDS + 2, points: 0 },
    });
    expect(todo?.cards).toHaveLength(Record_.PAGE_CARDS);
    expect(doing).toMatchObject({
      color: "yellow",
      description: "Being worked on",
      limit: 2,
      sums: { estimate: 2.5, points: 3 },
    });
    expect(done).toMatchObject({
      color: null,
      limit: null,
      sums: { estimate: 0, points: 0 },
    });
    expect(doing?.cards.map((c) => [c.path, c.start, c.due, c.fields])).toEqual(
      [
        [
          "issues/a.md",
          "2026-12-14",
          "2026-12-20",
          { estimate: 2.5, points: 3 },
        ],
        ["issues/b.md", null, null, {}],
      ],
    );
  });

  it("reads the board once for the Projects grid: files and numbered issues, states, sums, parents and children", async () => {
    const fields: CodeRecordFile = {
      ...schemaFile,
      body:
        "type: object\n" +
        "x-githost:\n" +
        "  columns:\n" +
        "    doing: {color: yellow, limit: 2}\n" +
        "properties:\n" +
        "  state:\n    enum: [todo, doing, done]\n" +
        "  estimate:\n    type: number\n",
    };
    const out = await withCollab(async (plain) => {
      const cards = [
        fields,
        card("issues/a.md", "Wrap the header", {
          state: "doing",
          estimate: "2.5",
          assignees: ["ines"],
          due: "2026-12-20",
        }),
        card("issues/b.md", "Fix the footer", {
          state: "Closed",
          estimate: "lots",
          parent: "a.md",
        }),
        card("issues/c.md", "Draw the icon", { state: "todo", parent: "a.md" }),
      ];
      const access = withEngine(
        plain,
        scripted([full(A, index(A, cards))], []),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const { sql } = access.context;
      const n = IssuesSql.allocateNumber(sql, "issue", null, T0);
      sql.exec(
        "INSERT INTO issues (number, title, author_id, author_relation, created_at, updated_at) VALUES (?, 'Reported here', 1, 'owner', ?, ?)",
        n,
        T0,
        T0,
      );
      sql.exec(
        "INSERT INTO issue_assignees (number, account_id, act) VALUES (?, 7, 0)",
        n,
      );
      const read = RecordGridRead.readCards(sql, "", "issues");
      return {
        ids: RecordGridRead.accountIds(read),
        facts: RecordGridRead.factsOf(read, new Map([[7, "mona"]])),
        truncated: read.truncated,
      };
    });
    expect(out.ids).toEqual([7]);
    expect(out.truncated).toBe(false);
    const by = new Map(out.facts.map((f) => [f.title, f]));
    expect(by.get("Wrap the header")).toMatchObject({
      state: "doing",
      assignees: ["ines"],
      due: "2026-12-20",
      numbers: { estimate: 2.5 },
      parent: null,
      children: { total: 2, closed: 1 },
    });
    // GitHub's closed is the schema's closed column; a number field that isn't one isn't summed.
    expect(by.get("Fix the footer")).toMatchObject({
      state: "done",
      numbers: {},
    });
    expect(by.get("Fix the footer")?.parent?.title).toBe("Wrap the header");
    expect(by.get("Reported here")).toMatchObject({
      assignees: ["mona"],
      children: null,
    });
    expect(out.facts.every((f) => f.number !== null)).toBe(true);
  });

  it("filters by a view's query within the board's read, sums what matched, and says what it didn't apply", async () => {
    const out = await withCollab(async (plain) => {
      const cards = [
        schemaFile,
        card("issues/a.md", "Wrap the header", {
          state: "todo",
          rank: "2",
          assignees: ["ines"],
          labels: ["bug"],
          priority: "high",
          start: "2026-12-01",
          due: "2026-12-20",
        }),
        card("issues/b.md", "Fix the footer", {
          state: "todo",
          rank: "1",
          assignees: ["ines"],
          labels: ["bug"],
          priority: "low",
        }),
        card("issues/c.md", "Header contrast", {
          state: "doing",
          assignees: ["bob"],
          labels: ["bug"],
          priority: "high",
          start: "2027-02-01",
        }),
        card("issues/d.md", "Blocked thing", {
          state: "blocked",
          assignees: ["ines"],
          labels: ["bug"],
        }),
        card("issues/e.md", "Shipped", {
          state: "done",
          assignees: ["ines"],
          labels: ["bug"],
        }),
      ];
      const access = withEngine(
        plain,
        scripted([full(A, index(A, cards))], []),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const now = Date.UTC(2026, 11, 15);
      const view = (q: string) =>
        RecordOps.board(access, "", null, now, { q, me: "ines" });
      return {
        mine: view("assignee:@me label:bug is:open"),
        high: view("priority:high"),
        december: view("during:2026-12"),
        typo: view("prority:high due:<<x header"),
        rank: view("rank:<2"),
        ranked: view("has:rank"),
      };
    });
    const paths = (b: Record_.Board) =>
      b.columns.map((c) => [c.value, c.count, c.cards.map((x) => x.path)]);
    // Ordered by rank; the unlisted state keeps its column; the closed one matches nothing open.
    expect(paths(out.mine)).toEqual([
      ["todo", 2, ["issues/b.md", "issues/a.md"]],
      ["doing", 0, []],
      ["blocked", 1, ["issues/d.md"]],
      ["done", 0, []],
    ]);
    expect(out.mine.query).toMatchObject({ matched: 3, read: 5, errors: [] });
    expect(out.high.columns.flatMap((c) => c.cards.map((x) => x.path))).toEqual(
      ["issues/a.md", "issues/c.md"],
    );
    // A span that meets December; a card with neither date doesn't match.
    expect(
      out.december.columns.flatMap((c) => c.cards.map((x) => x.path)),
    ).toEqual(["issues/a.md"]);
    expect(out.typo.query?.errors.length).toBeGreaterThan(0);
    expect(out.typo.query?.strange.map((x) => x.key)).toContain("prority");
    // The schema's rank key is a field too: compared as a number, and there or not.
    const all = (b: Record_.Board) =>
      b.columns.flatMap((c) => c.cards.map((x) => x.path)).sort();
    expect(all(out.rank)).toEqual(["issues/b.md"]);
    expect(all(out.ranked)).toEqual(["issues/a.md", "issues/b.md"]);
  });

  it("sums only plain decimals, never the board's own keys, lists or booleans, and the first five number fields", async () => {
    const fields: CodeRecordFile = {
      ...schemaFile,
      body:
        "type: object\n" +
        "x-githost:\n" +
        "  columns:\n" +
        "    doing: {color: blue}\n" +
        "    blocked: {color: red}\n" +
        "properties:\n" +
        "  state:\n    type: integer\n    enum: [1, 2, 3]\n" +
        "  parent:\n    type: integer\n" +
        "  due:\n    type: number\n" +
        "  start:\n    type: number\n" +
        "  a:\n    type: number\n" +
        "  b:\n    type: number\n" +
        "  c:\n    type: number\n" +
        "  d:\n    type: number\n" +
        "  e:\n    type: number\n" +
        "  f:\n    type: number\n",
    };
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(
              A,
              index(A, [
                fields,
                card("issues/x.md", "One", {
                  state: "2",
                  parent: "4",
                  a: ["5"],
                  b: "true",
                  c: " 6",
                  d: "7",
                  e: "-1.5",
                  f: "9",
                }),
                card("issues/y.md", "Two", { state: "2" }),
              ]),
            ),
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      // Typed values, as front matter written here (not read from the engine's strings) holds them.
      access.context.sql.exec(
        "UPDATE record_files SET front = json_set(front, '$.a', 3, '$.b', json('true'), '$.d', 2.5, '$.e', json('[1]')) WHERE path = 'issues/y.md'",
      );
      return RecordOps.board(access, "", null, Date.UTC(2026, 11, 15));
    });
    expect(out.schema?.sums).toEqual(["a", "b", "c", "d", "e"]);
    expect(out.schema?.warnings).toEqual([
      "issues/schema.yaml: the schema has 6 number fields: the first 5 are summed",
      "issues/schema.yaml: x-githost.columns.doing isn't one of the states: it's ignored",
      "issues/schema.yaml: x-githost.columns.blocked isn't one of the states: it's ignored",
    ]);
    const two = out.columns.find((c) => c.value === "2");
    // A real number counts; a boolean and a list don't.
    expect(two?.sums).toEqual({ a: 3, b: 0, c: 0, d: 9.5, e: -1.5 });
    expect(two?.cards.map((c) => c.fields)).toEqual([
      { d: 7, e: -1.5 },
      { a: 3, d: 2.5 },
    ]);
  });

  it("renames a column's look with the column, in YAML and in JSON", () => {
    const yaml =
      "type: object\n" +
      "x-githost:\n" +
      "  columns:\n" +
      "    # Being worked on.\n" +
      "    doing: {color: yellow}\n" +
      "    done: {color: green}\n" +
      "    active: {color: red}\n" +
      "properties:\n" +
      "  state:\n    enum: [todo, doing, done]\n";
    const rename = { from: "doing", to: "active" };
    expect(
      RecordSchema.withStates(
        "issues/schema.yaml",
        yaml,
        "state",
        ["todo", "active", "done"],
        rename,
      ),
    ).toBe(
      "type: object\n" +
        "x-githost:\n" +
        "  columns:\n" +
        "    # Being worked on.\n" +
        "    active: {color: yellow}\n" +
        "    done: {color: green}\n" +
        "properties:\n" +
        "  state:\n    enum: [todo, active, done]\n",
    );
    // A number-looking key moves too.
    expect(
      RecordSchema.withStates(
        "issues/schema.yaml",
        "x-githost:\n  columns:\n    1: {color: blue}\nproperties:\n  state:\n    enum: [1, 2]\n",
        "state",
        ["one", "2"],
        { from: "1", to: "one" },
      ),
    ).toContain("    one: {color: blue}\n");
    const json = RecordSchema.withStates(
      "issues/schema.json",
      JSON.stringify({
        type: "object",
        "x-githost": {
          columns: { doing: { color: "yellow" }, active: { color: "red" } },
        },
        properties: { state: { enum: ["todo", "doing", "done"] } },
      }),
      "state",
      ["todo", "active", "done"],
      rename,
    );
    expect(JSON.parse(json ?? "null")).toMatchObject({
      "x-githost": { columns: { active: { color: "yellow" } } },
    });
    expect(json).not.toContain("doing");
    expect(json).not.toContain("red");
  });

  it("sets, clears and drops a column's look, in YAML and in JSON (A-540, A-541)", () => {
    const yaml =
      "x-githost:\n" +
      "  columns:\n" +
      "    # Being worked on.\n" +
      "    doing: {color: yellow, limit: 4}\n" +
      "    done: {color: green}\n" +
      "properties:\n" +
      "  state:\n    enum: [todo, doing, done]\n";
    const set = RecordSchema.withLook("issues/schema.yaml", yaml, "doing", {
      color: "blue",
      limit: null,
      description: "Being worked on now",
    });
    const read = (text: string | undefined) =>
      RecordSchema.parseSchema("issues/schema.yaml", text ?? "");
    expect(read(set)).toMatchObject({
      schema: {
        "x-githost": {
          columns: {
            doing: { color: "blue", description: "Being worked on now" },
            done: { color: "green" },
          },
        },
      },
    });
    expect(set).toContain("# Being worked on.");
    expect(set).not.toContain("limit");
    // A new look for a column that had none; then every detail cleared drops its entry.
    const todo = RecordSchema.withLook("issues/schema.yaml", yaml, "todo", {
      limit: 2,
    });
    expect(read(todo)).toMatchObject({
      schema: { "x-githost": { columns: { todo: { limit: 2 } } } },
    });
    const cleared = RecordSchema.withLook(
      "issues/schema.yaml",
      todo ?? "",
      "todo",
      { limit: null },
    );
    expect(cleared).not.toContain("todo:");
    // A deleted column's look goes with it.
    const dropped = RecordSchema.withLook(
      "issues/schema.yaml",
      yaml,
      "doing",
      null,
    );
    expect(dropped).not.toContain("doing:");
    expect(dropped).toContain("done: {color: green}");
    const json = RecordSchema.withLook(
      "issues/schema.json",
      JSON.stringify({
        "x-githost": { columns: { doing: { color: "yellow" } } },
        properties: { state: { enum: ["todo", "doing", "done"] } },
      }),
      "doing",
      { limit: 5, color: null },
    );
    expect(JSON.parse(json ?? "null")).toMatchObject({
      "x-githost": { columns: { doing: { limit: 5 } } },
    });
    expect(json).not.toContain("yellow");
    expect(RecordSchema.withLook("issues/schema.yaml", "a: [", "x", null)).toBe(
      undefined,
    );
  });

  it("lists a roadmap: dated cards by start, due and path, then open undated ones, with parents, children and pages", async () => {
    const out = await withCollab(async (plain) => {
      const cards = [
        schemaFile,
        card("issues/epic.md", "Launch", {
          rank: "2",
          state: "doing",
          start: "2026-12-01",
          due: "2027-01-31",
        }),
        card("issues/a.md", "Wrap the header", {
          state: "todo",
          parent: "epic.md",
          due: "2026-12-10",
        }),
        card("issues/b.md", "Shrink the logo", {
          state: "done",
          parent: "/issues/epic.md",
          start: "2026-12-01",
        }),
        card("issues/c.md", "Write the docs", {
          state: "todo",
          parent: "epic.md",
        }),
        card("issues/d.md", "Old idea", { state: "done" }),
        card("issues/e.md", "Spring cleaning", {
          state: "todo",
          start: "2027-04-01",
        }),
        // A page past LIST_CARDS: dated cards that sort after every other.
        ...Array.from({ length: Record_.LIST_CARDS }, (_, i) =>
          card("issues/z" + String(i).padStart(3, "0") + ".md", "Later", {
            state: "todo",
            due: "2028-01-01",
          }),
        ),
      ];
      const access = withEngine(
        plain,
        scripted([full(A, index(A, cards))], []),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const now = Date.UTC(2026, 11, 15);
      const ask = {
        q: "",
        me: undefined,
        undated: false,
        after: null,
        writes: () => null,
      };
      const first = RecordOps.list(access, "", now, ask);
      return {
        first,
        second: RecordOps.list(access, "", now, { ...ask, after: first.next }),
        undated: RecordOps.list(access, "", now, {
          ...ask,
          q: "during:2026-12-01..2026-12-31",
          undated: true,
        }),
        badAfter: (() => {
          try {
            RecordOps.list(access, "", now, { ...ask, after: "page-2" });
            return 200;
          } catch (e) {
            return e instanceof HttpError ? e.status : 500;
          }
        })(),
        reader: RecordOps.list(access, "", now, {
          ...ask,
          q: "label:none",
          writes: null,
        }),
      };
    });
    const paths = (l: Record_.BoardList) => l.cards.map((c) => c.path);
    // Where a card begins (its start, else its due), then its due (none last), then its path.
    expect(paths(out.first).slice(0, 4)).toEqual([
      "issues/epic.md",
      "issues/b.md",
      "issues/a.md",
      "issues/e.md",
    ]);
    expect(out.first.cards).toHaveLength(Record_.LIST_CARDS);
    expect(out.first.next).not.toBeNull();
    expect(paths(out.second)).toEqual([
      "issues/z196.md",
      "issues/z197.md",
      "issues/z198.md",
      "issues/z199.md",
    ]);
    expect(out.second.next).toBeNull();
    const epic = out.first.cards[0];
    expect(epic).toMatchObject({
      column: "doing",
      start: "2026-12-01",
      due: "2027-01-31",
      pastDue: false,
      parent: null,
      children: { total: 3, closed: 1, late: 1 },
      rank: "2",
      movable: true,
    });
    expect(out.first.cards[2]).toMatchObject({
      rank: null,
      pastDue: true,
      parent: { path: "issues/epic.md", title: "Launch" },
    });
    expect(out.first.cards[1]?.parent).toEqual({
      path: "issues/epic.md",
      title: "Launch",
    });
    // during: picks dated cards; undated open ones follow, matched by the rest of the query.
    expect(paths(out.undated)).toEqual([
      "issues/epic.md",
      "issues/b.md",
      "issues/a.md",
      "issues/c.md",
    ]);
    expect(out.undated.query).toMatchObject({
      matched: 4,
      read: Record_.LIST_CARDS + 6,
    });
    expect(out.badAfter).toBe(422);
    expect(out.reader.cards).toEqual([]);
    expect(out.reader.schema).toMatchObject({ start: "start", due: "due" });
  });
});

describe("record: what a pass must not lose (plat-actors' review of /9)", () => {
  const entry = (
    subject: string,
    sha: string,
    at: number,
    over: {
      created?: boolean;
      changed?: Record<string, { old: string | null; new: string | null }>;
    },
  ) => ({
    subject,
    sha,
    at,
    author: { name: "Alice", email: "7+alice@noreply.127.0.0.1" },
    changed: over.changed ?? {},
    body: false,
    comments: [],
    created: over.created ?? false,
  });

  it("keeps history in the order it happened, through a pass with no index, and prunes only what a finished rebuild lacks", async () => {
    const out = await withCollab(async (plain) => {
      const wrap = issue("issues/wrap.md", {
        added_by: commit(A, SECOND),
        changed_by: commit(A, SECOND),
      });
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [wrap])),
            // One push, two commits: the engine walks newest first.
            full(
              B,
              index(B, [wrap], "diff", {
                entries: [
                  entry("issues/wrap.md", C, SECOND + 2_000, {
                    changed: { state: { old: "open", new: "closed" } },
                  }),
                  entry("issues/gone.md", B, SECOND + 1_000, { created: true }),
                  entry("issues/wrap.md", B, SECOND + 1_000, {
                    changed: { labels: { old: null, new: "bug" } },
                  }),
                ],
                cut: [],
              }),
            ),
            // A passing state: issues turned off by a config typo.
            full(C, null),
            // Fixed again: a rebuild, which has wrap.md and not gone.md.
            full(D, index(D, [wrap])),
          ],
          [],
        ),
      );
      const shas = (subject: string): string[] =>
        RecordSql.selectHistory(access.context.sql, subject).map((e) => e.sha);
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      await RecordOps.compute(access, T0 + 1);
      const ordered = shas("issues/wrap.md");
      await RecordOps.compute(access, T0 + 2);
      const offline = shas("issues/wrap.md");
      await RecordOps.compute(access, T0 + 3);
      return {
        ordered,
        offline,
        kept: shas("issues/wrap.md"),
        gone: shas("issues/gone.md"),
      };
    });
    expect(out.ordered).toEqual([B, C]);
    expect(out.offline).toEqual([B, C]);
    expect(out.kept).toEqual([B, C]);
    expect(out.gone).toEqual([]);
  });

  it("pins every rebuild's tips, so pushes meanwhile neither restart it nor go untold", async () => {
    const calls: RecordParams[] = [];
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [issue("issues/a.md")])),
            // The engine's sig changed: a rebuild in two pages, at B.
            full(B, index(B, [issue("issues/a.md")], { next: "issues/a.md" })),
            {
              githost: true,
              places: {
                from: B,
                sig: "places",
                projects: [""],
                truncated: false,
              },
              built_from: B,
              issues: index(B, [issue("issues/b.md")], { next: null }),
            },
            // The catch-up: what was filed while it ran, as a diff that tells.
            full(
              C,
              index(
                C,
                [
                  issue("issues/c.md", {
                    added_by: commit(C, SECOND),
                    changed_by: commit(C, SECOND),
                  }),
                ],
                "diff",
              ),
            ),
          ],
          calls,
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      push(access, A, B, T0 + 10);
      await RecordOps.compute(access, T0 + 20);
      push(access, B, C, T0 + 30);
      await RecordOps.compute(access, T0 + 40);
      const armed = queued(access).some((m) => m.type === "record/compute");
      await RecordOps.compute(access, T0 + 50);
      return {
        armed,
        paths: RecordOps.files(access, {
          kind: "issue",
          project: "",
          state: null,
          is: null,
          label: null,
          assignee: null,
          author: null,
          after: "",
          limit: 30,
        }).items.map((f) => f.path),
      };
    });
    expect(calls[2]).toMatchObject({
      tips: [["refs/heads/main", B]],
      issues: { cursor: "issues/a.md" },
    });
    expect(out.armed).toBe(true);
    expect(calls[3]).toMatchObject({
      tips: [["refs/heads/main", C]],
      issues: { from: B, sig: SIG },
    });
    expect(out.paths).toEqual(["issues/a.md", "issues/b.md", "issues/c.md"]);
  });

  it("builds first at the push that brought the default branch, when another branch came before it", async () => {
    const calls: RecordParams[] = [];
    await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            { built_from: null, ref: null },
            full(B, index(B, [])),
            full(C, index(C, [], "diff")),
          ],
          calls,
        ),
      );
      push(access, ZERO, A, T0, "refs/heads/feature");
      await RecordOps.compute(access, T0);
      push(access, ZERO, B, T0 + 10);
      // An issue filed before the pass runs.
      push(access, B, C, T0 + 20);
      await RecordOps.compute(access, T0 + 30);
      await RecordOps.compute(access, T0 + 40);
    });
    expect(calls[1]?.tips).toEqual([
      ["refs/heads/feature", A],
      ["refs/heads/main", B],
    ]);
    expect(calls[2]).toMatchObject({
      tips: [
        ["refs/heads/feature", A],
        ["refs/heads/main", C],
      ],
      issues: { from: B, sig: SIG },
    });
  });
});

describe("record: the board under review (plat-actors' review of /11)", () => {
  const schema = (body: string): CodeRecordFile => ({
    path: "issues/schema.yaml",
    project: "",
    kind: "issue_schema",
    title: "",
    front: {},
    body,
    body_truncated: false,
  });

  it("reads a schema key that can't be a JSON path as its default, and columns and similar issues by the schema's state key", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(
              A,
              index(A, [
                schema(
                  'x-githost: {state: status, rank: "sort order"}\n' +
                    "properties:\n  status:\n    enum: [todo, done]\n",
                ),
                issue("issues/a.md", {
                  title: "Wrap the header",
                  front: { status: "todo", rank: "2" },
                }),
                issue("issues/b.md", {
                  title: "Wrap the header again",
                  front: { status: "done", rank: "1" },
                }),
              ]),
            ),
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const { sql } = access.context;
      for (const path of ["issues/a.md", "issues/b.md"])
        if (
          sql.exec("SELECT 1 FROM issue_numbers WHERE path = ?", path).toArray()
            .length === 0
        )
          IssuesSql.allocateNumber(sql, "file", path, T0);
      return {
        board: RecordOps.board(access, "", null, T0),
        similar: await RecordNumbers.similar(
          access,
          "wrap the header",
          undefined,
        ),
      };
    });
    expect(
      out.board.columns.map((c) => [c.value, c.cards.map((x) => x.path)]),
    ).toEqual([
      ["todo", ["issues/a.md"]],
      ["done", ["issues/b.md"]],
    ]);
    expect(out.board.schema?.order).toBe("rank");
    // b.md is done by `status`, so only a.md is suggested.
    expect(out.similar.items.map((i) => i.title)).toEqual(["Wrap the header"]);
  });

  it("reads at most BOARD_SCAN issues for a board, and says when there were more", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(plain, scripted([full(A, index(A, []))], []));
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const { sql } = access.context;
      const one = (n: number) =>
        RecordSql.putFile(sql, "record_files", {
          path: "issues/" + String(n).padStart(5, "0") + ".md",
          project: "",
          kind: "issue",
          issue: null,
          title: "Issue " + String(n),
          front: JSON.stringify({ state: "open" }),
          state: "open",
          body: "",
          body_truncated: 0,
          branch: null,
          diverged: 0,
          oid: null,
          added_sha: null,
          added_at: null,
          added_by: null,
          changed_sha: null,
          changed_at: null,
          changed_by: null,
          built_from: A,
          parent: null,
          parent_written: null,
          parent_rel: null,
          parent_top: null,
          changed_keys: null,
        });
      access.context.storage.transactionSync(() => {
        for (let n = 0; n < Record_.BOARD_SCAN; n += 1) one(n);
      });
      const exact = RecordOps.board(access, "", null, T0);
      one(Record_.BOARD_SCAN);
      const over = RecordOps.board(access, "", null, T0);
      return {
        exact: exact.truncated,
        over: over.truncated,
        counted: over.columns.reduce((n, c) => n + c.count, 0),
      };
    });
    expect(out.exact).toBe(false);
    expect(out.over).toBe(true);
    expect(out.counted).toBe(Record_.BOARD_SCAN);
  });
});

describe("record: what a pass must not lose, second round (plat-actors)", () => {
  const wrap = issue("issues/wrap.md", {
    added_by: commit(A, SECOND),
    changed_by: commit(A, SECOND),
  });
  const armed = (access: Repo.ContextAccess) =>
    RecordSql.metaGet(access.context.sql, "armed") !== undefined;
  /** A diff at `at` that notes one change to wrap.md in its history. */
  const noted = (at: string) =>
    full(
      at,
      index(at, [wrap], "diff", {
        entries: [
          {
            subject: "issues/wrap.md",
            sha: at,
            at: SECOND,
            author: { name: "Alice", email: "7+alice@noreply.127.0.0.1" },
            changed: {},
            body: true,
            comments: [],
            created: false,
          },
        ],
        cut: [],
      }),
    );
  const history = (access: Repo.ContextAccess) =>
    RecordSql.selectHistory(access.context.sql, "issues/wrap.md").map(
      (e) => e.sha,
    );
  /** An engine that answers `record` from `answers` in turn, refusals included. */
  const answering = (
    answers: Engine.Answer<CodeRecordAnswer>[],
    calls: RecordParams[],
  ): Engine.Port => ({
    ...noEngine,
    code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
      if (action !== "record")
        return Promise.reject(new Error("unexpected " + action));
      calls.push(params as RecordParams);
      const next = answers.shift();
      if (next === undefined)
        return Promise.reject(new Error("no answer scripted"));
      return Promise.resolve(next as Engine.Answer<T>);
    },
  });
  const refused: Engine.Answer<CodeRecordAnswer> = {
    ok: false,
    status: 422,
    message: "too many branches",
  };

  it("keeps history through a rebuild the engine cut short", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [wrap])),
            full(
              B,
              index(B, [wrap], "diff", {
                entries: [
                  {
                    subject: "issues/wrap.md",
                    sha: B,
                    at: SECOND,
                    author: {
                      name: "Alice",
                      email: "7+alice@noreply.127.0.0.1",
                    },
                    changed: {},
                    body: true,
                    comments: [],
                    created: false,
                  },
                ],
                cut: [],
              }),
            ),
            full(C, null),
            // The rebuild's one page hit the engine's budget: wrap.md wasn't listed, not gone.
            full(D, index(D, [], { next: null, truncated: true })),
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      for (let i = 0; i < 4; i += 1) await RecordOps.compute(access, T0 + i);
      return RecordSql.selectHistory(access.context.sql, "issues/wrap.md").map(
        (e) => e.sha,
      );
    });
    expect(out).toEqual([B]);
  });

  it("looks again when a pinned rebuild finds no default branch and the branches have moved", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [wrap])),
            full(B, index(B, [wrap], { next: "issues/wrap.md" })),
            { built_from: null, ref: null },
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      push(access, A, B, T0 + 10);
      await RecordOps.compute(access, T0 + 20);
      push(access, B, C, T0 + 30);
      await RecordOps.compute(access, T0 + 40);
      return armed(access);
    });
    expect(out).toBe(true);
  });

  it("unpins a rebuild the engine refuses, and asks once more at the branches as they are", async () => {
    const calls: RecordParams[] = [];
    const answers: Engine.Answer<CodeRecordAnswer>[] = [
      { ok: true, value: full(A, index(A, [wrap])) },
      {
        ok: true,
        value: full(B, index(B, [wrap], { next: "issues/wrap.md" })),
      },
      { ok: false, status: 422, message: "too many branches" },
      { ok: true, value: full(C, index(C, [wrap])) },
    ];
    const out = await withCollab(async (plain) => {
      const access = withEngine(plain, {
        ...noEngine,
        code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
          if (action !== "record")
            return Promise.reject(new Error("unexpected " + action));
          calls.push(params as RecordParams);
          const next = answers.shift();
          if (next === undefined)
            return Promise.reject(new Error("no answer scripted"));
          return Promise.resolve(next as Engine.Answer<T>);
        },
      });
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      push(access, A, B, T0 + 10);
      await RecordOps.compute(access, T0 + 20);
      push(access, B, C, T0 + 30);
      await RecordOps.compute(access, T0 + 40);
      const after = {
        pin: RecordSql.metaGet(access.context.sql, "build_tips"),
        cursor: RecordSql.metaGet(access.context.sql, "issues_cursor"),
        armed: armed(access),
      };
      await RecordOps.compute(access, T0 + 50);
      return after;
    });
    expect(calls[2]?.tips).toEqual([["refs/heads/main", B]]);
    expect(out).toEqual({ pin: undefined, cursor: undefined, armed: true });
    expect(calls[3]?.tips).toEqual([["refs/heads/main", C]]);
  });
  it("waits for a push when the engine refuses a rebuild at the branches as they are", async () => {
    const calls: RecordParams[] = [];
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        answering(
          [
            { ok: true, value: full(A, index(A, [wrap])) },
            {
              ok: true,
              value: full(B, index(B, [wrap], { next: "issues/wrap.md" })),
            },
            // Refused on a later page only, with no push since.
            refused,
          ],
          calls,
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      push(access, A, B, T0 + 10);
      await RecordOps.compute(access, T0 + 20);
      await RecordOps.compute(access, T0 + 30);
      return {
        pin: RecordSql.metaGet(access.context.sql, "build_tips"),
        cursor: RecordSql.metaGet(access.context.sql, "issues_cursor"),
        armed: armed(access),
      };
    });
    expect(calls[2]).toMatchObject({ issues: { cursor: "issues/wrap.md" } });
    expect(out).toEqual({
      pin: JSON.stringify([["refs/heads/main", B]]),
      cursor: "issues/wrap.md",
      armed: false,
    });
  });

  it("keeps a first build's pin through a refusal", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        answering(
          [
            {
              ok: true,
              value: full(A, index(A, [wrap], { next: "issues/wrap.md" })),
            },
            refused,
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      push(access, A, B, T0 + 10);
      await RecordOps.compute(access, T0 + 20);
      return {
        pin: RecordSql.metaGet(access.context.sql, "build_tips"),
        armed: armed(access),
      };
    });
    expect(out).toEqual({
      pin: JSON.stringify([["refs/heads/main", A]]),
      armed: false,
    });
  });

  it("keeps history when any page of a rebuild was cut short, and prunes at the next whole one", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [wrap])),
            noted(B),
            // A rebuild in two pages: the first cut short, the second whole.
            full(C, index(C, [], { next: "issues/a.md", truncated: true })),
            full(C, index(C, [], { next: null })),
            // The next rebuild, in one whole page.
            full(D, index(D, [], { next: null })),
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      push(access, A, B, T0 + 10);
      await RecordOps.compute(access, T0 + 20);
      push(access, B, C, T0 + 30);
      await RecordOps.compute(access, T0 + 40);
      await RecordOps.compute(access, T0 + 50);
      const kept = history(access);
      push(access, C, D, T0 + 60);
      await RecordOps.compute(access, T0 + 70);
      return { kept, pruned: history(access) };
    });
    expect(out).toEqual({ kept: [B], pruned: [] });
  });

  it("forgets a cut-short page when a rebuild starts over for other project branches", async () => {
    const calls: RecordParams[] = [];
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [wrap])),
            noted(B),
            full(C, index(C, [], { next: "issues/a.md", truncated: true })),
            // A later page read other project branches: the rebuild starts over.
            full(C, {
              ...index(C, [], { next: null }),
              sources: { "refs/heads/plans": C },
            }),
            full(C, {
              ...index(C, [], { next: null }),
              sources: { "refs/heads/plans": C },
            }),
          ],
          calls,
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      push(access, A, B, T0 + 10);
      await RecordOps.compute(access, T0 + 20);
      push(access, B, C, T0 + 30);
      for (let i = 0; i < 3; i += 1)
        await RecordOps.compute(access, T0 + 40 + i);
      return history(access);
    });
    expect(calls[4]).toMatchObject({ issues: { cursor: "" } });
    expect(out).toEqual([]);
  });
});

describe("record: the board's reads stay bounded (plat-actors, round 2)", () => {
  it("reads a project's issues as a range of paths, never every issue", async () => {
    const plans = await withCollab((access) => {
      const plan = (query: string): string[] =>
        access.context.sql
          .exec<{ detail: string }>(
            "EXPLAIN QUERY PLAN " + query,
            ...Array.from(query.matchAll(/\?/g), () => null),
          )
          .toArray()
          .map((r) => r.detail);
      return {
        cards: plan(RecordBoard.BOARD_CARDS),
        outside: plan(RecordBoard.BOARD_OUTSIDE),
        count: plan(RecordBoard.BOARD_COUNT),
      };
    });
    for (const p of [plans.cards, plans.outside, plans.count]) {
      // The range: a search of (kind, path), not a walk of every issue by kind.
      expect(
        p.some((d) =>
          /SEARCH record_files USING (COVERING )?INDEX record_files_kind_path \(kind=\? AND path>\? AND path<\?\)/.test(
            d,
          ),
        ),
      ).toBe(true);
      expect(p.filter((d) => /^SCAN record_files\b/.test(d))).toEqual([]);
    }
    // A board's numbered issues: down issues_state, open and closed each, never every issue.
    expect(
      plans.cards.filter((d) => /^SCAN i\b|^SCAN issues\b/.test(d)),
    ).toEqual([]);
    expect(
      plans.cards.filter((d) =>
        /SEARCH i USING (COVERING )?INDEX issues_state \(state=\?\)/.test(d),
      ),
    ).toHaveLength(2);
  });

  it("reads as much for similar issues whatever the repository's size", async () => {
    const read = (issues: number, files: number, projects = 1) =>
      withCollab(async (access) => {
        const { sql } = access.context;
        const K =
          "WITH RECURSIVE k (n) AS (SELECT ? UNION ALL SELECT n + 1 FROM k WHERE n < ?)";
        sql.exec(
          `INSERT INTO issue_numbers (number, kind, at) ${K} SELECT n, 'issue', 0 FROM k`,
          1,
          issues,
        );
        sql.exec(
          "INSERT INTO issues (number, title, author_id, author_relation, created_at, updated_at) SELECT number, 'Login fails ' || number, 1, 'none', 0, 0 FROM issue_numbers",
        );
        sql.exec(
          `INSERT INTO issue_numbers (number, kind, path, at) ${K} SELECT n, 'file', 'issues/' || n || '.md', 0 FROM k`,
          issues + 1,
          issues + files,
        );
        sql.exec(
          "INSERT INTO record_files (path, project, kind, title, front, body, body_truncated, built_from) SELECT path, 'p' || (number % ?), 'issue', 'Login fails ' || number, '{}', '', 0, '' FROM issue_numbers WHERE kind = 'file'",
          projects,
        );
        const cursors: { readonly rowsRead: number }[] = [];
        const counted = new Proxy(sql, {
          get(target, key, receiver) {
            if (key !== "exec")
              return Reflect.get(target, key, receiver) as unknown;
            return (query: string, ...bindings: unknown[]) => {
              const cursor = target.exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            };
          },
        });
        const { items } = await RecordNumbers.similar(
          { ...access, context: { ...access.context, sql: counted } },
          "Login fails again",
          undefined,
        );
        return {
          found: items.length,
          rows: cursors.reduce((n, c) => n + c.rowsRead, 0),
        };
      });
    const small = await read(1000, 1000);
    const large = await read(4000, 4000);
    const spread = await read(1000, 1000, 200);
    console.log(
      "similar issues: rows read",
      small.rows,
      large.rows,
      spread.rows,
    );
    expect(small.found).toBe(5);
    expect(large).toEqual(small);
    expect(small.rows).toBeLessThan(10_000);
    // Nor with the files it reads in many projects: each is matched to its own, never to them all.
    expect(spread.found).toBe(5);
    expect(spread.rows).toBeLessThan(10_000);
  });

  it("gives the board's index to an object that applied the board's migration before it had one", async () => {
    const out = await withCollab((access) => {
      const { storage } = access.context;
      const { sql } = storage;
      sql.exec("DROP INDEX record_files_kind_path");
      sql.exec(
        "DELETE FROM _migrations WHERE aspect = 'record' AND version = 5",
      );
      const applied = applyAspectMigrations(storage, RecordSql.migrations);
      return {
        applied: applied.map((m) => m.version),
        index: sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'record_files_kind_path'",
          )
          .toArray().length,
      };
    });
    expect(out).toEqual({ applied: [5], index: 1 });
  });
});

describe("record: the summary a page reads", () => {
  /** A project as the engine reports it, with `activity` commits on its own branch. */
  function project(
    path: string,
    parent: string | null,
    activity: (CodeRecordCommit & { branch: string; project: string })[],
  ): EngineProject {
    return {
      path,
      name: path.split("/").at(-1) ?? "",
      heading: null,
      parent,
      status_path: path === "" ? "STATUS.md" : path + "/STATUS.md",
      status_line: null,
      plan: null,
      last: activity[0] ?? null,
      authors: [],
      branch: null,
      activity,
      status: null,
    };
  }
  const on = (sha: string, at: number, p: string) => ({
    ...commit(sha, at),
    branch: "refs/heads/main",
    project: p,
  });

  it("restores the capped flags and truncation, counts projects below, gates for-you lines to owners, and pages a project's activity with its sub-projects'", async () => {
    // a holds b; a has 20 commits of its own and b 15 more, one shared: 34 distinct, past a page.
    const own = Array.from({ length: 20 }, (_, i) =>
      on("1" + i.toString(16).padStart(39, "0"), SECOND - i * 1000, "a"),
    );
    const sub = [
      on(own[0]?.sha ?? "", SECOND, "a/b"),
      ...Array.from({ length: 14 }, (_, i) =>
        on(
          "2" + i.toString(16).padStart(39, "0"),
          SECOND - 500 - i * 1000,
          "a/b",
        ),
      ),
    ];
    const base = full(A, null);
    if (!("config" in base)) throw new Error("a full answer has its config");
    const answer: CodeRecordAnswer = {
      ...base,
      config: {
        tree: null,
        parsed: { keys: {}, warnings: [] },
      },
      projects: [
        project("", null, []),
        project("a", "", own),
        project("a/b", "a", sub),
      ],
      branches: [
        {
          name: "refs/heads/feature",
          sha: B,
          ahead: 3,
          behind: 1000,
          capped: true,
          ahead_capped: false,
          behind_capped: true,
          last: commit(B, SECOND),
        },
      ],
      branches_total: 4,
    };
    const calls: RecordParams[] = [];
    const out = await withCollab(async (plain) => {
      const engined = withEngine(plain, scripted([answer], calls));
      const { entity } = engined.context;
      // The owner's login, as the directory names it: the status documents' links are built on it.
      const access: Repo.ContextAccess = {
        ...engined,
        context: {
          ...engined.context,
          ports: {
            ...engined.context.ports,
            directory: {
              ...engined.context.ports.directory,
              logins: async (ids) =>
                new Map(
                  ids
                    .filter((id) => id === entity.ownerId)
                    .map((id) => [id, "my org"]),
                ),
            },
          },
        },
      };
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0 + 1_500);
      // Index rows as a pass leaves them: issues assigned to mona.
      const row = (
        path: string,
        project: string,
        kind: "issue",
        front: Record<string, string | string[]>,
        at: number,
      ): void => {
        access.context.sql.exec(
          "INSERT INTO record_files (path, project, kind, title, front, state, body, body_truncated, " +
            "added_sha, added_at, added_by, changed_sha, changed_at, changed_by, built_from) " +
            "VALUES (?, ?, ?, ?, ?, ?, '', 0, ?, ?, ?, ?, ?, ?, ?)",
          path,
          project,
          kind,
          path,
          JSON.stringify(front),
          typeof front["state"] === "string" ? front["state"] : null,
          A,
          at,
          JSON.stringify({ accountId: 2, name: "Mona" }),
          A,
          at,
          JSON.stringify({ accountId: 2, name: "Mona" }),
          A,
        );
      };
      row(
        "a/issues/wrap.md",
        "a",
        "issue",
        { assignees: ["@MONA"], state: "doing" },
        T0 + 5,
      );
      row(
        "a/issues/shipped.md",
        "a",
        "issue",
        { assignees: "mona", state: "done" },
        T0 + 6,
      );
      row(
        "a/b/issues/kern.md",
        "a/b",
        "issue",
        { assignees: ["octo"], labels: ["Bug"] },
        T0 + 7,
      );
      const issueFiles = (
        project: string,
        is: "open" | "closed" | null,
        filter: Partial<
          Pick<Record_.FilesQuery, "label" | "assignee" | "author">
        > = {},
      ): Record_.FilesPage =>
        RecordOps.files(access, {
          kind: "issue",
          project,
          state: null,
          is,
          label: filter.label ?? null,
          assignee: filter.assignee ?? null,
          author: filter.author ?? null,
          after: "",
          limit: 10,
        });
      // An issues list's filters: each page and its counts by the label, assignee and opener.
      const filtered = (filter: Parameters<typeof issueFiles>[2]) => {
        const page = issueFiles("", null, filter);
        return {
          paths: page.items.map((f) => f.path),
          counts: page.counts,
        };
      };
      const filters = {
        mona: filtered({ assignee: "mona" }),
        monaOpen: issueFiles("", "open", { assignee: "@Mona" }).items.map(
          (f) => f.path,
        ),
        nobody: filtered({ assignee: "none" }),
        anyone: filtered({ assignee: "*" }).paths.length,
        bug: filtered({ label: "bug" }),
        byMona: filtered({ author: 2 }).paths.length,
        byOcto: filtered({ author: 1 }),
      };
      return {
        filters,
        openFiles: issueFiles("", "open"),
        closedFiles: issueFiles("", "closed"),
        underB: issueFiles("a/b", null),
        root: RecordOps.summary(access, "", {
          owner: true,
          accountId: 1,
          login: "octo",
        }),
        mona: RecordOps.summary(access, "", {
          owner: false,
          accountId: 2,
          login: "mona",
        }),
        name: entity.name,
        all: RecordOps.projects(access, "", null),
        afterRoot: RecordOps.projects(access, "", ""),
        underA: RecordOps.projects(access, "a", null),
        unknown: (() => {
          try {
            return RecordOps.projects(access, "nowhere", null);
          } catch (e) {
            return e;
          }
        })(),
        anonymous: RecordOps.summary(access, "a/b", {
          owner: false,
          accountId: null,
          login: null,
        }),
        rootReader: RecordOps.summary(access, "", {
          owner: false,
          accountId: 2,
          login: "mona",
        }),
        a: RecordOps.summary(access, "a", {
          owner: true,
          accountId: 1,
          login: "octo",
        }),
        b: RecordOps.summary(access, "a/b", {
          owner: true,
          accountId: 1,
          login: "octo",
        }),
      };
    });
    expect(out.root.branches).toMatchObject([
      { capped: true, aheadCapped: false, behindCapped: true },
    ]);
    expect(out.root.branchesTotal).toBe(4);
    // The Issues list's halves: open is any state but the closed one (none included), with both
    // counts for the project and below whichever half is read.
    expect(out.openFiles.items.map((f) => f.path)).toEqual([
      "a/b/issues/kern.md",
      "a/issues/wrap.md",
    ]);
    expect(out.closedFiles.items.map((f) => f.path)).toEqual([
      "a/issues/shipped.md",
    ]);
    expect(out.filters).toEqual({
      mona: {
        paths: ["a/issues/shipped.md", "a/issues/wrap.md"],
        counts: { open: 1, closed: 1 },
      },
      monaOpen: ["a/issues/wrap.md"],
      nobody: { paths: [], counts: { open: 0, closed: 0 } },
      anyone: 3,
      bug: { paths: ["a/b/issues/kern.md"], counts: { open: 1, closed: 0 } },
      byMona: 3,
      byOcto: { paths: [], counts: { open: 0, closed: 0 } },
    });
    expect(out.openFiles.counts).toEqual({ open: 2, closed: 1 });
    expect(out.closedFiles.counts).toEqual({ open: 2, closed: 1 });
    expect(out.underB.counts).toEqual({ open: 1, closed: 0 });
    expect(out.root.branchesTruncated).toBe(true);
    expect(out.root.config).toEqual({
      status: ["STATUS.md"],
      plan: ["PLAN.md"],
      include: [],
      exclude: [],
      branch: "project/{name}",
      issues: "issues",
    });
    // The root holds a, which holds b: two below the root, one below a.
    expect(out.root.project?.below).toBe(2);
    expect(out.root.projects).toMatchObject([{ path: "a", below: 1 }]);
    // a's page: its 20 and b's 15, the shared commit once, newest first: 34, a page of 30 and more.
    expect(out.a.projectActivity).toHaveLength(30);
    expect(out.a.activityMore).toBe(true);
    const ats = out.a.projectActivity.map((x) => x.at);
    expect(ats).toEqual([...ats].sort((x, y) => y - x));
    expect(new Set(out.a.projectActivity.map((x) => x.sha)).size).toBe(30);
    expect(out.a.branches).toEqual([]);
    expect(out.a.branchesTruncated).toBe(false);
    expect(out.b.projectActivity).toHaveLength(15);
    expect(out.b.activityMore).toBe(false);
    expect(out.b.project?.below).toBe(0);
    // Assigned: open ones only, the viewer's, under the page.
    const paths = (ds: readonly { readonly path: string }[] | undefined) =>
      ds?.map((d) => d.path);
    expect(paths(out.mona.issues?.assigned)).toEqual(["a/issues/wrap.md"]);
    expect(paths(out.root.issues?.assigned)).toEqual(["a/b/issues/kern.md"]);
    expect(out.anonymous.issues).toEqual({ assigned: [], assignedMore: false });
    // Projects: every one, the root first; after a cursor; under one, itself first.
    expect(out.all.projects.map((p) => [p.path, p.below])).toEqual([
      ["", 2],
      ["a", 1],
      ["a/b", 0],
    ]);
    expect(out.all.next).toBeNull();
    expect(out.all.pending).toBe(false);
    expect(out.afterRoot.projects.map((p) => p.path)).toEqual(["a", "a/b"]);
    expect(out.underA.projects.map((p) => p.path)).toEqual(["a", "a/b"]);
    expect(out.unknown).toMatchObject({ status: 404 });
    // The engine renders status documents' links as a README's, from the site's root.
    const page = "/my%20org/" + encodeURIComponent(out.name);
    expect(calls[0]?.links).toEqual({
      blob: page + "/blob?ref={ref}&path={path}",
      tree: page + "/tree?ref={ref}&path={path}",
      raw: page + "/raw?ref={ref}&path={path}",
    });
  });
});

describe("record: an issue file's parent and children", () => {
  it("resolves parent links, lists direct children, counts the subtree through a cycle, and lists the late", async () => {
    const out = await withCollab(async (plain) => {
      const files = [
        issue("issues/epic.md", {
          title: "Epic",
          front: { state: "open", due: "2026-12-20" },
        }),
        issue("issues/a.md", {
          title: "A",
          front: {
            state: "open",
            parent: "epic.md",
            due: "2026-12-24",
            assignees: ["bob"],
          },
        }),
        issue("issues/b.md", {
          title: "B",
          front: {
            state: "done",
            parent: "/issues/epic.md#top",
            due: "2026-12-30",
          },
        }),
        issue("issues/sub/c.md", {
          title: "C",
          front: { state: "open", parent: "../a.md" },
        }),
        // A cycle below the epic: the walk stops where it meets a path it has.
        issue("issues/d.md", {
          title: "D",
          front: { state: "open", parent: "e.md" },
        }),
        issue("issues/e.md", {
          title: "E",
          front: { state: "open", parent: "d.md" },
        }),
        issue("issues/f.md", {
          title: "F",
          front: { state: "open", parent: "sub/c.md" },
        }),
        issue("issues/orphan.md", {
          title: "Orphan",
          front: { state: "open", parent: "gone.md" },
        }),
        issue("issues/climb.md", {
          title: "Climb",
          front: { state: "open", parent: "../../../x.md" },
        }),
      ];
      const access = withEngine(
        plain,
        scripted([full(A, index(A, files))], []),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      return {
        epic: RecordOps.conversation(access, "issues/epic.md", "read"),
        a: RecordOps.conversation(access, "issues/a.md", "write"),
        c: RecordOps.conversation(access, "issues/sub/c.md", "admin"),
        orphan: RecordOps.conversation(access, "issues/orphan.md", "admin")
          .parent,
        climb: RecordOps.conversation(access, "issues/climb.md", "admin")
          .parent,
      };
    });
    expect(out.epic.parent).toBeNull();
    expect(out.epic.viewer).toEqual({
      admin: false,
      write: false,
      comment: false,
      triage: false,
    });
    expect(out.a.viewer).toEqual({
      admin: false,
      write: true,
      comment: true,
      triage: true,
    });
    expect(
      out.epic.children?.items.map((c) => [c.path, c.state, c.column]),
    ).toEqual([
      ["issues/a.md", "open", "open"],
      ["issues/b.md", "closed", "done"],
    ]);
    expect(out.epic.children?.items[0]?.assignees).toEqual(["bob"]);
    // a, b, c (below a) and f (below c): the d–e cycle isn't under the epic.
    expect(out.epic.children?.total).toBe(4);
    expect(out.epic.children?.counts).toEqual({ open: 3, done: 1 });
    expect(out.epic.children?.closed).toBe(1);
    expect(out.epic.children?.incomplete).toBe(false);
    // Due after the epic's 2026-12-20 and open: a only (b is done).
    expect(out.epic.children?.late).toEqual([
      { path: "issues/a.md", title: "A", due: "2026-12-24" },
    ]);
    expect(out.a.parent).toEqual({
      path: "issues/epic.md",
      found: true,
      title: "Epic",
      state: "open",
      movedTo: null,
    });
    expect(out.c.parent?.path).toBe("issues/a.md");
    expect(out.c.children?.items.map((c) => c.path)).toEqual(["issues/f.md"]);
    expect(out.orphan).toEqual({
      path: "gone.md", // as written: found in neither place
      found: false,
      title: null,
      state: null,
      movedTo: null,
    });
    expect(out.climb).toBeNull();
  });

  it("fills in the parents of rows indexed before it (migration 7 makes the next pass a rebuild)", async () => {
    const out = await withCollab(async (plain) => {
      const files = [
        issue("issues/epic.md", { title: "Epic" }),
        issue("issues/a.md", {
          title: "A",
          front: { state: "open", parent: "epic.md" },
        }),
      ];
      const access = withEngine(
        plain,
        scripted([full(A, index(A, files)), full(A, index(A, files))], []),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const { sql } = access.context;
      // As the rows stood before the migration: no parents.
      sql.exec("UPDATE record_files SET parent = NULL");
      const before = RecordOps.conversation(access, "issues/epic.md", "admin")
        .children?.total;
      for (const statement of migration0007.split(";"))
        if (statement.replace(/--.*$/gm, "").trim() !== "")
          try {
            sql.exec(statement);
          } catch {
            // The columns and the index are there already: only the meta reset matters here.
          }
      // Nothing armed, as in a repository no one has pushed to since: a read arms the rebuild.
      sql.exec("DELETE FROM actor_queue WHERE type = 'record/compute'");
      sql.exec("DELETE FROM record_meta WHERE k = 'armed'");
      const quiet = queued(access).some((m) => m.type === "record/compute");
      RecordOps.conversation(access, "issues/a.md", "admin");
      const armed = queued(access).some((m) => m.type === "record/compute");
      await RecordOps.compute(access, T0 + 1);
      return {
        before,
        quiet,
        armed,
        after: RecordOps.conversation(access, "issues/epic.md", "admin")
          .children?.total,
      };
    });
    expect(out.before).toBe(0);
    expect(out.quiet).toBe(false);
    expect(out.armed).toBe(true);
    expect(out.after).toBe(1);
  });

  it("records a move as the diff applies it: a dangling parent says where it went, the moved issue lists its stale links", async () => {
    const out = await withCollab(async (plain) => {
      const epic = issue("issues/epic.md", {
        title: "Epic",
        body: "The plan.",
      });
      const child = issue("issues/a.md", {
        title: "A",
        front: { state: "open", parent: "epic.md" },
      });
      const other = issue("issues/other.md", { title: "Other", body: "Else." });
      // Two long issues can share the stored part of their bodies: a cut body is never matched.
      const long = issue("issues/long.md", {
        title: "Long",
        body: "The start.",
        body_truncated: true,
      });
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, [epic, child, other, long])),
            full(
              B,
              index(
                B,
                [
                  {
                    path: "issues/epic.md",
                    project: "",
                    kind: "issue",
                    deleted: true,
                  },
                  { ...epic, path: "issues/plan/epic.md" },
                  // Deleted with nothing like it added: not a move.
                  {
                    path: "issues/other.md",
                    project: "",
                    kind: "issue",
                    deleted: true,
                  },
                  issue("issues/new.md", { title: "New", body: "Fresh." }),
                  {
                    path: "issues/long.md",
                    project: "",
                    kind: "issue",
                    deleted: true,
                  },
                  { ...long, path: "issues/longer.md" },
                ],
                "diff",
              ),
            ),
            // A new issue at the path the epic left: links to it resolve again, so none are stale.
            full(
              C,
              index(
                C,
                [issue("issues/epic.md", { title: "Reborn", body: "Again." })],
                "diff",
              ),
            ),
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      await RecordOps.compute(access, T0 + 1);
      const renames = () =>
        access.context.sql
          .exec<{ o: string; n: string }>(
            "SELECT old_path AS o, new_path AS n FROM record_renames ORDER BY old_path",
          )
          .toArray()
          .map((r) => [r.o, r.n]);
      const moved = {
        parent: RecordOps.conversation(access, "issues/a.md", "admin").parent,
        stale: RecordOps.conversation(access, "issues/plan/epic.md", "admin")
          .children?.stale,
        renames: renames(),
      };
      push(access, A, C, T0 + 2);
      await RecordOps.compute(access, T0 + 3);
      return {
        ...moved,
        renamesAfter: renames(),
        staleAfter: RecordOps.conversation(
          access,
          "issues/plan/epic.md",
          "admin",
        ).children?.stale,
      };
    });
    expect(out.renames).toEqual([["issues/epic.md", "issues/plan/epic.md"]]);
    expect(out.parent).toEqual({
      path: "epic.md", // as written: found in neither place
      found: false,
      title: null,
      state: null,
      movedTo: "issues/plan/epic.md",
    });
    expect(out.stale).toEqual({ count: 1, paths: ["issues/a.md"] });
    expect(out.renamesAfter).toEqual([]);
    expect(out.staleAfter).toEqual({ count: 0, paths: [] });
  });

  it("counts a state given as a list as no state", async () => {
    const out = await withCollab(async (plain) => {
      const files = [
        issue("issues/epic.md", { title: "Epic" }),
        issue("issues/a.md", {
          title: "A",
          front: { state: ["open", "done"], parent: "epic.md" },
        }),
      ];
      const access = withEngine(
        plain,
        scripted([full(A, index(A, files))], []),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      return RecordOps.conversation(access, "issues/epic.md", "admin").children
        ?.counts;
    });
    expect(out).toEqual({ "": 1 });
  });

  it("walks a cycle to its end", async () => {
    const out = await withCollab(async (plain) => {
      const files = [
        issue("issues/d.md", {
          title: "D",
          front: { state: "open", parent: "e.md" },
        }),
        issue("issues/e.md", {
          title: "E",
          front: { state: "open", parent: "d.md" },
        }),
      ];
      const access = withEngine(
        plain,
        scripted([full(A, index(A, files))], []),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      return RecordOps.conversation(access, "issues/d.md", "admin").children;
    });
    // e is below d; d below e is d itself, left out.
    expect(out?.total).toBe(1);
    expect(out?.items.map((c) => c.path)).toEqual(["issues/e.md"]);
  });
});

describe("record: what web's issue page and overview read", () => {
  it("gives a file's blob, an issue's schema keys, and each assigned issue's column and due", async () => {
    const out = await withCollab(async (plain) => {
      const files = [
        issue("issues/late.md", {
          title: "Late",
          front: { state: "todo", assignees: ["bob"], due: "2000-01-02" },
          oid: "1".repeat(40),
        }),
        issue("issues/soon.md", {
          title: "Soon",
          front: { state: "review", assignees: ["@Bob"], due: "2999-01-02" },
          oid: "2".repeat(40),
        }),
        // A due that isn't a date is never past, though "1 week" sorts before today as text.
        issue("issues/vague.md", {
          title: "Vague",
          front: { state: "todo", assignees: ["bob"], due: "1 week" },
        }),
      ];
      const access = withEngine(
        plain,
        scripted([full(A, index(A, files))], []),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const talk = RecordOps.conversation(access, "issues/late.md", "admin");
      const page = RecordOps.summary(access, "", {
        owner: false,
        accountId: 3,
        login: "bob",
      });
      return {
        oid: talk.file.oid,
        schema: talk.schema,
        soonOid: RecordOps.conversation(access, "issues/soon.md", "admin").file
          .oid,
        assigned: [...(page.issues?.assigned ?? [])]
          .sort((x, y) => x.path.localeCompare(y.path))
          .map((f) => [f.path, f.column, f.due, f.pastDue]),
      };
    });
    expect(out.oid).toBe("1".repeat(40));
    expect(out.soonOid).toBe("2".repeat(40));
    expect(out.schema).toEqual({
      state: { key: "state", open: "todo", closed: "done" },
      due: "due",
      parent: "parent",
      rank: "rank",
    });
    expect(out.assigned).toEqual([
      ["issues/late.md", "todo", "2000-01-02", true],
      ["issues/soon.md", "review", "2999-01-02", false],
      ["issues/vague.md", "todo", "1 week", false],
    ]);
  });
});

describe("record: what web's board reads of a card's family and the page (web-collab's six fields)", () => {
  it("gives each card its parent, children by their own schemas, whether it moves, and its own schema; the page its README and whether columns change", async () => {
    const out = await withCollab(async (plain) => {
      const base = full(A, null);
      if (!("config" in base)) throw new Error("a full answer has its config");
      const root = base.projects[0];
      if (root === undefined) throw new Error("a full answer has its root");
      const at = (path: string, body: string): CodeRecordFile => ({
        path,
        project: path.startsWith("app/") ? "app" : "",
        kind: "issue_schema",
        title: "",
        front: {},
        body,
        body_truncated: false,
      });
      const answer: CodeRecordAnswer = {
        ...base,
        // A repository that keeps issue files (a `.githost/` folder): its columns can be changed.
        config: { ...base.config, tree: "f".repeat(40) },
        projects: [root, { ...root, path: "app", name: "app", parent: "" }],
        issues: index(A, [
          at(
            "issues/schema.yaml",
            "properties:\n  state:\n    enum: [todo, doing, done]\n",
          ),
          at(
            "app/issues/schema.yaml",
            "x-githost:\n  state: stage\n  due: by\nproperties:\n  stage:\n    enum: [new, built]\n",
          ),
          {
            path: "issues/README.md",
            project: "",
            kind: "issue_readme",
            title: "Issues",
            front: {},
            body: "What we're fixing.",
            body_truncated: false,
          },
          issue("issues/epic.md", { title: "Epic", front: { state: "todo" } }),
          issue("issues/a.md", {
            title: "A",
            front: { state: "done", parent: "epic.md" },
          }),
          issue("issues/b.md", {
            title: "B",
            front: { state: "todo", parent: "./epic.md", due: "2000-01-01" },
          }),
          // Closed and past its date by its own project's keys, not the page's.
          issue("app/issues/c.md", {
            project: "app",
            title: "C",
            front: {
              stage: "built",
              by: "2000-01-01",
              parent: "/issues/epic.md",
            },
          }),
          issue("issues/d.md", {
            title: "D",
            front: { state: "doing", parent: "gone.md" },
          }),
          issue("issues/e.md", {
            title: "E",
            front: { state: "doing" },
            branch: "feature",
          }),
        ]),
      };
      const access = withEngine(plain, scripted([answer], []));
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const now = Date.UTC(2026, 11, 15);
      return {
        writer: RecordOps.board(
          access,
          "",
          null,
          now,
          null,
          (p, branch) =>
            p !== "issues/b.md" && branch === null ? null : "Held: " + p,
          () => true,
        ),
        onBranches: RecordOps.board(access, "", null, now, null, () => null),
        reader: RecordOps.board(access, "", null, now),
        app: RecordOps.board(access, "app", null, now, null, (p) =>
          p.startsWith("app/") ? "Out of reach." : null,
        ),
      };
    });
    const cards = (b: Record_.Board) =>
      Object.fromEntries(
        b.columns.flatMap((c) =>
          c.cards.map((x) => [
            x.path,
            {
              parent: x.parent,
              children: x.children,
              movable: x.movable,
              held: x.held,
              schema: x.schema,
            },
          ]),
        ),
      );
    expect(cards(out.writer)).toEqual({
      "issues/epic.md": {
        parent: null,
        children: { total: 3, closed: 2, late: 1 },
        movable: true,
        held: null,
        schema: null,
      },
      "issues/a.md": {
        parent: { path: "issues/epic.md", title: "Epic" },
        children: null,
        movable: true,
        held: null,
        schema: null,
      },
      "issues/b.md": {
        parent: { path: "issues/epic.md", title: "Epic" },
        children: null,
        movable: false,
        held: "Held: issues/b.md",
        schema: null,
      },
      "app/issues/c.md": {
        parent: { path: "issues/epic.md", title: "Epic" },
        children: null,
        movable: true,
        held: null,
        schema: {
          project: "app",
          column: "stage",
          order: "rank",
          due: "by",
          states: ["new", "built"],
        },
      },
      "issues/d.md": {
        parent: { path: "gone.md", title: null },
        children: null,
        movable: true,
        held: null,
        schema: null,
      },
      // On a branch this viewer can't write.
      "issues/e.md": {
        parent: null,
        children: null,
        movable: false,
        held: "Held: issues/e.md",
        schema: null,
      },
    });
    expect(out.writer.description).toEqual({
      path: "issues/README.md",
      markdown: "What we're fixing.",
      truncated: false,
      branch: null,
    });
    // A card on a branch the viewer can write moves there.
    expect(cards(out.onBranches)["issues/e.md"]?.movable).toBe(true);
    expect(out.writer.columnsEditable).toBe(true);
    expect(
      out.reader.columns.flatMap((c) => c.cards.map((x) => x.movable)),
    ).not.toContain(true);
    expect(out.reader.columnsEditable).toBe(false);
    // A project's own page: its schema is the page's, it has no README, and its schema file is out of reach.
    expect(cards(out.app)["app/issues/c.md"]?.schema).toBeNull();
    expect(out.app.description).toBeNull();
    expect(out.app.columnsEditable).toBe(false);
  });
});

describe("record: an issue's comment count (web-collab's issue-comment-total)", () => {
  it("counts every comment past the page, and a short thread by its page", async () => {
    const out = await withCollab(async (plain) => {
      const comment = (issuePath: string, n: number): CodeRecordFile =>
        issue(
          issuePath.replace(/\.md$/, "") +
            "/2026-12-15-" +
            String(n).padStart(3, "0") +
            ".md",
          { kind: "comment", issue: issuePath, title: "", front: {} },
        );
      const files = [
        issue("issues/long.md", { title: "Long" }),
        issue("issues/short.md", { title: "Short" }),
        ...Array.from({ length: Record_.PAGE_COMMENTS + 3 }, (_, i) =>
          comment("issues/long.md", i),
        ),
        comment("issues/short.md", 1),
        comment("issues/short.md", 2),
      ];
      const access = withEngine(
        plain,
        scripted([full(A, index(A, files))], []),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const read = (path: string) => {
        const c = RecordOps.conversation(access, path, "admin");
        return [c.comments.length, c.commentsMore, c.commentsTotal];
      };
      return { long: read("issues/long.md"), short: read("issues/short.md") };
    });
    expect(out.long).toEqual([
      Record_.PAGE_COMMENTS,
      true,
      Record_.PAGE_COMMENTS + 3,
    ]);
    expect(out.short).toEqual([2, false, 2]);
  });
});

describe("record: a parent named from the file or from the top (collab-lead, 2026-12-15)", () => {
  it("takes the link where an issue is, else the path from the top, rolls up either way, and settles as parents appear and go", async () => {
    const out = await withCollab(async (plain) => {
      const sweep = issue("issues/sweep.md", {
        title: "Sweep",
        front: { state: "todo" },
      });
      const twin = issue("issues/a/issues/sweep.md", {
        title: "Twin",
        front: { state: "todo" },
      });
      const files = [
        sweep,
        // Named from the top, without a leading /: nothing at issues/a/issues/sweep.md yet.
        issue("issues/a/heads.md", {
          title: "Heads",
          front: { state: "done", parent: "issues/sweep.md" },
        }),
        issue("issues/a/near.md", {
          title: "Near",
          front: { state: "todo", parent: "../sweep.md" },
        }),
        issue("issues/a/lost.md", {
          title: "Lost",
          front: { state: "todo", parent: "issues/gone.md" },
        }),
      ];
      const access = withEngine(
        plain,
        scripted(
          [
            full(A, index(A, files)),
            full(B, index(B, [twin], "diff")),
            full(
              C,
              index(
                C,
                [
                  {
                    path: twin.path,
                    project: "",
                    kind: "issue",
                    deleted: true,
                  },
                ],
                "diff",
              ),
            ),
          ],
          [],
        ),
      );
      const now = Date.UTC(2026, 11, 15);
      const look = () => {
        const cards = Object.fromEntries(
          RecordOps.board(access, "", null, now).columns.flatMap((c) =>
            c.cards.map((x) => [x.path, [x.parent, x.children?.total ?? 0]]),
          ),
        );
        const talk = RecordOps.conversation(
          access,
          "issues/a/heads.md",
          "admin",
        );
        return {
          heads: cards["issues/a/heads.md"],
          lost: cards["issues/a/lost.md"],
          sweepChildren: cards["issues/sweep.md"]?.[1],
          headsFound: [talk.parent?.path, talk.parent?.found],
        };
      };
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      const first = look();
      push(access, A, B, T0 + 1);
      await RecordOps.compute(access, T0 + 1);
      const withTwin = look();
      push(access, B, C, T0 + 2);
      await RecordOps.compute(access, T0 + 2);
      return { first, withTwin, after: look() };
    });
    expect(out.first).toEqual({
      heads: [{ path: "issues/sweep.md", title: "Sweep" }, 0],
      // In neither place: as written, never joined onto the file's folder.
      lost: [{ path: "issues/gone.md", title: null }, 0],
      // Heads (from the top) and Near (the link) both roll up.
      sweepChildren: 2,
      headsFound: ["issues/sweep.md", true],
    });
    // An issue where the link points: the link wins, and the child moves to it.
    expect(out.withTwin).toMatchObject({
      heads: [{ path: "issues/a/issues/sweep.md", title: "Twin" }, 0],
      sweepChildren: 1,
    });
    // And when it goes, the path from the top again.
    expect(out.after).toMatchObject({
      heads: [{ path: "issues/sweep.md", title: "Sweep" }, 0],
      sweepChildren: 2,
    });
  });
});

describe("record: quiet reordering, for watches (the gateway's changed_keys)", () => {
  it("names the issue files whose last change only reordered them or changed no value, once the pass has read it", async () => {
    const out = await withCollab(async (plain) => {
      const file = (
        name: string,
        title: string,
        front: Record<string, string>,
        oid: string,
      ) =>
        issue("issues/" + name + ".md", { title, front, oid: oid.repeat(40) });
      const access = withEngine(
        plain,
        scripted(
          [
            full(
              A,
              index(A, [
                file("x", "X", { state: "todo", rank: "1" }, "1"),
                file("y", "Y", { state: "todo", rank: "2" }, "2"),
                file("z", "Z", { state: "todo" }, "3"),
                file("s", "S", { state: "todo" }, "4"),
              ]),
            ),
            full(
              B,
              index(
                B,
                [
                  // Moved down: the order key alone.
                  file("x", "X", { state: "todo", rank: "3" }, "5"),
                  // Retitled, and moved.
                  file("y", "Why", { state: "todo", rank: "4" }, "6"),
                  // Reformatted: a new blob, the same values.
                  file("z", "Z", { state: "todo" }, "7"),
                  // Moved to another column.
                  file("s", "S", { state: "doing" }, "8"),
                ],
                "diff",
              ),
            ),
          ],
          [],
        ),
      );
      const paths = [
        "issues/x.md",
        "issues/y.md",
        "issues/z.md",
        "issues/s.md",
        "src/a.ts",
      ];
      const quiet = (after: string, tip: string | null) => {
        const q = RecordOps.quietPaths(access.context.sql, after, tip, paths);
        return q === "unread" ? q : [...q].toSorted();
      };
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0);
      // Built from scratch: nothing to compare with, so nothing is quiet.
      const built = quiet(A, A);
      push(access, A, B, T0 + 1);
      const waiting = quiet(B, B);
      const others = RecordOps.quietPaths(access.context.sql, B, B, [
        "src/a.ts",
      ]);
      await RecordOps.compute(access, T0 + 1);
      return {
        built,
        waiting,
        others: [...(others === "unread" ? ["unread"] : others)],
        read: quiet(B, B),
        // An older update whose branch's newer tip the pass has read: judged by the file's last change.
        older: quiet(A, B),
      };
    });
    expect(out).toEqual({
      built: [],
      waiting: "unread",
      others: [],
      read: ["issues/x.md", "issues/z.md"],
      older: ["issues/x.md", "issues/z.md"],
    });
  });
});

describe("how sessions' transcripts are kept (GET /record/transcripts)", () => {
  const days = (keys: Record<string, unknown>): number | null =>
    RecordConfig.transcriptDaysOf({ keys, warnings: [] });

  const warned = (keys: Record<string, unknown>): number =>
    RecordConfig.settingWarnings({ keys, warnings: [] }).length;

  it("off is none, whatever the days; days are whole and at most ten years, as the parse's strings; else the default, said when it's a mistake", () => {
    for (const off of ["off", "Off", "false"])
      expect(days({ transcripts: off, transcripts_days: "30" })).toBe(0);
    expect(days({ transcripts_days: "30" })).toBe(30);
    expect(days({ transcripts_days: "99999" })).toBe(3650);
    for (const keys of [{}, { transcripts: "keep" }]) {
      expect(days(keys)).toBeNull();
      expect(warned(keys)).toBe(0);
    }
    for (const keys of [
      { transcripts: "none" },
      { transcripts: ["off"] },
      { transcripts_days: "0" },
      { transcripts_days: "-1" },
      { transcripts_days: "1.5" },
      { transcripts_days: "7d" },
    ]) {
      expect(days(keys), JSON.stringify(keys)).toBeNull();
      expect(warned(keys), JSON.stringify(keys)).toBe(1);
    }
    expect(RecordConfig.transcriptDaysOf({ error: "line 1" })).toBeNull();
  });
});

describe("a role's guide (GET /record/guide)", () => {
  it("is checked without the engine, as a start asks before it's recorded: a role's name, a branch with commits (GET /record/guide/check)", async () => {
    const said = (f: () => void): string => {
      try {
        f();
        return "ok";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    const out = await withCollab((access) => {
      // collab-world's engine answers nothing: a check that read a file would fail otherwise.
      const empty = said(() => RecordGuide.checkGuide(access, "lead"));
      push(access, ZERO, A, T0);
      return {
        empty,
        named: said(() => RecordGuide.checkGuide(access, "lead")),
        bad: said(() => RecordGuide.checkGuide(access, "../lead")),
      };
    });
    expect(out).toEqual({
      empty: "its repository has no commits yet",
      named: "ok",
      bad: "role: a file's name in the roles folder",
    });
  });

  it("reads roles: as a plain relative folder, else the convention's", () => {
    const folder = (roles: unknown): string | null =>
      RecordConfig.rolesOf({ keys: { roles }, warnings: [] });
    expect(folder("team")).toBe("team");
    expect(folder("./team/roles/")).toBe("team/roles");
    for (const bad of ["../up", "/abs", "a b", "a/../b", ["team"], undefined])
      expect(folder(bad), String(bad)).toBeNull();
  });

  it("imports the first few @paths on their own lines: each once, none in a fence, none outside the repository", () => {
    const paths = RecordGuide.importLines(
      [
        "@a.md",
        "see @b.md",
        "```",
        "@c.md",
        "```",
        "@../d.md",
        "@~/e.md",
        "@./f.md",
        "@g.md",
        "@a.md",
        "@h.md",
        "@i.md",
      ].join("\n"),
    ).flatMap((l) => (l.path === undefined ? [] : [l.path]));
    expect(paths).toEqual(["a.md", "f.md", "g.md", "h.md"]);
  });

  it("reads the program's AGENTS.md, and a CLAUDE.md as Claude Code would: alone, importing AGENTS.md, or after it", () => {
    const read = new Map<string, string | null>([
      ["style.md", "Write plainly.\n"],
    ]);
    const program = (agents: string | null, claude: string | null) => {
      const tops = RecordGuide.agentFiles(agents, claude);
      return {
        files: tops.map((t) => t.name),
        imports: RecordGuide.importsOf(tops),
        text: RecordGuide.programOf(tops, read),
      };
    };
    expect(program(null, null)).toEqual({ files: [], imports: [], text: null });
    // AGENTS.md alone, its import in place.
    expect(program("# Rules\n@style.md\n", null)).toEqual({
      files: ["AGENTS.md"],
      imports: ["style.md"],
      text: "# Rules\nWrite plainly.\n",
    });
    // A CLAUDE.md alone, as before AGENTS.md: read in its place.
    expect(program(null, "# Old\n@style.md\n").text).toBe(
      "# Old\nWrite plainly.\n",
    );
    // A CLAUDE.md that imports AGENTS.md: AGENTS.md in its place, read once, its own imports too.
    expect(program("# Rules\n@style.md\n", "@AGENTS.md\n")).toEqual({
      files: ["AGENTS.md", "CLAUDE.md"],
      imports: ["style.md"],
      text: "# Rules\nWrite plainly.\n",
    });
    // An AGENTS.md that imports CLAUDE.md: CLAUDE.md in its place, not again after it.
    expect(program("# Rules\n@CLAUDE.md\n", "# Theirs\n").text).toBe(
      "# Rules\n# Theirs\n",
    );
    // Someone else's CLAUDE.md with content of its own: after AGENTS.md, not lost.
    expect(program("# Rules\n", "# Theirs\n").text).toBe(
      "# Rules\n\n# Theirs\n",
    );
  });

  it("reads a program's kit from .githost/settings.json and mcp.json, refusing one that isn't what Claude Code takes", () => {
    expect(RecordGuide.kitOf(null, null)).toBeNull();
    const servers = {
      "cloudflare-docs": {
        type: "http",
        url: "https://docs.mcp.cloudflare.com/mcp",
      },
    };
    expect(
      RecordGuide.kitOf(
        '{"env":{"A":"1"}}',
        JSON.stringify({ mcpServers: servers }),
      ),
    ).toEqual({ settings: { env: { A: "1" } }, mcpServers: servers });
    expect(RecordGuide.kitOf(null, "{}")).toEqual({ mcpServers: {} });
    for (const [settings, mcp, says] of [
      ["{", null, /settings\.json isn't JSON/],
      ["[]", null, /settings\.json is a JSON object/],
      [null, '{"mcpServers":[]}', /mcpServers is an object/],
      [null, '{"mcpServers":{"githost":{}}}', /not githost/],
      [null, '{"mcpServers":{"a b":{}}}', /server's name/],
      [null, '{"mcpServers":{"a":"x"}}', /a is an object/],
      ['{"x":"' + "y".repeat(40_000) + '"}', null, /at most 32 KB/],
    ] as const)
      expect(
        () => RecordGuide.kitOf(settings, mcp),
        String(settings) + String(mcp),
      ).toThrow(says);
  });

  it("takes a role's model and effort from its front matter, which its agents aren't given; one that isn't a word is refused, naming the file", () => {
    const path = "roles/lead.md";
    expect(
      RecordGuide.roleOf(
        path,
        "---\ndescription: Leads\nmodel: claude-opus-5-5\neffort: high\n---\n# Lead\n",
      ),
    ).toEqual({
      text: "# Lead\n",
      runsOn: { model: "claude-opus-5-5", effort: "high" },
    });
    expect(RecordGuide.roleOf(path, "# Lead\n")).toEqual({
      text: "# Lead\n",
      runsOn: { model: null, effort: null },
    });
    expect(() =>
      RecordGuide.roleOf(path, "---\neffort: very high\n---\n"),
    ).toThrow(/roles\/lead\.md: "very high" isn't one: effort is/);
  });

  it("is cut on a line, never inside a character, with the note saying so", () => {
    const note = "[cut]";
    expect(RecordGuide.capped("short\n", 100, note)).toEqual({
      text: "short\n",
      cut: false,
    });
    const long = RecordGuide.capped("é".repeat(40) + "\nnext", 50, note);
    expect(long.cut).toBe(true);
    expect(new TextEncoder().encode(long.text).length).toBeLessThanOrEqual(50);
    expect(long.text).toMatch(/^é+\n\n\[cut\]$/);
  });
});

describe("a repository's devcontainer.json (GET /record/devcontainer)", () => {
  /** An engine holding `files` (path to text; null: too large to read) at every commit, and the calls. */
  const holding = (
    access: Repo.ContextAccess,
    files: Readonly<Record<string, string | null>>,
    calls: string[],
  ): Repo.ContextAccess => {
    const engine: Engine.Port = {
      ...noEngine,
      code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
        const p = params as { paths?: string[]; path?: string };
        calls.push(action + " " + (p.paths?.join(",") ?? p.path ?? ""));
        if (action === "blobs")
          return Promise.resolve({
            ok: true,
            value: {
              files: (p.paths ?? []).map((path) =>
                path in files
                  ? { path, oid: "e".repeat(40), text: files[path] ?? null }
                  : { path, oid: null },
              ),
            },
          } as Engine.Answer<T>);
        if (action === "tree") {
          const entries = Object.keys(files)
            .filter((f) => f.startsWith(p.path + "/"))
            .map((path) => ({ path, type: "blob" }));
          return Promise.resolve(
            (entries.length === 0
              ? { ok: false, status: 404, message: "directory not found" }
              : {
                  ok: true,
                  value: { entries, truncated: false, total: entries.length },
                }) as Engine.Answer<T>,
          );
        }
        return Promise.reject(new Error("unexpected " + action));
      },
    };
    return {
      ...access,
      context: {
        ...access.context,
        ports: { ...access.context.ports, engine },
      },
    };
  };

  const read = async (
    files: Readonly<Record<string, string | null>>,
    path: string | null = null,
  ) =>
    await withCollab(async (plain) => {
      const calls: string[] = [];
      push(plain, ZERO, A, T0);
      const access = holding(plain, files, calls);
      try {
        const got = await RecordDevcontainer.devcontainer(access, 1, path);
        return { got, calls };
      } catch (error) {
        return { got: String(error), calls };
      }
    });

  it("reads .devcontainer/devcontainer.json first, then .devcontainer.json, in one engine call", async () => {
    const both = await read({
      ".devcontainer/devcontainer.json": '{"postCreateCommand": "a"}',
      ".devcontainer.json": '{"postCreateCommand": "b"}',
    });
    expect(both.calls).toEqual([
      "blobs .devcontainer/devcontainer.json,.devcontainer.json",
    ]);
    expect(both.got).toMatchObject({
      devcontainer: {
        path: ".devcontainer/devcontainer.json",
        commit: A,
        postCreateCommand: "a",
      },
    });
    const root = await read({
      ".devcontainer.json": '{"hostRequirements": {"memory": "8gb"}}',
    });
    expect(root.got).toMatchObject({
      devcontainer: { path: ".devcontainer.json" },
      size: "standard-3",
    });
  });

  it("falls back to the first named one, in at most three engine calls, and answers null with none", async () => {
    const named = await read({
      ".devcontainer/web/devcontainer.json": '{"postStartCommand": "w"}',
      ".devcontainer/api/devcontainer.json": '{"postStartCommand": "a"}',
    });
    expect(named.calls).toEqual([
      "blobs .devcontainer/devcontainer.json,.devcontainer.json",
      "tree .devcontainer",
      "blobs .devcontainer/api/devcontainer.json",
    ]);
    expect(named.got).toMatchObject({
      devcontainer: { path: ".devcontainer/api/devcontainer.json" },
    });
    const none = await read({ "README.md": "hi" });
    expect(none.got).toBeNull();
    expect(none.calls).toHaveLength(2);
  });

  it("costs rows of its own a fixed few, and writes none (MECHANISMS §8: a start ≤ 20 R)", async () => {
    // Rows per use: the read's own statements, at its worst layout (a named config: three engine
    // calls). The default branch's ref (1), and each engine call's grant reads the live packs (1 each
    // here: live state, which pack upkeep bounds, never history). The request's per-wake floor is the
    // route's, counted by the rows suite; this holds what the read adds to a start.
    const rows = await withCollab(async (plain) => {
      push(plain, ZERO, A, T0);
      const cursors: { rowsRead: number; rowsWritten: number }[] = [];
      const sql = plain.context.sql;
      const counted = new Proxy(sql, {
        get(target, key, receiver) {
          if (key !== "exec")
            return Reflect.get(target, key, receiver) as unknown;
          return (...args: Parameters<typeof sql.exec>) => {
            const cursor = target.exec(...args);
            cursors.push(cursor);
            return cursor;
          };
        },
      });
      const access = holding(
        { ...plain, context: { ...plain.context, sql: counted } },
        { ".devcontainer/api/devcontainer.json": "{}" },
        [],
      );
      await RecordDevcontainer.devcontainer(access, 1, null);
      return {
        read: cursors.reduce((s, c) => s + c.rowsRead, 0),
        written: cursors.reduce((s, c) => s + c.rowsWritten, 0),
      };
    });
    expect(rows.read).toBeLessThanOrEqual(4);
    expect(rows.written).toBe(0);
  });

  it("reads a path asked for, refusing one Codespaces wouldn't read or that isn't there", async () => {
    const files = {
      ".devcontainer/devcontainer.json": "{}",
      ".devcontainer/py/devcontainer.json": '{"postCreateCommand": "p"}',
    };
    expect(
      (await read(files, ".devcontainer/py/devcontainer.json")).got,
    ).toMatchObject({ devcontainer: { postCreateCommand: "p" } });
    expect((await read(files, "src/devcontainer.json")).got).toContain("path:");
    expect((await read(files, ".devcontainer.json")).got).toContain(
      "there's no .devcontainer.json",
    );
  });

  /** Read for an agent of `ownerId`, whom the Tenant gives `role` here, in a private repository. */
  const readFor = async (
    ownerId: number,
    role: "read" | "write" | null,
    parentId: number | null = null,
  ) =>
    await withCollab(async (plain) => {
      const calls: string[] = [];
      push(plain, ZERO, A, T0);
      const text =
        '{"postCreateCommand": "make", "containerEnv": {"A": "1"}, "hostRequirements": {"cpus": 4}}';
      const held = holding(plain, { ".devcontainer.json": text }, calls);
      const access: Repo.ContextAccess = {
        ...held,
        context: {
          ...held.context,
          entity: { ...held.context.entity, visibility: "private", parentId },
          ports: {
            ...held.context.ports,
            tenant: {
              ...held.context.ports.tenant,
              role: () =>
                Promise.resolve({
                  role,
                  inside: role !== null,
                  epoch: 1,
                  refs: [],
                  paths: [],
                  countsAs: null,
                  cappedBy: null,
                  grantVersion: null,
                  stopped: null,
                  teams: [],
                  grant: null,
                }),
              grant: (_home, accountId) =>
                Promise.resolve({
                  accountId,
                  version: 0,
                  grant: null,
                  stopped: null,
                  stoppedBy: null,
                  resumedAt: null,
                  retiredAt: null,
                }),
            },
          },
        },
      };
      try {
        const got = await RecordDevcontainer.devcontainerFor(
          access,
          OWNER,
          { accountId: 44, ownerId },
          null,
        );
        return { got, calls };
      } catch (error) {
        return {
          got: error instanceof HttpError ? error.status : String(error),
          calls,
        };
      }
    });

  it("is applied for an agent whose owner owns the repository", async () => {
    expect((await readFor(OWNER, "read")).got).toMatchObject({
      devcontainer: { recovery: false, postCreateCommand: "make" },
      size: "standard-4",
    });
  });

  it.each([
    // A stranger gives a role on their own repository with nothing for its holder to accept.
    ["anyone else's agent, even one given write here", OWNER + 1, null],
    // A fork's files are its parent's, whoever made the fork.
    ["its owner's own agent in a fork", OWNER, 7],
  ])(
    "is withheld from %s: no command, environment, size or image",
    async (_who, ownerId, parentId) => {
      const { got } = await readFor(ownerId, "write", parentId);
      expect(got).toEqual({
        devcontainer: {
          path: ".devcontainer.json",
          commit: A,
          hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
          recovery: true,
          containerEnv: {},
          remoteEnv: {},
          features: {},
          waitFor: "updateContentCommand",
          notes: [
            expect.stringContaining(
              parentId === null
                ? "someone other than the agent's owner"
                : "is a fork",
            ) as string,
          ],
        },
      });
    },
  );

  it("isn't read at all for an agent that can't read the repository, though its starter can", async () => {
    // The agent of another owner, with no role: the repository is private, so it isn't there for it.
    const { got, calls } = await readFor(OWNER + 1, null);
    expect(got).toBe(404);
    expect(calls).toEqual([]);
  });

  it("starts a broken or unreadable file as a recovery, saying why", async () => {
    const broken = await read({ ".devcontainer.json": "{ nope" });
    expect(broken.got).toMatchObject({ devcontainer: { recovery: true } });
    const large = await read({ ".devcontainer.json": null });
    expect(large.got).toMatchObject({ devcontainer: { recovery: true } });
  });
});
