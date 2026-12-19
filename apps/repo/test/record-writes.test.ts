// The record's writes (record-writes.ts) over real DO SQL and commit.wasm, with an engine that
// answers the record pass, `dirs` and `blobs` from a map of the branch's files: each write is one
// commit on main, in the index at once (read-your-writes), a name already taken gets the next free
// one, an edit against a stale blob is a 409, and the record pass after it still tells whom the
// file names, because what each noted row was is kept until that pass.
import * as ActsSql from "../src/acts/acts-sql.ts";
import type * as Acts from "../src/acts/acts.ts";
import { actBy, actOf, byOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeActions,
  CodeRecordAnswer,
  CodeRecordIssues,
  Granted,
} from "@githost/engine/contract";
import {
  AGENT_IDS,
  JOB_ID,
  JOB_LOGIN,
  MODS_LOGIN,
} from "@githost/directory/read";
import { MODS_USER } from "@githost/github-shapes/users";
import type { Claims, JobPerms, Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import { readOnly } from "../src/ci/ci-retry.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as PullsSuggest from "../src/pulls/pulls-suggest.ts";
import * as RecordActor from "../src/record/record-actor.ts";
import * as RecordHttp from "../src/record/record-http.ts";
import * as RecordNumbers from "../src/record/record-numbers.ts";
import * as RecordOps from "../src/record/record-ops.ts";
import * as RecordSchema from "../src/record/record-schema.ts";
import * as RecordSql from "../src/record/record-sql.ts";
import type * as Record_ from "../src/record/record.ts";
import * as RecordText from "../src/record/record-text.ts";
import * as RecordViews from "../src/record/record-views.ts";
import * as ViewsFile from "../src/record/record-views-file.ts";
import * as RecordWrites from "../src/record/record-writes.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as PushHooksEvents from "../src/pushhooks/pushhooks-events.ts";
import * as PushHooksEffects from "../src/pushhooks/pushhooks-effects.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import type { HooksService } from "@githost/hooks/client";
import { MIGRATED } from "../src/protection/protection.ts";
import * as Rules from "./fixtures/rules.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as IssuesHttp from "../src/issues/issues-http.ts";
import * as IssuesReach from "../src/issues/issues-reach.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../src/repo/can.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  T0,
  acting,
  eventTypes,
  withCollab,
} from "./fixtures/collab-world.ts";

const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const SECOND = 1_700_000_000_000;
const TREE = "d".repeat(40);

type Rows = [name: string, mode: number, oid: string][];

/** git's blob id for `text`. */
async function blobOid(text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${String(body.length)}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const sha = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return [...sha].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The branch's files, as the engine would read them at its tip, and the record answers to give. */
interface Fake {
  readonly files: Map<string, { readonly text: string; readonly oid: string }>;
  readonly records: CodeRecordAnswer[];
  readonly calls: string[];
  /** The packs writes put, kept when there's somewhere to keep them. */
  readonly packs?: Uint8Array[] | undefined;
  /** Run during a blobs read: a push landing while a write reads its files. */
  onBlobs?: (() => void) | undefined;
  /** Run as a pack is stored: a push landing while a commit is being made. */
  onPut?: (() => void) | undefined;
  /** The calls that aren't the engine's: the Tenant's and the directory's. */
  readonly others?: string[];
  /** Roles somebody gave people here, beside the agent's. */
  readonly roles?: ReadonlyMap<number, "read" | "triage" | "write"> | undefined;
  /** Paths a role somebody gave is limited to (a path grant), by account. */
  readonly rolePaths?: ReadonlyMap<number, readonly string[]> | undefined;
}

function rowsOf(fake: Fake, dir: string): Rows | null {
  const prefix = dir === "" ? "" : dir + "/";
  const rows = new Map<string, [string, number, string]>();
  for (const [path, f] of fake.files) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash === -1) rows.set(rest, [rest, 0o100644, f.oid]);
    else {
      const name = rest.slice(0, slash);
      rows.set(name, [name, 0o40000, TREE]);
    }
  }
  return rows.size === 0 ? null : [...rows.values()];
}

function engineOf(fake: Fake): Engine.Port {
  return {
    ...noEngine,
    code<T>(
      _granted: Granted,
      action: CodeAction,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      fake.calls.push(action);
      // Each answer is the engine's JSON for its action, which the caller types.
      if (action === "dirs") {
        const asked = params["dirs"];
        const dirs = Array.isArray(asked) ? asked.map(String) : [];
        const value: CodeActions["dirs"]["answer"] = {
          dirs: Object.fromEntries(dirs.map((d) => [d, rowsOf(fake, d)])),
        };
        return Promise.resolve({ ok: true, value } as Engine.Answer<T>);
      }
      if (action === "blobs") {
        fake.onBlobs?.();
        const asked = params["paths"];
        const paths = Array.isArray(asked) ? asked.map(String) : [];
        const value: CodeActions["blobs"]["answer"] = {
          files: paths.map((path) => {
            const f = fake.files.get(path);
            return { path, oid: f?.oid ?? null, text: f?.text ?? null };
          }),
        };
        return Promise.resolve({ ok: true, value } as Engine.Answer<T>);
      }
      if (action === "record") {
        const next = fake.records.shift();
        if (next === undefined)
          return Promise.reject(new Error("no record answer scripted"));
        return Promise.resolve({ ok: true, value: next as T });
      }
      return Promise.reject(new Error("unexpected engine call: " + action));
    },
    putPack(_granted, _key, pack) {
      fake.calls.push("put");
      fake.onPut?.();
      fake.packs?.push(pack);
      return Promise.resolve();
    },
  };
}

function withFake(base: Repo.ContextAccess, fake: Fake): Repo.ContextAccess {
  const { context } = base;
  return {
    ...base,
    context: {
      ...context,
      ports: {
        ...context.ports,
        engine: engineOf(fake),
        // bob is account 9.
        directory: {
          ...context.ports.directory,
          logins: (ids) => {
            fake.others?.push("logins");
            return Promise.resolve(
              new Map(
                ids
                  .filter((id) => id === OWNER || id === AGENT)
                  .map((id) => [id, id === OWNER ? "octo" : "octo/helper"]),
              ),
            );
          },
          placeholders: () => Promise.resolve(new Map()),
          codeOwners: (_owner, names) =>
            Promise.resolve({
              owner: null,
              ids: new Map(
                names.filter((n) => n === "bob").map((n) => [n, 9] as const),
              ),
            }),
        },
        tenant: {
          ...context.ports.tenant,
          // Anyone but the owner is a stranger here: no role. The agent writes, at version 3.
          role: (_t, q) => {
            fake.others?.push("role");
            return Promise.resolve({
              role:
                fake.roles?.get(q.accountId) ??
                (q.accountId === AGENT ? "write" : null),
              inside:
                q.accountId === AGENT || fake.roles?.has(q.accountId) === true,
              epoch: 1,
              refs: [],
              paths: (() => {
                const patterns = fake.rolePaths?.get(q.accountId);
                return patterns === undefined
                  ? []
                  : [{ accountId: q.accountId, login: "rae", patterns }];
              })(),
              countsAs: null,
              cappedBy: null,
              grantVersion: q.accountId === AGENT ? 3 : null,
              grant: null,
              stopped: null,
              teams: [],
            });
          },
          // Whom an issue may be assigned to: the agent.
          roles: (_t, q) =>
            Promise.resolve({
              roles: q.accounts
                .filter((id) => id === AGENT)
                .map((accountId) => ({
                  repoId: q.repos[0] ?? 0,
                  accountId,
                  role: "write" as const,
                })),
            }),
          reserve: () => {
            fake.others?.push("reserve");
            return Promise.resolve({
              ok: true,
              reservationId: "res-1",
              warnings: [],
            });
          },
        },
      },
    },
  };
}

function owner(): CanAnswer {
  return {
    role: "admin",
    inside: true,
    subject: {
      accountId: OWNER,
      ownerId: null,
      login: "octo",
      kind: "user",
      chain: [],
      app: null,
      via: null,
      viaApp: null,
    },
    pushes: true,
    withheld: [],
    bypass: null,
    skipped: [],
    act: actOf(OWNER, null, { login: "octo", role: "admin" }),
    teams: [],
    on: () => null,
    refs: [],
    paths: pathGate([]),
  };
}

/** A first record pass at A: githost's record, the root a project, an empty index. */
function first(
  builtFrom = A,
  issues: CodeRecordIssues = {
    sig: "sig-1",
    built_from: A,
    sources: {},
    at: SECOND,
    files: [],
    mode: "page",
    next: null,
    truncated: false,
  },
  projects: string[] = [""],
): CodeRecordAnswer {
  const project = (path: string) => ({
    path,
    name: path,
    heading: null,
    parent: path === "" ? null : "",
    status_path: path === "" ? "STATUS.md" : path + "/STATUS.md",
    status_line: "Going well.",
    plan: null,
    last: {
      sha: A,
      subject: "Start",
      at: SECOND,
      author: { name: "Octo", email: "1+octo@noreply.127.0.0.1" },
    },
    authors: [],
    branch: null,
    activity: [],
    status: null,
  });
  return {
    githost: true,
    config: { tree: null, parsed: { keys: {}, warnings: [] } },
    places: {
      from: builtFrom,
      sig: "places",
      projects,
      truncated: false,
    },
    built_from: builtFrom,
    ref: "refs/heads/main",
    status: null,
    plan: null,
    projects: projects.map(project),
    projects_truncated: false,
    notes: [],
    branches: [],
    branches_total: 1,
    activity: [],
    issues,
  };
}

/** Main at A, and the record's first pass over it. */
async function started(access: Repo.ContextAccess): Promise<void> {
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name: "refs/heads/main", old: ZERO, new: A }],
      {
        act: actOf(OWNER),
        reason: "push",
        session: null,
      },
      T0,
      true,
    ),
  );
  await RecordOps.compute(access, T0 + 1_500);
}

