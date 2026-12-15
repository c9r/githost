// The record's writes (record-writes.ts) over real DO SQL and commit.wasm, with an engine that
// answers the record pass, `dirs` and `blobs` from a map of the branch's files: each write is one
// commit on main, in the index at once (read-your-writes), a name already taken gets the next free
// one, an edit against a stale blob is a 409, and the record pass after it still tells whom the
// file names, because what each noted row was is kept until that pass.
import * as ActsSql from "../src/acts/acts-sql.ts";
import type * as Acts from "../src/acts/acts.ts";
import { actOf, byOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeActions,
  CodeRecordAnswer,
  CodeRecordIssues,
  Granted,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as PullsSuggest from "../src/pulls/pulls-suggest.ts";
import * as RecordOps from "../src/record/record-ops.ts";
import * as RecordSql from "../src/record/record-sql.ts";
import * as RecordText from "../src/record/record-text.ts";
import * as RecordWrites from "../src/record/record-writes.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../src/repo/can.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import {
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
    putPack() {
      fake.calls.push("put");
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
          reserve: () =>
            Promise.resolve({
              ok: true,
              reservationId: "res-1",
              warnings: [],
            }),
        },
      },
    },
  };
}

function owner(): CanAnswer {
  return {
    role: "admin",
    subject: {
      accountId: OWNER,
      ownerId: null,
      login: "octo",
      kind: "user",
      chain: [],
    },
    bypass: null,
    paths: pathGate([], "admin", (ref) => ref === "refs/heads/main"),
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
): CodeRecordAnswer {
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
        parent: null,
        status_path: "STATUS.md",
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
      },
    ],
    projects_truncated: false,
    notes: [],
    branches: [],
    branches_total: 1,
    activity: [],
    for_you: [],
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
        chain: [],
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
        state: "open",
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
        state: "open",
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
          reach: new Map(),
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
        calls: [...fake.calls],
        listed: listed.items
          .map((f) => ({ path: f.path, state: f.state, number: f.number }))
          .sort((a, b) => (a.path < b.path ? -1 : 1)),
        comments: RecordOps.conversation(access, one.path).comments.map(
          (c) => c.path,
        ),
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
      { path: out.two.path, state: "open", number: out.two.number },
      { path: out.one.path, state: "closed", number: out.one.number },
    ]);
    expect(out.comments).toEqual([out.said.path]);
    // Each written path is noted as having had no row: the next pass's diff sees them as new.
    expect(out.noted).toEqual(
      [out.one.path, out.two.path, out.said.path]
        .sort()
        .map((path) => ({ path, was: null })),
    );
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
          state: "open",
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
          reach: new Map([[9, "now"]]),
        },
        T0 + 2_100,
      );
      const marks = RecordOps.conversation(access, written.path).comments.map(
        (c) => c.reach,
      );
      const before = eventTypes(access).filter(
        (t) => t === "record.file_changed",
      ).length;
      const row = RecordSql.selectFileRow(
        access.context.sql,
        "record_files",
        written.path,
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
              front: { state: "open" },
              body: "It overflows. @bob",
              body_truncated: false,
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
        after: eventTypes(access).filter((t) => t === "record.file_changed")
          .length,
        left: access.context.sql.exec("SELECT path FROM record_noted").toArray()
          .length,
      };
    });
    expect(out.noted).toBe("noted");
    expect(out.before).toBe(0);
    expect(out.after).toBe(1);
    // The comment asked bob to look now: its reads show it, and the pass tells notify so.
    expect(out.marks).toEqual([[{ accountId: 9, act: "now" }]]);
    expect(out.tell).toEqual([
      [{ accountId: 9, reason: "mention", reach: "now" }],
    ]);
    expect(out.left).toBe(0);
  });
});

// Suggestions commit through the same commit path these fakes serve (commits-ops.ts commitFiles).
describe("pulls: applying suggestions", () => {
  it("splices a suggestion's lines, last first, keeping the final newline, and refuses overlaps", () => {
    const text = "one\ntwo\nthree\nfour\n";
    expect(
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 2, end: 2, text: "TWO" },
        { id: 2, start: 3, end: 4, text: "3\n4\nfive" },
      ]),
    ).toBe("one\nTWO\n3\n4\nfive\n");
    expect(
      PullsSuggest.spliced("a.ts", "a\nb", [
        { id: 1, start: 1, end: 1, text: "" },
      ]),
    ).toBe("\nb");
    expect(() =>
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 2, end: 3, text: "x" },
        { id: 2, start: 3, end: 3, text: "y" },
      ]),
    ).toThrow(/overlap/);
    expect(() =>
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 9, end: 9, text: "x" },
      ]),
    ).toThrow(/no longer has/);
    expect(
      PullsSuggest.suggestionOf("Try:\n```suggestion\nconst a = 1;\n```\n"),
    ).toBe("const a = 1;");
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
            by: { accountId: OWNER, ownerId: null },
            kind: "user",
            reason: "push",
            session: null,
            chain: [],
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
        applied,
        good,
        calls: [...fake.calls],
        head: RefsSql.select(sql, "refs/heads/wrap")?.oid,
        pullHead: PullsSql.selectRow(sql, n)?.headOid,
      };
    });
    expect(out.none).toBe(422);
    expect(out.missing).toBe(404);
    expect(out.applied.applied).toEqual([out.good]);
    expect(out.head).toBe(out.applied.sha);
    expect(out.pullHead).toBe(out.applied.sha);
    expect(out.calls).toEqual(["blobs", "dirs", "put"]);
  });
});