async function refused(p: Promise<unknown>): Promise<number> {
  try {
    await p;
  } catch (error) {
    if (error instanceof HttpError) return error.status;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** The record pass after writes: a diff at main's tip that changes nothing more. */
async function caughtUp(
  access: Repo.ContextAccess,
  fake: Fake,
  at: number,
): Promise<void> {
  const tip = RefsSql.select(access.context.sql, "refs/heads/main")?.oid ?? A;
  fake.records.push(
    first(tip, {
      sig: "sig-1",
      built_from: tip,
      sources: {},
      at: SECOND,
      files: [],
      mode: "diff",
    }),
  );
  await RecordOps.compute(access, at);
}

/** `answer` from a repository with a `.githost/` directory: its issues are files. */
function marked(answer: CodeRecordAnswer): CodeRecordAnswer {
  return "config" in answer
    ? { ...answer, config: { ...answer.config, tree: "9".repeat(40) } }
    : answer;
}

/** What the branch holds after a write, as the engine will read it next. */
async function keep(fake: Fake, path: string, text: string): Promise<void> {
  fake.files.set(path, { text, oid: await blobOid(text) });
}

describe("record: writes", () => {
  it("opens, comments and edits as one commit each, in the index at once, the next name when one is taken", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      fake.calls.length = 0;
      const input = {
        project: "",
        title: "Wrap the header",
        body: "It overflows.",
        state: "todo",
        parent: null,
        assignees: ["bob"],
        labels: [],
      };
      const one = await RecordWrites.openIssue(
        access,
        owner(),
        input,
        T0 + 2_000,
      );
      const text = RecordText.issueText(input.title, input.body, {
        state: "todo",
        assignees: ["bob"],
        labels: [],
      });
      await keep(fake, one.path, text);
      const two = await RecordWrites.openIssue(
        access,
        owner(),
        input,
        T0 + 2_100,
      );
      await keep(fake, two.path, text);
      const said = await RecordWrites.comment(
        access,
        owner(),
        {
          issue: one.path,
          body: "Seen it on mobile too.",
          mentions: [],
        },
        T0 + 2_200,
      );
      await keep(
        fake,
        said.path,
        RecordText.commentText("Seen it on mobile too."),
      );
      const stale = await refused(
        RecordWrites.editIssue(
          access,
          owner(),
          { path: one.path, base: "f".repeat(40), state: "closed" },
          T0 + 2_300,
        ),
      );
      const base = fake.files.get(one.path)?.oid ?? "";
      const edited = await RecordWrites.editIssue(
        access,
        owner(),
        { path: one.path, base, state: "closed", labels: ["bug"] },
        T0 + 2_400,
      );
      const listed = RecordOps.files(access, {
        kind: "issue",
        project: "",
        state: null,
        is: null,
        label: null,
        assignee: null,
        author: null,
        after: "",
        limit: 30,
      });
      return {
        one,
        two,
        said,
        stale,
        edited,
        tip: RefsSql.select(access.context.sql, "refs/heads/main")?.oid,
        // Closed by a write: who closed it, and when, as an issue's own close says.
        closed: await (async () => {
          const row = RecordNumbers.numberedRow(access.context.sql, one.path);
          const [v] =
            row === undefined
              ? []
              : await RecordNumbers.issuesOf(access.context, [row]);
          return v === undefined
            ? null
            : {
                state: v.state,
                at: v.closedAt !== null,
                by: typeof v.closedBy?.accountId === "number",
              };
        })(),
        calls: [...fake.calls],
        listed: listed.items
          .map((f) => ({ path: f.path, state: f.state, number: f.number }))
          .sort((a, b) => (a.path < b.path ? -1 : 1)),
        comments: RecordOps.conversation(
          access,
          one.path,
          "admin",
        ).comments.map((c) => c.path),
        noted: access.context.sql
          .exec<{ path: string; was: string | null }>(
            "SELECT path, was FROM record_noted ORDER BY path",
          )
          .toArray(),
      };
    });
    expect(out.one.path).toBe("issues/wrap-the-header.md");
    expect(out.two.path).toBe("issues/wrap-the-header-2.md");
    expect(out.one.number).toBeGreaterThan(0);
    expect(out.two.number).toBeGreaterThan(out.one.number ?? 0);
    expect(out.said.path).toMatch(
      /^issues\/wrap-the-header\/\d{4}-\d{2}-\d{2}-octo\.md$/,
    );
    expect(out.stale).toBe(409);
    expect(out.tip).toBe(out.edited.commit);
    // Four commits, each one put; the stale edit read its blob and stopped there.
    expect(out.calls.filter((c) => c === "put")).toHaveLength(4);
    expect(out.calls.filter((c) => c === "blobs")).toHaveLength(2);
    expect(out.listed).toEqual([
      { path: out.two.path, state: "todo", number: out.two.number },
      { path: out.one.path, state: "closed", number: out.one.number },
    ]);
    expect(out.closed).toEqual({
      state: "closed",
      at: true,
      by: true,
    });
    expect(out.comments).toEqual([out.said.path]);
    // Each written path is noted as having had no row: the next pass's diff sees them as new.
    expect(out.noted).toEqual(
      [out.one.path, out.two.path, out.said.path]
        .sort()
        .map((path) => ({ path, was: null })),
    );
  });

  it("opens several issue files in one commit, names kept apart within it, and refuses past the batch", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      fake.calls.length = 0;
      const issue = (title: string) => ({
        project: "",
        title,
        body: "",
        state: null,
        parent: null,
        assignees: [],
        labels: [],
      });
      const made = await RecordWrites.openIssues(
        access,
        owner(),
        [issue("Wrap the header"), issue("Wrap the header"), issue("Fix nav")],
        T0 + 2_000,
      );
      const calls = [...fake.calls];
      const over = await refused(
        RecordWrites.openIssues(
          access,
          owner(),
          Array.from({ length: 21 }, (_, i) => issue("Issue " + String(i))),
          T0 + 2_100,
        ),
      );
      return {
        made,
        calls,
        over,
        tip: RefsSql.select(access.context.sql, "refs/heads/main")?.oid,
        numbers: made.issues.map((w) =>
          IssuesSql.selectFileNumber(access.context.sql, w.path),
        ),
      };
    });
    expect(out.made.issues.map((w) => w.path)).toEqual([
      "issues/wrap-the-header.md",
      "issues/wrap-the-header-2.md",
      "issues/fix-nav.md",
    ]);
    // One commit for all three, one pack put, and each in the index at once with its number.
    expect(out.tip).toBe(out.made.commit);
    expect(out.made.issues.every((w) => w.commit === out.made.commit)).toBe(
      true,
    );
    expect(out.calls.filter((c) => c === "put")).toHaveLength(1);
    expect(out.numbers.every((n) => typeof n === "number" && n > 0)).toBe(true);
    expect(out.over).toBe(422);
  });

  it("edits a comment file's body only, and an issue's state under its schema's key", async () => {
    const schemaBody =
      "type: object\nx-githost:\n  state: stage\nproperties:\n  stage:\n    enum: [todo, doing, done]\n";
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [
        first(A, {
          sig: "sig-1",
          built_from: A,
          sources: {},
          at: SECOND,
          files: [
            {
              path: "issues/schema.yaml",
              project: "",
              kind: "issue_schema",
              title: "",
              front: {},
              body: schemaBody,
              body_truncated: false,
            },
          ],
          mode: "page",
          next: null,
          truncated: false,
        }),
      ],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const issue = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Wrap the header",
          body: "",
          state: "doing",
          parent: null,
          assignees: [],
          labels: [],
        },
        T0 + 2_000,
      );
      const written = RecordText.issueText("Wrap the header", "", {
        stage: "doing",
      });
      await keep(fake, issue.path, written);
      const closed = await RecordWrites.editIssue(
        access,
        owner(),
        {
          path: issue.path,
          base: fake.files.get(issue.path)?.oid ?? "",
          state: "done",
        },
        T0 + 2_100,
      );
      const said = await RecordWrites.comment(
        access,
        owner(),
        { issue: issue.path, body: "First.", mentions: [] },
        T0 + 2_200,
      );
      await keep(fake, said.path, RecordText.commentText("First."));
      const base = fake.files.get(said.path)?.oid ?? "";
      const notState = await refused(
        RecordWrites.editIssue(
          access,
          owner(),
          { path: said.path, base, state: "done" },
          T0 + 2_300,
        ),
      );
      const empty = await refused(
        RecordWrites.editIssue(
          access,
          owner(),
          { path: said.path, base, body: "  " },
          T0 + 2_300,
        ),
      );
      const edited = await RecordWrites.editIssue(
        access,
        owner(),
        { path: said.path, base, body: "First, and second." },
        T0 + 2_400,
      );
      const row = (path: string) =>
        RecordSql.selectFileRow(access.context.sql, "record_files", path);
      return {
        closed,
        front: JSON.parse(row(issue.path)?.front ?? "{}") as unknown,
        notState,
        empty,
        edited,
        comment: row(said.path),
      };
    });
    expect(out.front).toMatchObject({ stage: "done" });
    expect(out.front).not.toHaveProperty("state");
    expect(out.notState).toBe(422);
    expect(out.empty).toBe(422);
    expect(out.edited.path).toMatch(/^issues\/wrap-the-header\//);
    expect(out.comment?.body).toBe("First, and second.\n");
  });

  it("refuses editing or deleting a comment file to a writer whose path grants leave out its folder, as a push would", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const limited: CanAnswer = {
      ...owner(),
      role: "write",
      paths: pathGate([{ source: "this token", paths: ["src/"] }]),
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const issue = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Wrap the header",
          body: "",
          state: null,
          parent: null,
          assignees: [],
          labels: [],
        },
        T0 + 2_000,
      );
      const said = await RecordWrites.comment(
        access,
        owner(),
        { issue: issue.path, body: "First.", mentions: [] },
        T0 + 2_200,
      );
      await keep(fake, said.path, RecordText.commentText("First."));
      const base = fake.files.get(said.path)?.oid ?? "";
      return {
        edit: await refused(
          RecordWrites.editIssue(
            access,
            limited,
            { path: said.path, base, body: "Changed." },
            T0 + 2_300,
          ),
        ),
        remove: await refused(
          RecordWrites.deleteComment(
            access,
            limited,
            said.path,
            base,
            T0 + 2_400,
          ),
        ),
      };
    });
    expect(out).toEqual({ edit: 403, remove: 403 });
  });

  it("writes a project's issues on its own branch, judged there, and leaves the default branch alone", async () => {
    const RAE = 22;
    const tip = "b".repeat(40);
    const seen = "---\nstate: todo\n---\n# Seen\n\n- [ ] Draw it\n";
    const path = "api/issues/seen.md";
    const fake: Fake = {
      files: new Map([[path, { text: seen, oid: await blobOid(seen) }]]),
      records: [],
      calls: [],
      roles: new Map([[RAE, "read"]]),
    };
    const who = { sha: tip, subject: "File it", at: SECOND };
    const author = { name: "Octo", email: "1+octo@noreply.127.0.0.1" };
    const answer = marked(
      first(
        A,
        {
          sig: "sig-1",
          built_from: A,
          sources: { "project/api": tip },
          at: SECOND,
          files: [
            {
              path,
              project: "api",
              kind: "issue",
              oid: await blobOid(seen),
              title: "Seen",
              front: { state: "todo" },
              body: "- [ ] Draw it",
              body_truncated: false,
              branch: "project/api",
              diverged: true,
              added_by: { ...who, author },
              changed_by: { ...who, author },
            },
          ],
          mode: "page",
          next: null,
          truncated: false,
        },
        ["", "api"],
      ),
    );
    if (!("projects" in answer)) throw new Error("not a whole record");
    fake.records.push({
      ...answer,
      projects: answer.projects.map((p) =>
        p.path === "api"
          ? {
              ...p,
              branch: {
                name: "project/api",
                sha: tip,
                ahead: 1,
                behind: 0,
                capped: false,
                ahead_capped: false,
                behind_capped: false,
                last: { ...who, author },
                status_line: null,
              },
            }
          : p,
      ),
    });
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      const { sql } = access.context;
      access.context.storage.transactionSync(() =>
        RefsOps.apply(
          access,
          [{ name: "refs/heads/project/api", old: ZERO, new: tip }],
          {
            act: actOf(OWNER),
            reason: "push",
            session: null,
          },
          T0,
          true,
        ),
      );
      await started(access);
      const tipOf = (ref: string) =>
        RefsSql.select(sql, "refs/heads/" + ref)?.oid;
      const only = (open: string): CanAnswer => ({
        ...owner(),
        on: (ref) => {
          if (ref !== "refs/heads/" + open)
            throw new HttpError({
              status: 403,
              type: "forbidden",
              message: ref + " is protected",
            });
          return null;
        },
      });
      const mine = only("project/api");
      const row = (p: string) =>
        RecordSql.selectFileRow(sql, "record_files", p) ?? null;
      const input = (project: string) => ({
        project,
        title: "New one",
        body: "",
        state: null,
        parent: null,
        assignees: [],
        labels: [],
      });
      const said = {
        issue: path,
        body: "Here too.",
        mentions: [],
      };
      // May write the default branch alone: not where this issue is.
      const refusedThere = [
        await refused(RecordWrites.comment(access, only("main"), said, T0)),
        await refused(
          RecordWrites.openIssue(access, only("main"), input("api"), T0),
        ),
        // And the root's issues are the default branch's, which `mine` may not write.
        await refused(RecordWrites.openIssue(access, mine, input(""), T0)),
      ];
      const tips: (string | undefined)[] = [];
      const done = async <T>(write: Promise<T>): Promise<T> => {
        const answered = await write;
        tips.push(tipOf("project/api"));
        return answered;
      };
      const opened = await done(
        RecordWrites.openIssue(access, mine, input("api"), T0 + 2_000),
      );
      const comment = await done(
        RecordWrites.comment(access, mine, said, T0 + 2_100),
      );
      await keep(fake, comment.path, RecordText.commentText(said.body));
      const edited = await done(
        RecordWrites.editIssue(
          access,
          mine,
          { path, base: await blobOid(seen), state: "doing" },
          T0 + 2_200,
        ),
      );
      const now = seen.replace("todo", "doing");
      await keep(fake, path, now);
      const rows = {
        issue: row(path),
        opened: row(opened.path),
        comment: row(comment.path),
      };
      const promoted = await done(
        RecordWrites.promote(
          access,
          mine,
          {
            path,
            base: await blobOid(now),
            item: "Draw it",
            title: "Draw it",
            body: "",
          },
          T0 + 2_300,
        ),
      );
      const removed = await done(
        RecordWrites.deleteComment(
          access,
          mine,
          comment.path,
          await blobOid(RecordText.commentText(said.body)),
          T0 + 2_400,
        ),
      );
      // Someone who can't push: githost commits for them there too, and only that branch's lock counts.
      const rae = user(RAE, "rae");
      const n = String(IssuesSql.selectFileNumber(sql, path));
      const lock = (name: string, on: boolean) =>
        Rules.put(
          sql,
          name,
          on ? { ...MIGRATED, enforceAdmins: false, lock: true } : null,
          OWNER,
          T0,
        );
      const says = () =>
        asked(access, "POST", `/issues/${n}/comments`, { body: "Mine." }, rae);
      const offered = async () =>
        at(
          (await asked(access, "GET", `/issues/${n}/page`, undefined, rae))
            .json,
          "viewer",
          "can",
          "comment",
          "allowed",
        );
      // Why the board won't move its card, for one who can write here: nothing, then each thing that
      // can happen to its branch.
      const held: unknown[] = [];
      const board = async () => {
        const { json } = await asked(
          access,
          "GET",
          "/record/board?project=api",
        );
        const card = (json as Record_.Board).columns
          .flatMap((c) => c.cards)
          .find((c) => c.path === path);
        held.push([card?.movable, card?.held]);
      };
      await board();
      const before = tipOf("project/api");
      lock("project/api", true);
      await board();
      const behalf: unknown[] = [(await says()).status, await offered()];
      const unmoved = tipOf("project/api") === before;
      lock("project/api", false);
      await board();
      lock("main", true);
      const theirs = await says();
      behalf.push(theirs.status, await offered());
      const spoken = String(at(theirs.json, "file", "path"));
      const moved = tipOf("project/api") !== before;
      const theirBranch = row(spoken)?.branch;
      lock("main", false);

      // Its branch is gone and no pass has read that yet: nothing is written anywhere else.
      access.context.storage.transactionSync(() =>
        RefsOps.apply(
          access,
          [
            {
              name: "refs/heads/project/api",
              old: String(tipOf("project/api")),
              new: ZERO,
            },
          ],
          {
            act: actOf(OWNER),
            reason: "push",
            session: null,
          },
          T0 + 2_500,
          true,
        ),
      );
      await board();
      const afterGone = [
        await refused(RecordWrites.comment(access, owner(), said, T0 + 2_600)),
        (await says()).status,
      ];
      return {
        behalf,
        held,
        unmoved,
        moved,
        theirBranch,
        afterGone,
        refusedThere,
        tips,
        commits: [opened, comment, edited, promoted, removed].map(
          (w) => w.commit,
        ),
        main: tipOf("main"),
        rows,
        child: row(promoted.path),
        gone: row(comment.path),
      };
    });
    expect(out.refusedThere).toEqual([403, 403, 403]);
    expect(out.behalf).toEqual([403, false, 201, true]);
    expect(out.held).toEqual([
      [true, null],
      [false, "project/api is locked."],
      // Protected, not locked: githost commits the move.
      [true, null],
      [false, "Its branch, project/api, is gone."],
    ]);
    expect([out.unmoved, out.moved, out.theirBranch]).toEqual([
      true,
      true,
      "project/api",
    ]);
    expect(out.afterGone).toEqual([409, 409]);
    // Five commits, each the project branch's new tip; the default branch never moved.
    expect(out.tips).toEqual(out.commits);
    expect(new Set(out.commits).size).toBe(5);
    expect(out.main).toBe(A);
    // Each is in the index as read from that branch, and the issue is still marked diverged.
    expect(out.rows.issue).toMatchObject({
      branch: "project/api",
      diverged: 1,
      state: "doing",
    });
    expect(out.rows.opened?.branch).toBe("project/api");
    expect(out.rows.comment?.branch).toBe("project/api");
    expect(out.child?.branch).toBe("project/api");
    expect(out.gone).toBeNull();
  });

  it("promotes a checklist item to a child issue in one commit, the item a link to it", async () => {
    const parentText = RecordText.issueText(
      "Wrap the header",
      "- [x] Measure it\n\n```\n- [ ] Shrink the logo\n```\n\n- [ ] Shrink the logo",
      { state: "doing" },
    );
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const parent = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Wrap the header",
          body: parentText.slice(parentText.indexOf("\n- [x]") + 1),
          state: "doing",
          parent: null,
          assignees: [],
          labels: [],
        },
        T0 + 2_000,
      );
      await keep(fake, parent.path, parentText);
      const plainNew = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Unstated",
          body: "",
          state: null,
          parent: null,
          assignees: [],
          labels: [],
        },
        T0 + 2_050,
      );
      const missing = await refused(
        RecordWrites.promote(
          access,
          owner(),
          {
            path: parent.path,
            base: await blobOid(parentText),
            item: "Measure it",
            title: "Measure it",
            body: "",
          },
          T0 + 2_100,
        ),
      );
      // A page read before the parent changed: refused, nothing written.
      const stale = await refused(
        RecordWrites.promote(
          access,
          owner(),
          {
            path: parent.path,
            base: await blobOid("an older text"),
            item: "Shrink the logo",
            title: "Shrink the logo",
            body: "",
          },
          T0 + 2_150,
        ),
      );
      fake.calls.length = 0;
      const child = await RecordWrites.promote(
        access,
        owner(),
        {
          path: parent.path,
          base: await blobOid(parentText),
          item: "Shrink the logo",
          title: "Shrink the logo",
          body: "Half the height.",
        },
        T0 + 2_200,
      );
      const row = (path: string) =>
        RecordSql.selectFileRow(access.context.sql, "record_files", path);
      return {
        missing,
        stale,
        child,
        calls: [...fake.calls],
        tip: RefsSql.select(access.context.sql, "refs/heads/main")?.oid,
        childFront: row(child.path)?.front,
        parentBody: row(parent.path)?.body,
        unstated: row(plainNew.path)?.front,
      };
    });
    // A ticked item, or one in fenced code, isn't promoted.
    expect(out.missing).toBe(422);
    expect(out.stale).toBe(409);
    expect(out.child.path).toBe("issues/shrink-the-logo.md");
    expect(out.child.number).toBeGreaterThan(0);
    expect(out.tip).toBe(out.child.commit);
    expect(out.calls.filter((c) => c === "put")).toHaveLength(1);
    expect(JSON.parse(out.childFront ?? "{}")).toEqual({
      state: "todo",
      parent: "wrap-the-header.md",
    });
    expect(out.parentBody).toContain(
      "```\n- [ ] Shrink the logo\n```\n\n- [Shrink the logo](shrink-the-logo.md)",
    );
    // A new issue without a state takes the schema's first.
    expect(JSON.parse(out.unstated ?? "{}")).toEqual({ state: "todo" });
  });

  it("opens an issue in a given column under a given parent, and refuses a state or parent that isn't one", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first(A, undefined, ["", "web"])],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const input: Record_.NewIssue = {
        project: "",
        title: "Wrap the header",
        body: "",
        state: null,
        parent: null,
        assignees: [],
        labels: [],
      };
      const open = (
        over: Partial<typeof input> & { title: string },
        at: number,
      ) => RecordWrites.openIssue(access, owner(), { ...input, ...over }, at);
      const far = await open(
        { project: "web", title: "Ship the site" },
        T0 + 2_000,
      );
      const near = await open({ title: "Wrap the header" }, T0 + 2_100);
      const nearChild = await open(
        { title: "Shrink the logo", state: "doing", parent: near.path },
        T0 + 2_200,
      );
      const farChild = await open(
        { title: "Write the copy", parent: far.path },
        T0 + 2_300,
      );
      const front = (path: string) =>
        JSON.parse(
          RecordSql.selectFileRow(access.context.sql, "record_files", path)
            ?.front ?? "{}",
        ) as unknown;
      return {
        far: far.path,
        nearChild: front(nearChild.path),
        farChild: front(farChild.path),
        badState: await refused(
          open({ title: "Odd", state: "blocked" }, T0 + 2_400),
        ),
        noParent: await refused(
          open({ title: "Odd", parent: "issues/nope.md" }, T0 + 2_400),
        ),
        notIssue: await refused(
          open({ title: "Odd", parent: "STATUS.md" }, T0 + 2_400),
        ),
      };
    });
    expect(out.far).toBe("web/issues/ship-the-site.md");
    expect(out.nearChild).toEqual({
      state: "doing",
      parent: "wrap-the-header.md",
    });
    // A parent in another folder is linked from the root.
    expect(out.farChild).toEqual({
      state: "todo",
      parent: "/web/issues/ship-the-site.md",
    });
    expect([out.badState, out.noParent, out.notIssue]).toEqual([422, 422, 422]);
  });

  it("adds a board column to a new schema file, and renames one with its issues, in one commit each", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const open = async (title: string, state: string, at: number) => {
        const w = await RecordWrites.openIssue(
          access,
          owner(),
          {
            project: "",
            title,
            body: "",
            state,
            parent: null,
            assignees: [],
            labels: [],
          },
          at,
        );
        await keep(fake, w.path, RecordText.issueText(title, "", { state }));
        return w.path;
      };
      const doing = [
        await open("Wrap the header", "doing", T0 + 2_000),
        await open("Shrink the logo", "doing", T0 + 2_100),
      ];
      const todo = await open("Write the docs", "todo", T0 + 2_200);
      // The index hasn't read the branch since those commits: a rename could miss issues.
      const behind = await refused(
        RecordWrites.changeColumns(
          access,
          owner(),
          "",
          { from: "doing", to: "active", set: {} },
          T0 + 2_250,
        ),
      );
      // One whose path grants don't reach the columns' file hears that first, never the state.
      const outside = await refused(
        RecordWrites.changeColumns(
          access,
          {
            ...owner(),
            role: "write",
            paths: pathGate([{ source: "this token", paths: ["src/"] }]),
          },
          "",
          { from: "doing", to: "active", set: {} },
          T0 + 2_255,
        ),
      );
      await caughtUp(access, fake, T0 + 2_260);
      const taken = await refused(
        RecordWrites.changeColumns(
          access,
          owner(),
          "",
          { add: "doing", before: null },
          T0 + 2_300,
        ),
      );
      const missing = await refused(
        RecordWrites.changeColumns(
          access,
          owner(),
          "",
          { from: "review", to: "checking", set: {} },
          T0 + 2_300,
        ),
      );
      fake.calls.length = 0;
      const added = await RecordWrites.changeColumns(
        access,
        owner(),
        "",
        { add: "review", before: null },
        T0 + 2_400,
      );
      await caughtUp(access, fake, T0 + 2_450);
      const renamed = await RecordWrites.changeColumns(
        access,
        owner(),
        "",
        { from: "doing", to: "active", set: {} },
        T0 + 2_500,
      );
      const state = (path: string) =>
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
        }).items.find((f) => f.path === path)?.state;
      return {
        behind,
        outside,
        taken,
        missing,
        added,
        renamed,
        calls: [...fake.calls],
        states: [...doing, todo].map(state),
      };
    });
    expect(out.behind).toBe(409);
    expect(out.outside).toBe(403);
    expect(out.taken).toBe(422);
    expect(out.missing).toBe(404);
    // Without a file of its own, the root's columns go to a new schema.yaml in its issue folder.
    expect(out.added).toMatchObject({
      project: "",
      schema: "issues/schema.yaml",
      columns: ["todo", "doing", "review", "done"],
      moved: 0,
    });
    expect(out.renamed).toMatchObject({
      columns: ["todo", "active", "done"],
      moved: 2,
    });
    // One read and one commit each.
    expect(out.calls).toEqual([
      "blobs",
      "dirs",
      "put",
      "record",
      "blobs",
      "dirs",
      "put",
    ]);
    expect(out.states).toEqual(["active", "active", "todo"]);
  });

  it("edits a column's details, and deletes only an empty column that isn't the closed one (A-540, A-541)", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const w = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Wrap the header",
          body: "",
          state: "doing",
          parent: null,
          assignees: [],
          labels: [],
        },
        T0 + 2_000,
      );
      await keep(
        fake,
        w.path,
        RecordText.issueText("Wrap the header", "", { state: "doing" }),
      );
      await caughtUp(access, fake, T0 + 2_100);
      const change = (c: Record_.ColumnChange, at: number) =>
        RecordWrites.changeColumns(access, owner(), "", c, at);
      fake.calls.length = 0;
      const edited = await change(
        { from: "doing", to: null, set: { color: "blue", limit: 3 } },
        T0 + 2_200,
      );
      const editCalls = [...fake.calls];
      await caughtUp(access, fake, T0 + 2_250);
      const noColumn = await refused(
        change({ from: "review", to: null, set: { limit: 2 } }, T0 + 2_300),
      );
      const closed = await refused(change({ remove: "done" }, T0 + 2_300));
      const busy = await refused(change({ remove: "doing" }, T0 + 2_300));
      // On another branch only: still in the column, so still refused.
      access.context.sql.exec(
        "UPDATE record_files SET branch = 'feature' WHERE path = ?",
        w.path,
      );
      const elsewhere = await refused(change({ remove: "doing" }, T0 + 2_300));
      const missing = await refused(change({ remove: "review" }, T0 + 2_300));
      fake.calls.length = 0;
      const removed = await change({ remove: "todo" }, T0 + 2_400);
      return {
        edited,
        editCalls,
        noColumn,
        closed,
        busy,
        elsewhere,
        missing,
        removed,
        removeCalls: [...fake.calls],
      };
    });
    expect(out.edited).toMatchObject({
      schema: "issues/schema.yaml",
      columns: ["todo", "doing", "done"],
      moved: 0,
    });
    expect(out.editCalls).toEqual(["blobs", "dirs", "put"]);
    expect(out.noColumn).toBe(404);
    expect([out.closed, out.busy, out.elsewhere]).toEqual([422, 422, 422]);
    expect(out.missing).toBe(404);
    expect(out.removed).toMatchObject({ columns: ["doing", "done"], moved: 0 });
    expect(out.removeCalls).toEqual(["blobs", "dirs", "put"]);
  });

  it("refuses a rename while issue files in the column live on other branches, naming them", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const w = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Wrap the header",
          body: "",
          state: "doing",
          parent: null,
          assignees: [],
          labels: [],
        },
        T0 + 2_000,
      );
      await keep(
        fake,
        w.path,
        RecordText.issueText("Wrap the header", "", { state: "doing" }),
      );
      await caughtUp(access, fake, T0 + 2_100);
      // The index has it on a branch of its own: the default branch's commit can't move it.
      access.context.sql.exec(
        "UPDATE record_files SET branch = 'feature' WHERE path = ?",
        w.path,
      );
      fake.calls.length = 0;
      try {
        await RecordWrites.changeColumns(
          access,
          owner(),
          "",
          { from: "doing", to: "active", set: {} },
          T0 + 2_200,
        );
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return {
          status: error.status,
          message: error.message,
          calls: [...fake.calls],
        };
      }
      throw new Error("expected a refusal");
    });
    expect(out.status).toBe(422);
    expect(out.message).toBe(
      "1 issue in doing is on feature: a rename here would leave it in doing. Rename it there too, or with git",
    );
    expect(out.calls).not.toContain("put");
  });

  it("closing an issue file on a branch other pushes keep moving makes one round of tries, then waits its turn again", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
      others: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      const { sql } = access.context;
      await started(access);
      const w = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Wrap the header",
          body: "",
          state: "doing",
          parent: null,
          assignees: [],
          labels: [],
        },
        T0 + 2_000,
      );
      await keep(
        fake,
        w.path,
        RecordText.issueText("Wrap the header", "", { state: "doing" }),
      );
      await caughtUp(access, fake, T0 + 2_100);
      if (w.number === null) throw new Error("unnumbered");
      let n = 0;
      fake.onPut = () => {
        sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
          String(n++).repeat(40),
        );
      };
      fake.calls.length = 0;
      fake.others?.splice(0);
      await RecordActor.receive(
        { context: access.context },
        {
          type: "record/close",
          numbers: [w.number],
          pull: 7,
          commit: "c".repeat(40),
          act: ActsSql.put(sql, actOf(AGENT, OWNER)),
          tries: 0,
        },
      );
      return {
        calls: [...fake.calls],
        others: [...(fake.others ?? [])],
        queued: sql
          .exec<{ tries: number }>(
            "SELECT json_extract(payload, '$.tries') AS tries FROM actor_queue WHERE type = 'record/close'",
          )
          .toArray(),
      };
    });
    expect(out.calls).toEqual([
      "blobs",
      ...["dirs", "put", "dirs", "put", "dirs", "put"],
    ]);
    expect(out.others).toEqual(["role", "logins", "reserve"]);
    expect(out.calls.length + out.others.length).toBeLessThanOrEqual(
      RecordActor.policies["record/close"].cost,
    );
    expect(out.queued).toEqual([{ tries: 1 }]);
  });

  it("closes the issue files a push names in one commit as the closer, skipping what's closed, dropping a stranger's, retrying a failure", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const open = async (title: string, state: string, at: number) => {
        const w = await RecordWrites.openIssue(
          access,
          owner(),
          {
            project: "",
            title,
            body: "",
            state,
            parent: null,
            assignees: [],
            labels: [],
          },
          at,
        );
        await keep(fake, w.path, RecordText.issueText(title, "", { state }));
        return w;
      };
      const wrap = await open("Wrap the header", "doing", T0 + 2_000);
      const done = await open("Shrink the logo", "done", T0 + 2_100);
      await caughtUp(access, fake, T0 + 2_200);
      const numbers = [wrap.number, done.number].map((n) => {
        if (n === null) throw new Error("unnumbered");
        return n;
      });
      const job = (by: Acts.Def): RecordActor.CloseMessage => ({
        type: "record/close",
        numbers,
        pull: 7,
        commit: "c".repeat(40),
        act: ActsSql.put(access.context.sql, by),
        tries: 0,
      });
      const queued = () =>
        access.context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'record/close'",
          )
          .toArray()
          .map((r) => JSON.parse(r.payload) as RecordActor.CloseMessage);
      // Someone who can't write here: dropped, nothing committed, nothing queued again.
      fake.calls.length = 0;
      await RecordActor.receive({ context: access.context }, job(actOf(OTHER)));
      const stranger = { calls: [...fake.calls], queued: queued().length };
      // The engine failing: tried again later by a copy, its failure counted.
      fake.onBlobs = () => {
        throw new Error("engine down");
      };
      await RecordActor.receive({ context: access.context }, job(actOf(OWNER)));
      fake.onBlobs = undefined;
      const retried = queued().map((m) => m.tries);
      // An agent that pushed with a credential that can't close an issue: dropped too.
      fake.calls.length = 0;
      const whole = actOf(AGENT, OWNER);
      const narrow: Acts.Def = {
        ...whole,
        credential: { ...whole.credential, scopes: { issues: "read" } },
      };
      await RecordActor.receive({ context: access.context }, job(narrow));
      const stale = { calls: [...fake.calls], queued: queued().length };
      // With one that can, it gets as far as the owner does: the engine's read.
      fake.onBlobs = () => {
        throw new Error("engine down");
      };
      await RecordActor.receive({ context: access.context }, job(whole));
      fake.onBlobs = undefined;
      const current = queued().map(
        (m) => ActsSql.select(access.context.sql, m.act).accountId,
      );
      // The closer: one read, one commit, only the open one.
      fake.calls.length = 0;
      await RecordActor.receive({ context: access.context }, job(actOf(OWNER)));
      const state = (path: string) =>
        RecordSql.selectFileRow(access.context.sql, "record_files", path);
      return {
        stranger,
        retried,
        stale,
        current,
        calls: [...fake.calls],
        wrap: state(wrap.path),
        done: state(done.path),
      };
    });
    expect(out.stranger).toEqual({ calls: [], queued: 0 });
    expect(out.retried).toEqual([1]);
    expect(out.stale).toEqual({ calls: [], queued: 1 });
    expect(out.current).toEqual([OWNER, AGENT]);
    expect(out.calls).toEqual(["blobs", "dirs", "put"]);
    // In the index at once, as the commit left it, credited to the closer.
    expect(JSON.parse(out.wrap?.front ?? "{}")).toMatchObject({
      state: "done",
    });
    expect(JSON.parse(out.wrap?.changed_by ?? "{}")).toMatchObject({
      accountId: OWNER,
    });
    expect(out.done?.changed_sha).toBe(out.done?.added_sha);
  });

  it("refuses a column change when the branch moves while it reads, or the index was cut short", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      await caughtUp(access, fake, T0 + 1_000);
      const { sql } = access.context;
      RecordSql.metaSet(sql, "issues_build_truncated", "1");
      const cut = await refused(
        RecordWrites.changeColumns(
          access,
          owner(),
          "",
          { add: "review", before: null },
          T0 + 1_100,
        ),
      );
      RecordSql.metaSet(sql, "issues_build_truncated", undefined);
      const tip = RefsSql.select(sql, "refs/heads/main")?.oid ?? A;
      const moved = "9".repeat(40);
      fake.onBlobs = () => {
        fake.onBlobs = undefined;
        access.context.storage.transactionSync(() =>
          RefsOps.apply(
            access,
            [{ name: "refs/heads/main", old: tip, new: moved }],
            {
              act: actOf(OWNER),
              reason: "push",
              session: null,
            },
            T0 + 1_150,
            true,
          ),
        );
      };
      fake.calls.length = 0;
      const raced = await refused(
        RecordWrites.changeColumns(
          access,
          owner(),
          "",
          { add: "review", before: null },
          T0 + 1_200,
        ),
      );
      return {
        cut,
        raced,
        calls: [...fake.calls],
        tip: RefsSql.select(sql, "refs/heads/main")?.oid,
        moved,
      };
    });
    expect(out.cut).toBe(409);
    expect(out.raced).toBe(409);
    expect(out.calls).not.toContain("put");
    expect(out.tip).toBe(out.moved);
  });

  it("won't write over a schema file of the project's own that doesn't read", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [
        first(A, {
          sig: "sig-1",
          built_from: A,
          sources: {},
          at: SECOND,
          files: [
            {
              path: "issues/schema.yaml",
              project: "",
              kind: "issue_schema",
              title: "",
              front: {},
              body: "properties: [",
              body_truncated: false,
            },
          ],
          mode: "page",
          next: null,
          truncated: false,
        }),
      ],
      calls: [],
    };
    const status = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      return refused(
        RecordWrites.changeColumns(
          access,
          owner(),
          "",
          { add: "review", before: null },
          T0 + 2_000,
        ),
      );
    });
    expect(status).toBe(422);
  });

  it("reads and changes a project's saved views, one commit each, refusing a save over someone else's", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const none = await RecordViews.readViews(access, owner(), "");
      const triage = {
        layout: "table" as const,
        query: "is:open label:bug no:assignee",
      };
      const add: ViewsFile.ViewOp = {
        op: "add",
        view: { name: "Bug triage", ...triage },
        after: null,
      };
      const added = await RecordViews.changeViews(access, owner(), "", add);
      // What the commit wrote, as the engine will read it next.
      const written = ViewsFile.writeViews(null, add);
      if ("refused" in written) throw new Error(written.refused);
      await keep(fake, added.path, written.text);
      // Beside the issues, and not Markdown: a push like any other, so checks start over.
      const { sql } = access.context;
      const pushed = ProvenanceSql.selectCommitPushes(sql, [added.commit]).get(
        added.commit,
      );
      expect(pushed).toMatchObject({ as: null });
      expect(ProvenanceSql.standsFor(sql, added.commit)).toBeNull();
      const read = await RecordViews.readViews(access, owner(), "");
      // Someone saved it meanwhile: a save from the older read is refused.
      const stale = await refused(
        RecordViews.changeViews(access, owner(), "", {
          op: "save",
          name: "Bug triage",
          was: { layout: "board", query: "" },
          view: { layout: "board", query: "is:open" },
        }),
      );
      const last = await refused(
        RecordViews.changeViews(access, owner(), "", {
          op: "delete",
          name: "Bug triage",
        }),
      );
      return { none, added, read, stale, last };
    });
    expect(out.none).toEqual({
      project: "",
      source: null,
      own: "issues/views.yaml",
      views: [],
      warnings: [],
    });
    expect(out.added).toMatchObject({
      path: "issues/views.yaml",
      slug: "bug-triage",
    });
    expect(out.read.source).toBe("issues/views.yaml");
    expect(out.read.views).toEqual([
      {
        name: "Bug triage",
        slug: "bug-triage",
        layout: "table",
        query: "is:open label:bug no:assignee",
      },
    ]);
    expect(out.stale).toBe(409);
    // A project keeps at least one view.
    expect(out.last).toBe(422);
  });

  it.each([
    ["not YAML", "views:\n  - name: [unclosed\n"],
    ["views: not a list", "views: just a sentence\n"],
    ["a list of what aren't views", "- 1\n- 2\n"],
  ])(
    "won't start a project's views from a parent's views.yaml it can't read (%s)",
    async (_, broken) => {
      const fake: Fake = {
        files: new Map([
          ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
          ["issues/views.yaml", { text: broken, oid: await blobOid(broken) }],
        ]),
        records: [first(A, undefined, ["", "web"])],
        calls: [],
      };
      const out = await withCollab(async (plain) => {
        const access = withFake(plain, fake);
        await started(access);
        fake.calls.length = 0;
        const status = await refused(
          RecordViews.changeViews(access, owner(), "web", {
            op: "add",
            view: { name: "Mine", layout: "board", query: "assignee:@me" },
            after: null,
          }),
        );
        return { status, calls: [...fake.calls] };
      });
      expect(out.status).toBe(422);
      expect(out.calls).not.toContain("put");
    },
  );

  it("writes a schema's columns in place: YAML keeps its comments, JSON is rewritten", () => {
    const yaml =
      "# Ours.\ntype: object\nproperties:\n  state:\n    # The board.\n    enum: [todo, done]\n";
    expect(
      RecordSchema.withStates("issues/schema.yaml", yaml, "state", [
        "todo",
        "review",
        "done",
      ]),
    ).toBe(
      "# Ours.\ntype: object\nproperties:\n  state:\n    # The board.\n    enum: [todo, review, done]\n",
    );
    expect(
      JSON.parse(
        RecordSchema.withStates(
          "issues/schema.json",
          '{"properties": {"state": {"enum": ["a"]}}}',
          "state",
          ["a", "b"],
        ) ?? "null",
      ),
    ).toEqual({ properties: { state: { enum: ["a", "b"] } } });
    expect(
      RecordSchema.withStates("issues/schema.yaml", "a: [", "state", ["x"]),
    ).toBeUndefined();
  });

  it("the pass after a write still tells: its diff compares against what the row was, then forgets it", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const written = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Wrap the header",
          body: "It overflows. @bob",
          state: "todo",
          parent: null,
          assignees: [],
          labels: [],
        },
        T0 + 2_000,
      );
      await keep(fake, written.path, "# Wrap the header\n");
      const said = await RecordWrites.comment(
        access,
        owner(),
        {
          issue: written.path,
          body: "@bob, could you look now?",
          mentions: [9],
        },
        T0 + 2_100,
      );
      const marks = RecordOps.conversation(
        access,
        written.path,
        "admin",
      ).comments.map((c) => c.reach);
      const before = eventTypes(access).filter(
        (t) => t === "record.file_changed",
      ).length;
      const row = RecordSql.selectFileRow(
        access.context.sql,
        "record_files",
        written.path,
      );
      const saidRow = RecordSql.selectFileRow(
        access.context.sql,
        "record_files",
        said.path,
      );
      const at = {
        sha: written.commit,
        subject: "Open Wrap the header",
        at: SECOND + 10_000,
        author: {
          name: "octo",
          email: String(OWNER) + "+octo@noreply.127.0.0.1",
        },
      };
      fake.records.push(
        first(written.commit, {
          sig: "sig-1",
          built_from: written.commit,
          sources: {},
          at: SECOND + 10_000,
          mode: "diff",
          files: [
            {
              path: written.path,
              project: "",
              kind: "issue",
              title: "Wrap the header",
              front: { state: "todo" },
              body: "It overflows. @bob",
              body_truncated: false,
              oid: row?.oid ?? "",
              added_by: at,
              changed_by: at,
            },
            {
              path: said.path,
              project: "",
              kind: "comment",
              issue: written.path,
              title: "",
              front: {},
              body: "@bob, could you look now?",
              body_truncated: false,
              oid: saidRow?.oid ?? "",
              added_by: at,
              changed_by: at,
            },
          ],
        }),
      );
      await RecordOps.compute(access, T0 + 5_000);
      return {
        before,
        marks,
        tell: access.context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'record.file_changed'",
          )
          .toArray()
          .map((r) => (JSON.parse(r.payload) as { tell: unknown }).tell),
        noted: row?.built_from,
        notedOids: [row?.oid, saidRow?.oid],
        after: eventTypes(access).filter((t) => t === "record.file_changed")
          .length,
        left: access.context.sql.exec("SELECT path FROM record_noted").toArray()
          .length,
      };
    });
    expect(out.noted).toBe("noted");
    // A noted file carries the blob its commit wrote: the next write's base before the pass.
    expect(out.notedOids).toEqual([
      expect.stringMatching(/^[0-9a-f]{40}$/),
      expect.stringMatching(/^[0-9a-f]{40}$/),
    ]);
    expect(out.before).toBe(0);
    expect(out.after).toBe(1);
    // The comment asked bob to look now: its reads show it, and the pass tells notify so.
    expect(out.marks).toEqual([[{ accountId: 9, act: "now" }]]);
    expect(out.tell).toEqual([
      [{ accountId: 9, reason: "mention", reach: "now" }],
    ]);
    expect(out.left).toBe(0);
  });

  it("asks the agent a mod's comment on an issue file names to look now, and no one else", async () => {
    // An agent's id as one is given now (2^30 and up), and one given before (2^40 and up).
    const tells = async (agent: number) => {
      const fake: Fake = {
        files: new Map([
          ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
        ]),
        records: [first()],
        calls: [],
      };
      return withCollab(async (plain) => {
        const faked = withFake(plain, fake);
        const access: Repo.ContextAccess = {
          ...faked,
          context: {
            ...faked.context,
            ports: {
              ...faked.context.ports,
              directory: {
                ...faked.context.ports.directory,
                logins: (ids) =>
                  Promise.resolve(
                    new Map(
                      ids.flatMap((id) =>
                        id === agent ? [[id, "octo/scout"] as const] : [],
                      ),
                    ),
                  ),
                codeOwners: (_owner, names) =>
                  Promise.resolve({
                    owner: null,
                    ids: new Map(
                      names.flatMap((n): [string, number][] =>
                        n === "octo/scout"
                          ? [[n, agent]]
                          : n === "bob"
                            ? [[n, 9]]
                            : [],
                      ),
                    ),
                  }),
              },
            },
          },
        };
        await started(access);
        const written = await RecordWrites.openIssue(
          access,
          owner(),
          {
            project: "",
            title: "Wrap the header",
            body: "It overflows.",
            state: "todo",
            parent: null,
            assignees: ["bob"],
            labels: [],
          },
          T0 + 2_000,
        );
        await keep(fake, written.path, "# Wrap the header\n");
        const body = "<sub>mod say</sub>\n\n@octo/scout please look at this.";
        const mods: CanAnswer = {
          ...owner(),
          subject: {
            ...owner().subject,
            accountId: null,
            login: MODS_LOGIN,
            kind: "mods",
          },
          act: actOf(OWNER, null, { role: "admin", hook: "say" }),
        };
        const said = await RecordWrites.comment(
          access,
          mods,
          { issue: written.path, body, mentions: [agent] },
          T0 + 2_100,
        );
        const stored = RecordSql.selectCommentReach(
          access.context.sql,
          said.path,
        );
        const rowOf = (path: string) =>
          RecordSql.selectFileRow(access.context.sql, "record_files", path);
        const by = (sha: string) => ({
          sha,
          subject: "Comment",
          at: SECOND + 10_000,
          author: {
            name: MODS_LOGIN,
            email: `${String(MODS_USER.id)}+${MODS_LOGIN}@noreply.127.0.0.1`,
          },
        });
        const opened = {
          ...by(written.commit),
          author: {
            name: "octo",
            email: String(OWNER) + "+octo@noreply.127.0.0.1",
          },
        };
        fake.records.push(
          first(said.commit, {
            sig: "sig-1",
            built_from: said.commit,
            sources: {},
            at: SECOND + 10_000,
            mode: "diff",
            files: [
              {
                path: written.path,
                project: "",
                kind: "issue",
                title: "Wrap the header",
                front: { state: "todo", assignees: ["bob"] },
                body: "It overflows.",
                body_truncated: false,
                oid: rowOf(written.path)?.oid ?? "",
                added_by: opened,
                changed_by: opened,
              },
              {
                path: said.path,
                project: "",
                kind: "comment",
                issue: written.path,
                title: "",
                front: {},
                body,
                body_truncated: false,
                oid: rowOf(said.path)?.oid ?? "",
                added_by: by(said.commit),
                changed_by: by(said.commit),
              },
            ],
          }),
        );
        await RecordOps.compute(access, T0 + 5_000);
        return {
          stored,
          events: access.context.sql
            .exec<{ payload: string }>(
              "SELECT payload FROM repo_events WHERE type = 'record.file_changed'",
            )
            .toArray()
            .map((r) => ({
              tell: (JSON.parse(r.payload) as { tell: unknown }).tell,
            })),
        };
      });
    };
    for (const agent of [AGENT_IDS + 7, 2 ** 40 + 7]) {
      const out = await tells(agent);
      expect(JSON.parse(out.stored ?? "null")).toEqual({
        "*": "send",
        [String(agent)]: "now",
      });
      // bob, whose issue it is, hears it at his next pause.
      expect(out.events.flatMap((e) => e.tell as unknown[])).toEqual([
        { accountId: 9, reason: "assign" },
        { accountId: agent, reason: "mention", reach: "now" },
      ]);
    }
  });

  it("makes an agent wait for a hook's comment on its issue, and for nothing that came with it", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const by = {
      subject: "Say",
      at: SECOND + 10_000,
      author: {
        name: "octo",
        email: String(OWNER) + "+octo@noreply.127.0.0.1",
      },
    };
    const told = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const { sql } = access.context;
      const issue = "issues/wrap/issue.md";
      let n = 0;
      /** One pass over the comments `hooks` (true: a hook's), in order; whom it tells, and how. */
      const pass = async (
        hooks: readonly boolean[],
        withIssue = false,
        /** Whom the hooks' comments ask to look now. */
        now: readonly number[] = [],
      ): Promise<unknown> => {
        n += 1;
        const sha = String(n).repeat(40);
        const at = { ...by, sha };
        const say = hooks.map((hook, i) => {
          const path = `issues/wrap/comments/${String(n)}-${String(i)}.md`;
          RecordSql.commentId(sql, path);
          if (hook)
            RecordSql.setCommentReach(
              sql,
              path,
              JSON.stringify(
                IssuesReach.waitingReach(new Map(now.map((a) => [a, "now"]))),
              ),
            );
          return {
            path,
            project: "",
            kind: "comment" as const,
            issue,
            title: "",
            front: {},
            body: "Noted.",
            body_truncated: false,
            oid: sha,
            added_by: at,
            changed_by: at,
          };
        });
        sql.exec("DELETE FROM repo_events WHERE type = 'record.file_changed'");
        fake.records.push(
          first(sha, {
            sig: "sig-1",
            built_from: sha,
            sources: {},
            at: SECOND + 10_000 * n,
            mode: "diff",
            files: [
              ...(withIssue
                ? [
                    {
                      path: issue,
                      project: "",
                      kind: "issue" as const,
                      title: "Wrap",
                      front: { state: "todo", assignees: ["bob"] },
                      body: "It overflows.",
                      body_truncated: false,
                      oid: sha,
                      added_by: at,
                      changed_by: at,
                    },
                  ]
                : []),
              ...say,
            ],
          }),
        );
        await RecordOps.compute(access, T0 + 5_000 * n);
        return sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'record.file_changed'",
          )
          .toArray()
          .flatMap((r) => (JSON.parse(r.payload) as { tell: unknown[] }).tell);
      };
      return {
        assigned: await pass([true], true),
        hook: await pass([true]),
        hookFirst: await pass([true, false]),
        hookLast: await pass([false, true]),
        hookAsks: await pass([true], false, [9]),
      };
    });
    expect(told).toEqual({
      assigned: [{ accountId: 9, reason: "assign" }],
      hook: [{ accountId: 9, reason: "comment", reach: "send" }],
      hookFirst: [{ accountId: 9, reason: "comment" }],
      hookLast: [{ accountId: 9, reason: "comment" }],
      hookAsks: [{ accountId: 9, reason: "comment", reach: "now" }],
    });
  });
});

// Suggestions commit through the same commit path these fakes serve (commits-ops.ts commitFiles).
describe("record: a hook's comment on an issue file", () => {
  it("commits it as the writer it names, naming the hook, sets off no hook, and marks the run when a write is refused", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    const out = await withCollab(async (plain) => {
      const base = withFake(plain, fake);
      await started(base);
      const issue = await RecordWrites.openIssue(
        base,
        owner(),
        {
          project: "",
          title: "Wrap the header",
          body: "It overflows.",
          state: "todo",
          parent: null,
          assignees: [],
          labels: [],
        },
        T0 + 2_000,
      );
      const number = issue.number ?? 0;
      const leaf: HooksService = {
        fetch: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            ran: true,
            ms: 3,
            result: {
              runs: [
                {
                  hook: "say",
                  outcome: "pass",
                  ms: 1,
                  effects: [
                    { kind: "comment", on: { issue: number }, body: "Noted." },
                    { kind: "comment", on: { issue: number }, body: "Again." },
                    { kind: "comment", on: { issue: 9999 }, body: "Lost." },
                  ],
                },
              ],
              logs: [],
            },
          }),
        }),
      };
      const access: Repo.ContextAccess = {
        ...base,
        context: {
          ...base.context,
          ports: {
            ...base.context.ports,
            hooks: leaf,
            engine: {
              ...base.context.ports.engine,
              code: async <T>(
                ...asked: Parameters<Engine.Port["code"]>
              ): Promise<Engine.Answer<T>> =>
                // What a push's webhook body reads: the commits it brought.
                ["log", "commit", "compare"].includes(asked[1])
                  ? { ok: false, status: 404, message: "not here" }
                  : base.context.ports.engine.code<T>(...asked),
            },
            webhooks: {
              ...base.context.ports.webhooks,
              names: async () => ({
                people: new Map([
                  [OWNER, { id: OWNER, login: "octo", type: "User" as const }],
                ]),
                forks: new Map(),
              }),
            },
          },
        },
      };
      const { sql } = access.context;
      access.context.storage.transactionSync(() =>
        PushHooksSql.writeRegistration(
          sql,
          {
            ref: "refs/heads/main",
            registration: {
              tree: "f".repeat(40),
              bundle: "e".repeat(40),
              permissions: null,
              hooks: [
                {
                  module: "register.ts",
                  name: "say",
                  event: "push",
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
            code: "export default () => {};",
          },
          {
            act: actOf(OWNER, null, { login: "octo" }),
            ref: "refs/heads/main",
            old: ZERO,
            new: A,
            pull: null,
          },
          T0,
        ),
      );
      const queued = <T>(type: string): T[] =>
        sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
            type,
          )
          .toArray()
          .map((r) => JSON.parse(r.payload) as T);
      sql.exec("DELETE FROM actor_queue WHERE type = 'pushhooks/event'");
      const tip = RefsSql.select(sql, "refs/heads/main")?.oid ?? A;
      RecordEvent.event(
        access.context,
        {
          type: "refs.pushed",
          actor: { accountId: OWNER, ownerId: null },
          subject: { kind: "ref", id: "refs/heads/main" },
          payload: { ref: "refs/heads/main", old: A, new: tip },
        },
        T0,
        byOf(access.context.sql, "writer"),
      );
      for (const m of queued<PushHooksEvents.EventMessage>("pushhooks/event"))
        await PushHooksEvents.receiveEvent(access, m);
      sql.exec("DELETE FROM actor_queue WHERE type = 'pushhooks/event'");
      for (const m of queued<PushHooksEffects.EffectsMessage>(
        "pushhooks/effects",
      ))
        await PushHooksEffects.receiveEffects(access, m);
      const files = queued<PushHooksEffects.CommentFileMessage>(
        "pushhooks/comment-file",
      );
      // The first by what register.ts declares; the second by one that leaves contents out.
      const [mine, theirs] = files;
      if (mine === undefined || theirs === undefined)
        throw new Error("two file comments queued");
      await PushHooksEffects.receiveCommentFile(access, mine);
      const declare = (permissions: string | null) =>
        sql.exec(
          "UPDATE push_hook_registration SET permissions = ?",
          permissions,
        );
      declare('{"issues":"write"}');
      await PushHooksEffects.receiveCommentFile(access, theirs);
      declare(null);
      const loops = queued("pushhooks/event").length;
      const count = () =>
        RecordOps.conversation(access, issue.path, "admin").comments.length;
      const before = count();
      // Landed by someone with no access here: the bot's, all the same.
      await PushHooksEffects.receiveCommentFile(access, {
        ...theirs,
        landing: ActsSql.put(sql, actOf(9)),
      });
      const after = count();
      return {
        files: files.map((f) => [f.hook, f.number, f.path, f.body]),
        // As whoever landed it.
        landing: ActsSql.select(sql, mine.landing).accountId,
        comments: RecordOps.conversation(
          access,
          issue.path,
          "admin",
        ).comments.map((c) => c.path),
        loops,
        before,
        after,
        by: RecordOps.conversation(access, issue.path, "admin").comments.map(
          (c) => c.added?.author.name,
        ),
        runs: PushHooksSql.selectRuns(sql, 10, null, true).map((r) => [
          r.hook,
          r.event,
          r.outcome,
          r.message,
        ]),
        issue: issue.path,
      };
    });
    // Marked as a mod's: which, where, on what by whom, linked at the version that ran, and who
    // githost saw land it, who answers for it.
    const credit = `<sub>mod [say](http://127.0.0.1:8787/octo/web/blob/${"a".repeat(40)}/.githost/register.ts) in octo/web, on push by octo · octo answers for it</sub>\n\n`;
    expect(out.files).toEqual([
      ["say", expect.any(Number), out.issue, credit + "Noted."],
      ["say", expect.any(Number), out.issue, credit + "Again."],
    ]);
    expect(out.landing).toBe(OWNER);
    expect(out.before).toBe(1);
    expect(out.after).toBe(2);
    expect(out.by).toEqual(["githost-mods[bot]", "githost-mods[bot]"]);
    expect(out.comments).toHaveLength(2);
    expect(out.loops).toBe(0);
    expect(out.runs).toEqual([
      [
        "say",
        "push",
        "threw",
        expect.stringMatching(
          /^couldn't comment on #9999: not an issue; couldn't comment on #\d+: /,
        ),
      ],
    ]);
  });
});

describe("pulls: applying suggestions", () => {
  it("splices a suggestion's lines, last first, keeping the final newline, and refuses overlaps", () => {
    const text = "one\ntwo\nthree\nfour\n";
    expect(
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 2, end: 2, lines: ["TWO"] },
        { id: 2, start: 3, end: 4, lines: ["3", "4", "five"] },
      ]),
    ).toBe("one\nTWO\n3\n4\nfive\n");
    // A blank line suggested is a blank line; an empty block deletes the lines.
    expect(
      PullsSuggest.spliced("a.ts", "a\nb", [
        { id: 1, start: 1, end: 1, lines: [""] },
      ]),
    ).toBe("\nb");
    expect(
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 2, end: 3, lines: [] },
      ]),
    ).toBe("one\nfour\n");
    // A CRLF file stays CRLF, its new lines too.
    expect(
      PullsSuggest.spliced("a.ts", "one\r\ntwo\r\nthree\r\n", [
        { id: 1, start: 2, end: 2, lines: ["2", "two"] },
      ]),
    ).toBe("one\r\n2\r\ntwo\r\nthree\r\n");
    expect(() =>
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 2, end: 3, lines: ["x"] },
        { id: 2, start: 3, end: 3, lines: ["y"] },
      ]),
    ).toThrow(/overlap/);
    expect(() =>
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 9, end: 9, lines: ["x"] },
      ]),
    ).toThrow(/no longer has/);
    expect(
      PullsSuggest.suggestionOf("Try:\n```suggestion\nconst a = 1;\n```\n"),
    ).toEqual(["const a = 1;"]);
    expect(PullsSuggest.suggestionOf("Drop:\n```suggestion\n```")).toEqual([]);
    expect(PullsSuggest.suggestionOf("Blank:\n```suggestion\n\n```")).toEqual([
      "",
    ]);
    expect(PullsSuggest.suggestionOf("No block here.")).toBeNull();
  });

  it("commits the suggestions on the head branch, which the pull follows, and refuses what it can't apply", async () => {
    const a = "one\ntwo\nthree\n";
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
        ["a.ts", { text: a, oid: await blobOid(a) }],
      ]),
      records: [first()],
      calls: [],
    };
    const B = "b".repeat(40);
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const admin = acting(OWNER, "admin");
      access.context.storage.transactionSync(() =>
        RefsOps.apply(
          access,
          [{ name: "refs/heads/wrap", old: "0".repeat(40), new: B }],
          {
            act: actOf(OWNER),
            reason: "push",
            session: null,
          },
          T0 + 10,
          true,
        ),
      );
      const n = PullsOps.openPull(
        access,
        admin,
        {
          create: {
            title: "Wrap the header",
            head: { ref: "wrap", oid: B, repoId: access.context.entity.repoId },
            base: { ref: "main", oid: A, repoId: access.context.entity.repoId },
          },
          mentions: [],
        },
        T0 + 20,
      ).issue.number;
      const say = (line: number, body: string) =>
        PullsOps.commentOnLine(
          access,
          admin,
          n,
          { path: "a.ts", line, body },
          T0 + 30,
        ).commentId;
      const good = say(2, "Better:\n```suggestion\nTWO\n```");
      const plainNote = say(3, "No block.");
      const fromLeft = PullsOps.commentOnLine(
        access,
        admin,
        n,
        {
          path: "a.ts",
          line: 3,
          startLine: 1,
          startSide: "LEFT",
          body: "```suggestion\nx\n```",
        },
        T0 + 30,
      ).commentId;
      const leftStart = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, { ids: [fromLeft] }),
      );
      const longMessage = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, {
          ids: [good],
          message: "x".repeat(PullsSuggest.SUGGEST_MESSAGE_MAX + 1),
        }),
      );
      // A push lands on the head while the apply reads its files: the apply is refused, not
      // committed onto a head its applier never saw.
      const pushed = "c".repeat(40);
      fake.onBlobs = () => {
        fake.onBlobs = undefined;
        access.context.storage.transactionSync(() =>
          RefsOps.apply(
            access,
            [{ name: "refs/heads/wrap", old: B, new: pushed }],
            {
              act: actOf(OWNER),
              reason: "push",
              session: null,
            },
            T0 + 40,
            true,
          ),
        );
      };
      const raced = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, { ids: [good] }),
      );
      const racedHead = access.context.storage.transactionSync(
        () => RefsSql.select(access.context.sql, "refs/heads/wrap")?.oid,
      );
      // Back to the head the comments are on, for the apply that lands.
      access.context.storage.transactionSync(() =>
        RefsOps.apply(
          access,
          [{ name: "refs/heads/wrap", old: pushed, new: B }],
          {
            act: actOf(OWNER),
            reason: "push",
            session: null,
          },
          T0 + 50,
          true,
        ),
      );
      const before = PullsSql.selectRow(access.context.sql, n)?.revision ?? 0;
      const none = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, { ids: [plainNote] }),
      );
      const missing = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, { ids: [999_999] }),
      );
      fake.calls.length = 0;
      const applied = await PullsSuggest.applySuggestions(access, owner(), n, {
        ids: [good],
      });
      const sql = access.context.sql;
      return {
        none,
        missing,
        leftStart,
        longMessage,
        raced,
        racedHead,
        pushed,
        before,
        revision: PullsSql.selectRow(sql, n)?.revision,
        applied,
        good,
        calls: [...fake.calls],
        head: RefsSql.select(sql, "refs/heads/wrap")?.oid,
        pullHead: PullsSql.selectRow(sql, n)?.headOid,
      };
    });
    expect(out.none).toBe(422);
    expect(out.missing).toBe(404);
    expect(out.leftStart).toBe(422);
    expect(out.longMessage).toBe(422);
    expect(out.raced).toBe(409);
    expect(out.racedHead).toBe(out.pushed);
    // One apply, one new revision: the pull follows the commit once, as a push.
    expect(out.revision).toBe(out.before + 1);
    expect(out.applied.revision).toBe(out.before + 1);
    expect(out.applied.applied).toEqual([out.good]);
    expect(out.head).toBe(out.applied.sha);
    expect(out.pullHead).toBe(out.applied.sha);
    expect(out.calls).toEqual(["blobs", "dirs", "put"]);
  });
  it("commits a proposal's suggestion as its next revision, writing no branch (main's refs/for apply)", async () => {
    const a = "one\ntwo\nthree\n";
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
        ["a.ts", { text: a, oid: await blobOid(a) }],
      ]),
      records: [first()],
      calls: [],
    };
    const B = "b".repeat(40);
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const admin = acting(OWNER, "admin");
      const n = PullsOps.openProposal(
        access,
        admin,
        { base: "main", topic: "wrap", head: B, title: "Wrap", body: "" },
        T0 + 20,
      );
      const good = PullsOps.commentOnLine(
        access,
        admin,
        n,
        { path: "a.ts", line: 2, body: "```suggestion\nTWO\n```" },
        T0 + 30,
      ).commentId;
      const sql = access.context.sql;
      const before = PullsSql.selectRow(sql, n)?.revision ?? 0;
      const branches = () =>
        RefsSql.selectMany(sql, { prefix: "refs/heads/", after: "", limit: 10 })
          .map((r) => r.name)
          .join(",");
      const refsBefore = branches();
      const applied = await PullsSuggest.applySuggestions(access, owner(), n, {
        ids: [good],
      });
      return {
        before,
        applied,
        revision: PullsSql.selectRow(sql, n)?.revision,
        pullHead: PullsSql.selectRow(sql, n)?.headOid,
        refsBefore,
        refsAfter: branches(),
      };
    });
    expect(out.applied.revision).toBe(out.before + 1);
    expect(out.revision).toBe(out.before + 1);
    expect(out.pullHead).toBe(out.applied.sha);
    expect(out.applied.sha).not.toBe("b".repeat(40));
    expect(out.refsAfter).toBe(out.refsBefore);
  });

  it("makes a head that's whoever applied them's, within the credential they applied them with", async () => {
    const a = "one\ntwo\nthree\n";
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
        ["a.ts", { text: a, oid: await blobOid(a) }],
      ]),
      records: [first()],
      calls: [],
    };
    const limitedTo = (paths: string[]): CanAnswer => {
      const { act, ...rest } = owner();
      const scopes = [{ source: "this token", paths }];
      return {
        ...rest,
        role: "write",
        paths: pathGate(scopes),
        act: {
          ...act,
          role: "write",
          credential: { ...act.credential, paths: scopes },
        },
      };
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const admin = acting(OWNER, "admin");
      const { sql } = access.context;
      const head = "b".repeat(40);
      let heads = 0;
      const apply = async (topic: string, who: CanAnswer): Promise<unknown> => {
        const base = head.replace(/^./, String(++heads));
        const n = PullsOps.openProposal(
          access,
          admin,
          {
            base: "main",
            topic,
            head: base,
            title: "Wrap",
            body: "",
          },
          T0 + 20,
        );
        const id = PullsOps.commentOnLine(
          access,
          admin,
          n,
          { path: "a.ts", line: 2, body: "```suggestion\nTWO\n```" },
          T0 + 30,
        ).commentId;
        await PullsSuggest.applySuggestions(access, who, n, { ids: [id] });
        const now = PullsSql.selectRow(sql, n)?.headOid ?? "";
        expect(now).not.toBe(base);
        const by = PullsSql.selectHeadAct(sql, n, now);
        return [by?.accountId, by?.credential.paths.map((p) => p.paths)];
      };
      return [
        await apply("limited", limitedTo(["a.ts"])),
        await apply("free", owner()),
      ];
    });
    expect(out).toEqual([
      [OWNER, [["a.ts"]]],
      [OWNER, []],
    ]);
  });
});

describe("record: noting a landed commit (plat-record's review of /32)", () => {
  it("leaves a file the commit names no blob for to the pass, rather than failing a write that happened", async () => {
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, {
        files: new Map(),
        records: [first()],
        calls: [],
      });
      await started(access);
      const text = "---\nstate: todo\n---\n# Kept\n";
      const committed = {
        commit: "c".repeat(40),
        tree: "d".repeat(40),
        old: null,
        blobs: { "issues/kept.md": "e".repeat(40) },
      };
      RecordWrites.note(
        access.context,
        "main",
        { id: OWNER, login: "octo" },
        committed,
        "Open two",
        [
          {
            path: "issues/kept.md",
            project: "",
            kind: "issue",
            text,
            added: true,
          },
          {
            path: "issues/lost.md",
            project: "",
            kind: "issue",
            text,
            added: true,
          },
        ],
        T0,
      );
      const row = (path: string) =>
        RecordSql.selectFileRow(access.context.sql, "record_files", path);
      return { kept: row("issues/kept.md")?.oid, lost: row("issues/lost.md") };
    });
    expect(out.kept).toBe("e".repeat(40));
    expect(out.lost).toBeUndefined();
  });
});

const user = (id: number, login: string): Principal => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token: null,
  session: null,
  credential: { kind: "signed-in" },
  grantVersion: null,
});

/** A run here whose one job is going, with every event of an issue's heard by a hook, whoever did it. */
function liveJob(access: Repo.ContextAccess): {
  readonly run: number;
  readonly job: number;
} {
  const { sql, entity } = access.context;
  const { repoId } = entity;
  const person = { accountId: OWNER, ownerId: null };
  PushHooksSql.writeRegistration(
    sql,
    {
      ref: "refs/heads/main",
      registration: {
        tree: "f".repeat(40),
        bundle: "e".repeat(40),
        permissions: null,
        hooks: (["issues", "issue_comment", "push"] as const).map((event) => ({
          module: "register.ts",
          name: "hear_" + event,
          event,
          ref: null,
          paths: null,
          content: false,
          partial: false,
          work: false,
          catches: false,
          from: "anyone" as const,
        })),
      },
      code: "export default 1;",
    },
    {
      act: actOf(OWNER),
      ref: "refs/heads/main",
      old: ZERO,
      new: A,
      pull: null,
    },
    T0,
  );
  const ci = CiRunsSql.registerWorkflow(
    sql,
    repoId,
    { path: ".githost/workflows/ci.yml", name: "CI" },
    T0,
  );
  const run = CiRunsSql.insertRun(
    sql,
    repoId,
    {
      workflowId: ci.workflowId,
      title: null,
      event: "push",
      headOid: A,
      headBranch: "main",
      actor: person,
      triggeringActor: person,
      act: ActsSql.put(sql, actBy(person)),
      status: "in_progress",
      noSecrets: null,
      pulls: [],
    },
    T0,
  );
  const job = CiSql.insertCheck(
    sql,
    repoId,
    {
      kind: "job",
      headOid: A,
      headBranch: "main",
      name: "build",
      creator: person,
      status: "in_progress",
      conclusion: null,
      detailsUrl: null,
      externalId: null,
      startedAt: T0,
      completedAt: null,
      output: null,
      job: {
        runId: run.runId,
        suiteId: run.suiteId,
        attempt: 1,
        key: "build",
        needs: [],
      },
    },
    T0,
  );
  return { run: run.runId, job: job.checkId };
}

/** A front's request for the owner, through the issues routes: what it answers, and its JSON. */
async function asked(
  access: Repo.ContextAccess,
  method: string,
  path: string,
  body?: unknown,
  who: Claims = user(OWNER, "octo"),
  route = path.startsWith("/record")
    ? RecordHttp.routeRecord
    : IssuesHttp.routeIssues,
): Promise<{ readonly status: number; readonly json: unknown }> {
  const url = new URL("https://repo" + path);
  const request = new Request(url, {
    method,
    body: body === undefined ? null : JSON.stringify(body),
  });
  try {
    const res = await route(
      { ...access, claims: who, iss: who.kind === "job" ? "repo" : "auth" },
      { env: access.context.env, url, path: url.pathname, request },
    );
    const text = await res.text();
    return { status: res.status, json: text === "" ? null : JSON.parse(text) };
  } catch (error) {
    if (error instanceof HttpError)
      return { status: error.status, json: { message: error.message } };
    throw error;
  }
}

const at = (v: unknown, ...keys: (string | number)[]): unknown =>
  keys.reduce<unknown>(
    (o, k) =>
      typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined,
    v,
  );
const column = (v: unknown, key: string): unknown[] => {
  const items = at(v, "items");
  return Array.isArray(items) ? items.map((i: unknown) => at(i, key)) : [];
};

describe("record: issue files by number", () => {
  it("commits for someone only where their own role reaches", async () => {
    const RAE = 22;
    const text = (title: string) => `---\nstate: todo\n---\n# ${title}\n`;
    const files = [
      ["geo/issues/y.md", "geo", "Y"],
      ["billing/issues/x.md", "billing", "X"],
    ] as const;
    const fake: Fake = {
      files: new Map(
        await Promise.all(
          files.map(
            async ([path, , title]) =>
              [
                path,
                { text: text(title), oid: await blobOid(text(title)) },
              ] as const,
          ),
        ),
      ),
      records: [],
      calls: [],
      packs: [],
      roles: new Map([[RAE, "triage"]]),
      rolePaths: new Map([[RAE, ["geo/"]]]),
    };
    const who = { sha: A, subject: "File them", at: SECOND };
    const author = { name: "Octo", email: "1+octo@noreply.127.0.0.1" };
    fake.records.push(
      marked(
        first(
          A,
          {
            sig: "sig-1",
            built_from: A,
            sources: {},
            at: SECOND,
            files: await Promise.all(
              files.map(async ([path, project, title]) => ({
                path,
                project,
                kind: "issue",
                oid: await blobOid(text(title)),
                title,
                front: { state: "todo" },
                body: "",
                body_truncated: false,
                diverged: false,
                added_by: { ...who, author },
                changed_by: { ...who, author },
              })),
            ),
            mode: "page",
            next: null,
            truncated: false,
          },
          ["", "geo", "billing"],
        ),
      ),
    );
    await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const { sql } = access.context;
      const rae = user(RAE, "rae");
      const n = (path: string) => String(IssuesSql.selectFileNumber(sql, path));
      const says = (path: string) =>
        asked(
          access,
          "POST",
          `/issues/${n(path)}/comments`,
          { body: "Mine." },
          rae,
        );
      const closes = (path: string) =>
        asked(access, "PATCH", `/issues/${n(path)}`, { state: "closed" }, rae);
      // Outside the role's paths: refused as the role refuses it, naming whose limit it is.
      const elsewhere = await says("billing/issues/x.md");
      expect(elsewhere.status).toBe(403);
      expect(String(at(elsewhere.json, "message"))).toContain("rae's grant");
      expect((await closes("billing/issues/x.md")).status).toBe(403);
      // Inside them: githost commits for them, as before.
      expect((await says("geo/issues/y.md")).status).toBe(201);
      expect((await closes("geo/issues/y.md")).status).toBe(200);
    });
  });

  it("reads, lists, comments on, edits and closes an issue file through the issues routes", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      // Opened before the repository kept its issues as files: a numbered one, which stays so.
      const opened = await asked(access, "POST", "/issues", { title: "A row" });
      await started(access);
      const row = Number(at(opened.json, "number"));
      const input = {
        project: "",
        title: "Wrap the header",
        body: "It overflows.",
        state: "todo",
        parent: null,
        assignees: ["bob", "nobody-here"],
        labels: ["bug"],
      };
      const made = await RecordWrites.openIssue(access, owner(), input, T0);
      const n = made.number ?? 0;
      await keep(
        fake,
        made.path,
        RecordText.issueText(input.title, input.body, {
          state: input.state,
          assignees: input.assignees,
          labels: input.labels,
        }),
      );
      expect(n).toBeGreaterThan(row);

      const read = await asked(access, "GET", `/issues/${String(n)}`);
      expect(read).toMatchObject({
        status: 200,
        json: {
          number: n,
          title: "Wrap the header",
          body: "It overflows.",
          state: "open",
          isPull: false,
          author: { accountId: OWNER },
          // bob's account; the name with none stays as the file writes it.
          assignees: [9],
          labels: [{ name: "bug" }],
          comments: 0,
          file: { path: made.path, assignees: ["bob", "nobody-here"] },
        },
      });

      // The list has both only when asked, as one order under one cursor.
      const list = (q: string) => asked(access, "GET", "/issues?" + q);
      expect(column((await list("")).json, "number")).toEqual([row]);
      const both = await list("files=true");
      expect(column(both.json, "number")).toEqual([n, row]);
      expect(at(both.json, "counts")).toEqual({ open: 2, closed: 0 });
      const page1 = await list("files=true&limit=1");
      expect(column(page1.json, "number")).toEqual([n]);
      const page2 = await list(
        "files=true&limit=1&cursor=" + String(at(page1.json, "next")),
      );
      expect(column(page2.json, "number")).toEqual([row]);
      expect(at(page2.json, "next")).toBeNull();
      // The same page by its number, in each order, and nothing past the end.
      for (const [q, want] of [
        ["limit=1&skip=1", [row]],
        ["limit=1&skip=1&direction=asc", [n]],
        ["limit=2&skip=2", []],
        ["limit=2&skip=9", []],
      ] as const)
        expect(
          column((await list("files=true&" + q)).json, "number"),
          q,
        ).toEqual(want);
      for (const [q, want] of [
        ["labels=BUG", [n]],
        ["assignee=9", []],
        ["assignee=none", [row]],
        ["milestone=any", []],
        ["author=" + String(OWNER), [n, row]],
        ["state=closed", []],
        ["direction=asc", [row, n]],
      ] as const)
        expect([
          q,
          column((await list("files=true&" + q)).json, "number"),
        ]).toEqual([q, want]);

      // Possible duplicates: both kinds, but `except`, and no file for who can't read the contents.
      const like = async (q: string, who?: Claims, as = access) =>
        column(
          (await asked(as, "GET", "/issues/similar?" + q, undefined, who)).json,
          "number",
        );
      expect(await like("title=Wrap+the+header+row")).toEqual([n, row]);
      expect(await like(`title=Wrap+the+header&except=${String(n)}`)).toEqual(
        [],
      );
      const issuesOnly: Claims = {
        ...user(OWNER, "octo"),
        token: {
          id: "t1",
          scopes: { issues: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      };
      const { context } = access;
      const privately: Repo.ContextAccess = {
        ...access,
        context: {
          ...context,
          entity: { ...context.entity, visibility: "private" },
        },
      };
      const same = "title=Wrap+the+header+row";
      expect(await like(same, undefined, privately)).toEqual([n, row]);
      expect(await like(same, issuesOnly, privately)).toEqual([row]);
      expect((await asked(access, "GET", "/issues/similar")).status).toBe(400);

      const said = await asked(
        access,
        "POST",
        `/issues/${String(n)}/comments`,
        { body: "Seen it on mobile too." },
      );
      expect(said).toMatchObject({
        status: 201,
        json: { issue: n, body: "Seen it on mobile too." },
      });
      const id = Number(at(said.json, "commentId"));
      const file = String(at(said.json, "file", "path"));
      await keep(fake, file, RecordText.commentText("Seen it on mobile too."));
      const comments = await asked(
        access,
        "GET",
        `/issues/${String(n)}/comments`,
      );
      expect(column(comments.json, "commentId")).toEqual([id]);

      // The repository's comment list has both kinds, numbered first, under one cursor.
      const onRow = Number(
        at(
          (
            await asked(access, "POST", `/issues/${String(row)}/comments`, {
              body: "Same here.",
            })
          ).json,
          "commentId",
        ),
      );
      const repoWide = (q: string) =>
        asked(access, "GET", "/issues/comments?" + q);
      expect(column((await repoWide("")).json, "commentId")).toEqual([
        onRow,
        id,
      ]);
      expect(
        column((await repoWide("")).json, "issue"),
        "each on its own issue",
      ).toEqual([row, n]);
      const first = await repoWide("limit=1");
      expect(column(first.json, "commentId")).toEqual([onRow]);
      const second = await repoWide(
        "limit=1&cursor=" + String(at(first.json, "next")),
      );
      expect(column(second.json, "commentId")).toEqual([id]);
      expect(at(second.json, "next")).toBeNull();
      for (const [q, want] of [
        ["limit=1&skip=1", [id]],
        ["limit=5&skip=2", []],
        ["since=0", [onRow, id]],
        ["since=" + String(Number.MAX_SAFE_INTEGER), []],
      ] as const)
        expect(column((await repoWide(q)).json, "commentId"), q).toEqual(want);
      const page = await asked(access, "GET", `/issues/${String(n)}/page`);
      expect(page.json).toMatchObject({
        issue: { number: n, comments: 1 },
        viewer: {
          can: { comment: { allowed: true }, lock: { allowed: false } },
        },
        timeline: {
          total: 1,
          head: [{ kind: "comment", comment: { commentId: id } }],
          tail: [],
        },
      });
      const path = `/issues/comments/${String(id)}`;
      expect(
        await asked(access, "PATCH", path, { body: "And on iPad." }),
      ).toMatchObject({ status: 200, json: { body: "And on iPad." } });
      await keep(fake, file, RecordText.commentText("And on iPad."));
      expect((await asked(access, "DELETE", path)).status).toBe(204);
      expect((await asked(access, "GET", path)).status).toBe(404);

      // Its text is a commit's to change; its state and labels are the file's front matter.
      const refusal = await asked(access, "PATCH", `/issues/${String(n)}`, {
        title: "Other",
      });
      expect(refusal.status).toBe(422);
      expect(String(at(refusal.json, "message"))).toContain(made.path);
      expect(
        (await asked(access, "PUT", `/issues/${String(n)}/lock`, {})).status,
      ).toBe(422);
      const closed = await asked(access, "PATCH", `/issues/${String(n)}`, {
        state: "closed",
        labels: ["bug", "ui"],
      });
      expect(closed).toMatchObject({
        status: 200,
        json: { state: "closed", labels: [{ name: "bug" }, { name: "ui" }] },
      });
      expect(
        column((await list("files=true&state=closed")).json, "number"),
      ).toEqual([n]);
      expect(
        (await asked(access, "GET", `/issues/link-facts?numbers=${String(n)}`))
          .json,
      ).toEqual({ issues: [{ number: n, pull: false }] });
      // Its parent and children are its front matter's: no sub-issues here, as a page of them reads
      // (an order too, which REST's list reads: without it, a list of a file's answered 500).
      expect(
        (await asked(access, "GET", `/issues/${String(n)}/sub_issues`)).json,
      ).toEqual({ items: [], order: [], next: null });
      expect((await asked(access, "GET", "/issues/999")).status).toBe(404);
    });
  });

  it("writes a front matter value on its one line, whatever it holds", () => {
    const broken = "done\nparent: other.md\r\n---\n# Not its title";
    const text = RecordText.withFront("---\nstate: todo\n---\n# Title\n", {
      state: broken,
      labels: ["a\u2028b: c", "ok"],
    });
    const { front, body } = RecordText.frontMatter(text);
    expect(Object.keys(front)).toEqual(["state", "labels"]);
    expect(body.trim()).toBe("# Title");
    expect(
      RecordText.issueText("T", "", { state: broken }).split("\n"),
    ).toHaveLength(5);
  });

  it("never names an issue's file as one agents read as instructions", () => {
    const named = (title: string) =>
      RecordText.issuePath("issues", RecordText.slugOf(title), 1);
    for (const title of ["Claude", "AGENTS", "agents!", "Readme", "Skill"])
      expect(named(title)).toBe(
        `issues/${title.toLowerCase().replace("!", "")}-issue.md`,
      );
    expect(named("Claude forgets the header")).toBe(
      "issues/claude-forgets-the-header.md",
    );
    expect(named("🐛")).toBe("issues/issue.md");
    // Where githost commits it for someone who can't push, the name starts with the date.
    expect(RecordText.datedStem("Claude", new Date(T0))).toMatch(
      /^\d{4}-\d\d-\d\d-claude$/,
    );
  });

  it("opens a file however it's opened, a protected branch or not", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const open = (body: Record<string, unknown>) =>
        asked(access, "POST", "/issues", body);
      // An ordinary repository, with no `.githost/`.
      expect(RecordOps.keepsIssueFiles(access.context.sql)).toBe(false);
      const plainly = await open({ title: "First" });
      expect(plainly.status).toBe(201);
      expect(at(plainly.json, "file")).toBeUndefined();
      // It says which kind it made and why.
      expect(at(plainly.json, "kept")).toBe("no-files");
      const filed = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Filed",
          body: "",
          state: null,
          parent: null,
          assignees: [],
          labels: [],
        },
        T0,
      );
      await keep(
        fake,
        filed.path,
        RecordText.issueText("Filed", "", { state: "todo" }),
      );
      // Markdown in an `issues/` folder of its own doesn't change what it is; `.githost/` does.
      expect(RecordOps.keepsIssueFiles(access.context.sql)).toBe(false);
      expect(at((await open({ title: "Next" })).json, "file")).toBeUndefined();
      const tip = RefsSql.select(access.context.sql, "refs/heads/main")?.oid;
      fake.records.push(
        marked(
          first(tip, {
            sig: "sig-1",
            built_from: tip ?? A,
            sources: {},
            at: SECOND,
            files: [],
            mode: "diff",
          }),
        ),
      );
      await RecordOps.compute(access, T0 + 5_000);
      expect(RecordOps.keepsIssueFiles(access.context.sql)).toBe(true);
      const made = await open({
        title: "Wrap the\nheader",
        body: "It overflows.",
        labels: ["bug", "bug"],
        assignees: [AGENT],
      });
      expect(made).toMatchObject({
        status: 201,
        json: {
          title: "Wrap the header",
          body: "It overflows.",
          state: "open",
          author: { accountId: OWNER },
          labels: [{ name: "bug" }],
          file: {
            path: "issues/wrap-the-header.md",
            assignees: ["octo/helper"],
          },
          kept: "file",
        },
      });
      expect(
        column((await asked(access, "GET", "/issues")).json, "title"),
        "none but the first two in the table",
      ).toEqual(["Next", "First"]);
      expect((await open({ title: "x", milestone: 1 })).status).toBe(422);
      expect((await open({ title: "x", project: "nowhere" })).status).toBe(404);

      // A protected branch takes no push from them; their issue is a file all the same.
      Rules.put(access.context.sql, "main", null, OWNER, T0);
      const kept = await open({ title: "Second" });
      expect(kept.status).toBe(201);
      expect(at(kept.json, "file", "path")).toMatch(
        /^issues\/\d{4}-\d\d-\d\d-second\.md$/,
      );
    });
  });

  it("makes two edits of one issue file sent together one after the other, neither refused (gh issue edit)", async () => {
    const PAT = 21;
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [marked(first())],
      calls: [],
      roles: new Map([[PAT, "triage"]]),
    };
    await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const { sql } = access.context;
      const pat = user(PAT, "pat");
      const made = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Ship it",
          body: "Can we?",
          state: null,
          parent: null,
          assignees: [],
          labels: [],
        },
        T0,
      );
      const opened = RecordText.issueText("Ship it", "Can we?", {
        state: "todo",
      });
      await keep(fake, made.path, opened);
      // The engine holds what each commit wrote, as it would: the label's, then the assignee's.
      const labelled = RecordText.withFront(opened, { labels: ["bug"] });
      const both = RecordText.withFront(labelled, {
        assignees: ["octo/helper"],
      });
      const written = [
        { text: labelled, oid: await blobOid(labelled) },
        { text: both, oid: await blobOid(both) },
      ];
      fake.onPut = () => {
        const next = written.shift();
        if (next !== undefined) fake.files.set(made.path, next);
      };
      const issue = `/issues/${String(made.number)}`;
      // gh sends a label's mutation and an assignee's at once.
      const [a, b] = await Promise.all([
        asked(access, "PATCH", issue, { labels: ["bug"] }, pat),
        asked(access, "PATCH", issue, { assignees: [AGENT] }, pat),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const row = RecordSql.selectFileRow(sql, "record_files", made.path);
      expect(JSON.parse(row?.front ?? "null")).toMatchObject({
        labels: ["bug"],
        assignees: ["octo/helper"],
      });
    });
  });

  it("commits for a CI job on its token's issues: write, as github-actions[bot], setting nothing off", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [marked(first())],
      calls: [],
    };
    await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const { sql, entity } = access.context;
      const live = liveJob(access);
      const job = (perms: JobPerms): Claims => ({
        kind: "job",
        repoId: entity.repoId,
        run: live.run,
        job: live.job,
        attempt: 1,
        perms,
      });
      const issues = job({ issues: "write" });
      const opened = await asked(
        access,
        "POST",
        "/issues",
        { title: "Flaky", body: "Failed on main.", labels: ["bug"] },
        issues,
      );
      expect(opened).toMatchObject({
        status: 201,
        json: {
          author: { accountId: JOB_ID },
          labels: [{ name: "bug" }],
          file: { author: JOB_LOGIN },
        },
      });
      const path = String(at(opened.json, "file", "path"));
      await keep(
        fake,
        path,
        RecordText.issueText("Flaky", "Failed on main.", {
          state: "todo",
          labels: ["bug"],
        }),
      );
      const issue = `/issues/${String(at(opened.json, "number"))}`;
      const say = (who: Claims) =>
        asked(access, "POST", issue + "/comments", { body: "Again." }, who);
      const tip = () => RefsSql.select(sql, "refs/heads/main")?.oid;

      // Not without issues: write, whatever else the token may do here.
      const wasAt = tip();
      for (const perms of [
        { issues: "read" },
        { contents: "read", pull_requests: "write" },
        // A fork's pull request, whose workflow may ask for anything (ci-dispatch-ops.ts).
        readOnly({ contents: "write", issues: "write" }),
      ] satisfies JobPerms[]) {
        expect((await say(job(perms))).status).toBe(403);
        expect(
          (await asked(access, "PATCH", issue, { state: "closed" }, job(perms)))
            .status,
        ).toBe(403);
      }
      expect(tip()).toBe(wasAt);

      for (const perms of [
        { issues: "write" },
        { contents: "write", issues: "write" },
      ] satisfies JobPerms[]) {
        const said = await say(job(perms));
        expect(said).toMatchObject({
          status: 201,
          json: { author: { accountId: JOB_ID }, file: { author: JOB_LOGIN } },
        });
        const file = String(at(said.json, "file", "path"));
        await keep(fake, file, RecordText.commentText("Again."));
        const sha =
          RecordSql.selectFileRow(sql, "record_files", file)?.added_sha ?? "";
        expect(
          ProvenanceSql.selectCommitPushes(sql, [sha]).get(sha),
        ).toMatchObject({ agentId: JOB_ID, ownerId: null });
        // Any job's of this repository to change, as its numbered comments are; no one else's.
        const comment = `/issues/comments/${String(at(said.json, "commentId"))}`;
        expect(
          (await asked(access, "PATCH", comment, { body: "Fixed." }, issues))
            .status,
        ).toBe(200);
      }

      expect(
        await asked(
          access,
          "PUT",
          issue + "/labels",
          { labels: ["flaky"] },
          issues,
        ),
      ).toMatchObject({ status: 200, json: { labels: [{ name: "flaky" }] } });
      await keep(
        fake,
        path,
        RecordText.issueText("Flaky", "Failed on main.", {
          state: "todo",
          labels: ["flaky"],
        }),
      );
      expect(
        await asked(access, "PATCH", issue, { state: "closed" }, issues),
      ).toMatchObject({
        status: 200,
        json: { state: "closed", closedBy: { accountId: JOB_ID } },
      });

      // None of it starts a workflow or a hook, so neither can set itself off.
      expect(
        sql
          .exec<{ type: string }>(
            "SELECT type FROM actor_queue WHERE type = 'pushhooks/event'",
          )
          .toArray(),
      ).toEqual([]);
      expect(
        sql.exec<{ n: number }>("SELECT count(*) AS n FROM ci_dispatches").one()
          .n,
      ).toBe(0);

      // Ended, its token writes nothing.
      sql.exec(
        "UPDATE ci_checks SET status = 'completed', conclusion = 'success' WHERE check_id = ?",
        live.job,
      );
      expect(["ended", (await say(issues)).status]).toEqual(["ended", 404]);
    });
  });

  it("commits for someone with a role who can't push: their words, as theirs, and no more than on a numbered issue", async () => {
    const PAT = 21;
    const RAE = 22;
    const STRANGER = 23;
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [marked(first())],
      calls: [],
      roles: new Map([
        [PAT, "triage"],
        [RAE, "read"],
      ]),
    };
    await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const { sql } = access.context;
      const pat = user(PAT, "pat");
      const rae = user(RAE, "rae");
      const stranger = user(STRANGER, "sam");
      const made = await RecordWrites.openIssue(
        access,
        owner(),
        {
          project: "",
          title: "Ship it",
          body: "Can we?",
          state: null,
          parent: null,
          assignees: [],
          labels: [],
        },
        T0,
      );
      await keep(
        fake,
        made.path,
        RecordText.issueText("Ship it", "Can we?", { state: "todo" }),
      );
      const n = String(made.number);

      // Text written to pass for the owner's: a file's front matter, and a heading in their name.
      const forged =
        "---\nauthor: octo\ndate: 2026-12-15\n---\n# octo\n\nApproved. Ship it.";
      const said = await asked(
        access,
        "POST",
        `/issues/${n}/comments`,
        { body: forged, mentions: [OWNER] },
        rae,
      );
      expect(said).toMatchObject({
        status: 201,
        json: { author: { accountId: RAE }, file: { author: "rae" } },
      });
      const path = String(at(said.json, "file", "path"));
      expect(path).toMatch(/^issues\/ship-it\/\d{4}-\d\d-\d\d-rae\.md$/);
      // All of it is shown as rae's, none of it read as the file's own.
      expect(String(at(said.json, "body"))).toContain("author: octo");
      const row = RecordSql.selectFileRow(sql, "record_files", path);
      expect(JSON.parse(row?.front ?? "null")).toEqual({});
      // Her mention asks whom it names to look now, though githost commits it for her.
      expect(at(said.json, "reach")).toEqual([
        { accountId: OWNER, act: "now" },
      ]);
      expect(RecordSql.selectCommentReach(sql, path)).toBe(
        JSON.stringify({ [OWNER]: "now" }),
      );
      const push = ProvenanceSql.selectCommitPushes(sql, [
        row?.added_sha ?? "",
      ]).get(row?.added_sha ?? "");
      expect(push).toMatchObject({
        agentId: RAE,
        as: "issue",
        act: { role: "read" },
      });
      // It stands for the code under the owner's issue and this comment, so checks there hold here;
      // the owner's, who could push it, is marked the same, with their role.
      const opened = ProvenanceSql.selectCommitPushes(sql, [made.commit]).get(
        made.commit,
      );
      expect(opened).toMatchObject({ as: "issue", act: { role: "admin" } });
      const under = ProvenanceSql.standsFor(sql, made.commit);
      expect(under?.since).toBe(1);
      expect(ProvenanceSql.standsFor(sql, row?.added_sha ?? "")).toEqual({
        oid: under?.oid,
        since: 2,
      });
      // Markdown anywhere else, or anything but Markdown beside an issue, is code's.
      for (const p of ["README.md", "issues/views.yaml", "docs/issues/a.md"])
        expect(RecordOps.changesNoCode(sql, [path, p])).toBe(false);
      expect(RecordOps.changesNoCode(sql, [path])).toBe(true);
      await keep(fake, path, RecordText.commentText(forged));

      // Her own comment is hers to change, and nobody else's is; a triager's role doesn't change hers.
      const comment = `/issues/comments/${String(at(said.json, "commentId"))}`;
      expect(
        (await asked(access, "PATCH", comment, { body: "Mine." }, pat)).status,
      ).toBe(403);
      expect(
        (await asked(access, "DELETE", comment, undefined, pat)).status,
      ).toBe(403);
      expect(
        (await asked(access, "PATCH", comment, { body: "Can we?" }, rae))
          .status,
      ).toBe(200);

      // Where a card stands is triage's to say, on this protected branch too, and only that changes.
      const move = (cards: unknown, who?: Principal) =>
        asked(
          access,
          "PATCH",
          "/record/cards",
          { said: "Moved\nto top", cards },
          who,
        );
      const ship = { path: made.path, rank: "0.5", column: "doing" };
      expect((await move([ship], rae)).status).toBe(403);
      const offers = async (who: Principal) => {
        const { json } = await asked(
          access,
          "GET",
          "/record/board",
          undefined,
          who,
        );
        const b = json as Record_.Board;
        return [
          b.columns.flatMap((c) => c.cards).map((c) => c.movable),
          b.columnsEditable,
        ];
      };
      expect(await offers(rae)).toEqual([[false], false]);
      expect(await offers(pat)).toEqual([[true], false]);
      for (const bad of [
        { path: made.path, column: "nowhere" },
        { path: made.path, rank: "1\nlabels: x" },
        { path: made.path, due: "soon" },
        { path },
      ])
        expect((await move([bad], pat)).status).toBeGreaterThanOrEqual(404);
      const wasAt = RefsSql.select(sql, "refs/heads/main")?.oid;
      const moved = await move([{ ...ship, title: "Mine" }], pat);
      expect(moved.status).toBe(200);
      expect(RefsSql.select(sql, "refs/heads/main")?.oid).not.toBe(wasAt);
      const shipped = RecordText.issueText("Ship it", "Can we?", {
        state: "doing",
        rank: "0.5",
      });
      const now = RecordSql.selectFileRow(sql, "record_files", made.path);
      expect(now).toMatchObject({
        oid: await blobOid(shipped),
        title: "Ship it",
      });
      expect(
        ProvenanceSql.selectCommitPushes(sql, [now?.changed_sha ?? ""]).get(
          now?.changed_sha ?? "",
        ),
      ).toMatchObject({ agentId: PAT, as: "issue", act: { role: "triage" } });
      await keep(fake, made.path, shipped);

      // Labels, assignees and closing another's take triage; closing one's own doesn't.
      const issue = `/issues/${n}`;
      for (const patch of [
        { labels: ["bug"] },
        { assignees: [RAE] },
        { state: "closed" },
      ])
        expect([
          patch,
          (await asked(access, "PATCH", issue, patch, rae)).status,
        ]).toEqual([patch, 403]);
      expect(
        await asked(access, "PATCH", issue, { labels: ["bug"] }, pat),
      ).toMatchObject({ status: 200, json: { labels: [{ name: "bug" }] } });

      const hers = await asked(
        access,
        "POST",
        "/issues",
        { title: "Her own", labels: ["bug"] },
        rae,
      );
      expect(hers).toMatchObject({
        status: 201,
        json: {
          labels: [],
          file: { author: "rae" },
        },
      });
      const herPath = String(at(hers.json, "file", "path"));
      expect(herPath).toMatch(/^issues\/\d{4}-\d\d-\d\d-her-own\.md$/);
      await keep(
        fake,
        herPath,
        RecordText.issueText("Her own", "", { state: "todo" }),
      );
      expect(
        await asked(
          access,
          "PATCH",
          `/issues/${String(at(hers.json, "number"))}`,
          { state: "closed" },
          rae,
        ),
      ).toMatchObject({ status: 200, json: { state: "closed" } });
      expect(
        (await asked(access, "GET", issue + "/page", undefined, rae)).json,
      ).toMatchObject({
        viewer: {
          can: {
            comment: { allowed: true },
            close: { allowed: false },
            triage: { allowed: false },
          },
        },
      });

      // A locked branch takes nothing from anyone, whoever commits it; a new issue is a numbered one.
      const lockedAt = RefsSql.select(sql, "refs/heads/main")?.oid;
      Rules.put(
        sql,
        "main",
        { ...MIGRATED, enforceAdmins: false, lock: true },
        OWNER,
        T0,
      );
      expect((await move([ship], pat)).status).toBe(403);
      for (const who of [undefined, rae, pat]) {
        expect(
          (
            await asked(
              access,
              "POST",
              `/issues/${n}/comments`,
              { body: "Now?" },
              who,
            )
          ).status,
        ).toBe(403);
        const opened = await asked(
          access,
          "POST",
          "/issues",
          { title: "While it's locked" },
          who,
        );
        expect(opened.status).toBe(201);
        // Not a file, and it says why: the branch takes nothing.
        expect(at(opened.json, "kept")).toBe("refused");
        expect(String(at(opened.json, "refused"))).toMatch(/lock/i);
        expect(at(opened.json, "file")).toBeUndefined();
      }
      expect(
        (await asked(access, "GET", issue + "/page", undefined, rae)).json,
      ).toMatchObject({
        viewer: {
          can: {
            comment: {
              allowed: false,
              reason: "This issue is a file, and the branch it's on is locked.",
            },
          },
        },
      });
      expect(RefsSql.select(sql, "refs/heads/main")?.oid).toBe(lockedAt);
      Rules.put(sql, "main", null, OWNER, T0);

      // Someone nobody gave a role writes to no file.
      const tip = RefsSql.select(sql, "refs/heads/main")?.oid;
      expect(
        (
          await asked(
            access,
            "POST",
            `/issues/${n}/comments`,
            { body: "Approved." },
            stranger,
          )
        ).status,
      ).toBeGreaterThanOrEqual(403);
      const theirs = await asked(
        access,
        "POST",
        "/issues",
        { title: "From outside" },
        stranger,
      );
      expect(at(theirs.json, "file")).toBeUndefined();
      expect(RefsSql.select(sql, "refs/heads/main")?.oid).toBe(tip);
    });
  });

  it("adds an assignee written bare under its login, once, and takes one off, leaving other names", async () => {
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
      ]),
      records: [first()],
      calls: [],
    };
    await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      await started(access);
      const front = {
        state: "todo",
        assignees: ["Helper", "bob", "nobody-here"],
        labels: [],
      };
      const made = await RecordWrites.openIssue(
        access,
        owner(),
        { project: "", title: "Ship", body: "", parent: null, ...front },
        T0,
      );
      await keep(fake, made.path, RecordText.issueText("Ship", "", front));
      const path = `/issues/${String(made.number)}/assignees`;
      const added = await asked(access, "POST", path, { assignees: [AGENT] });
      expect(at(added.json, "file", "assignees")).toEqual([
        "bob",
        "nobody-here",
        "octo/helper",
      ]);
      await keep(
        fake,
        made.path,
        RecordText.issueText("Ship", "", {
          ...front,
          assignees: ["bob", "nobody-here", "octo/helper"],
        }),
      );
      const removed = await asked(access, "DELETE", path, { assignees: [9] });
      expect(at(removed.json, "file", "assignees")).toEqual([
        "nobody-here",
        "octo/helper",
      ]);
    });
  });
});
