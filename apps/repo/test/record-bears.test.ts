// Decisions that bear on other repositories, over real DO SQL: a decided decision file is carried to
// each repository its `about:` or its links name (the directory says which exist), never to its own;
// changed, it's carried again; reopened or no longer naming one, it's taken back; and a repository it
// bears on keeps the newest version, shows it with its own decided decisions on an issue's page, and
// ignores an older send.
import { describe, expect, it } from "vitest";
import * as RecordBears from "../src/record/record-bears.ts";
import type * as CrossRefsPort from "../src/repo/cross-refs-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { T0, withCollab } from "./fixtures/collab-world.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
/** The repositories the fake directory knows, by lowercased name. */
const REPOS: Record<string, number> = {
  "acme/beat": 501,
  "acme/other": 502,
};

/** The context with a directory that knows REPOS, and the sends it was asked to make. */
function withPort(access: Repo.ContextAccess): {
  access: Repo.ContextAccess;
  sent: [number, RecordBears.BearingBody][];
  asked: string[][];
  fail: { now: boolean };
} {
  const sent: [number, RecordBears.BearingBody][] = [];
  const asked: string[][] = [];
  const fail = { now: false };
  const port: CrossRefsPort.Port = {
    repoIds: async (names) => {
      asked.push(names.map((n) => n.owner + "/" + n.name));
      const out = new Map<string, number>();
      for (const n of names) {
        const key = (n.owner + "/" + n.name).toLowerCase();
        const id = REPOS[key];
        if (id !== undefined) out.set(key, id);
      }
      // This repository's own name finds itself.
      if (names.some((n) => n.owner === "acme" && n.name === "self"))
        out.set("acme/self", access.context.entity.repoId);
      return out;
    },
    tell: async () => "gone",
    bear: async (target, body) => {
      if (fail.now) throw new Error("down");
      sent.push([target, body]);
      return "told";
    },
  };
  return {
    access: {
      ...access,
      context: {
        ...access.context,
        ports: { ...access.context.ports, crossRefs: port },
      },
    },
    sent,
    asked,
    fail,
  };
}

/** A decision file's row, as a record pass leaves it: decided when `front` says so. */
function decision(
  access: Repo.ContextAccess,
  path: string,
  front: Record<string, string | string[]>,
  body: string,
  at = T0,
): void {
  const decided = front["decided"] !== undefined;
  access.context.sql.exec(
    "INSERT OR REPLACE INTO record_files (path, project, kind, title, front, state, body, body_truncated, " +
      "added_sha, added_at, added_by, decided_sha, decided_at, decided_by, built_from) " +
      "VALUES (?, 'program', 'decision', 'Pausing ends an outage?', ?, NULL, ?, 0, ?, ?, ?, ?, ?, ?, ?)",
    path,
    JSON.stringify(front),
    body,
    A,
    T0,
    JSON.stringify({ accountId: 2, name: "Kit" }),
    decided ? B : null,
    decided ? at : null,
    decided ? JSON.stringify({ accountId: 3, name: "Oren" }) : null,
    A,
  );
}

/** Mark `paths` as a pass would, then run steps until nothing is left. */
async function carry(
  access: Repo.ContextAccess,
  paths: readonly string[],
): Promise<void> {
  access.context.storage.transactionSync(() =>
    RecordBears.marked(access.context.sql, paths, T0),
  );
  for (let i = 0; i < 10; i++) {
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE type = 'record/bears'",
    );
    await RecordBears.step(access, T0 + 1 + i);
  }
}

const QUESTION =
  "`Check.downtimes()` in acme/beat ends the outage when a paused check… See https://githost.ai/acme/other/issues/3, decisions/x.md and and/or.";

describe("record: decisions that bear on other repositories", () => {
  it("names `about:` first, then githost URLs and `owner/name` links, once each with the issues named, not files", () => {
    expect(
      RecordBears.namesOf(
        { about: ["acme/first", "https://githost.ai/acme/second"] },
        "Pausing in acme/beat.",
        QUESTION + " Also ACME/BEAT#12, #4 here, mail me@acme/x.",
      ),
    ).toEqual({
      repos: [
        { owner: "acme", name: "first", issues: [] },
        { owner: "acme", name: "second", issues: [] },
        { owner: "acme", name: "other", issues: [3] },
        { owner: "acme", name: "beat", issues: [12] },
        { owner: "and", name: "or", issues: [] },
      ],
      own: [4],
    });
  });

  it("carries a decided decision to each repository it names that exists, not its own, and not an open one", async () => {
    const out = await withCollab(async (plain) => {
      const w = withPort(plain);
      decision(
        w.access,
        "program/decisions/pause.md",
        { decided: "no", because: "Pausing isn't recovering." },
        QUESTION + " acme/self",
      );
      decision(w.access, "program/decisions/open.md", {}, QUESTION);
      await carry(w.access, [
        "program/decisions/pause.md",
        "program/decisions/open.md",
      ]);
      return {
        sent: w.sent,
        asked: w.asked,
        carried: RecordBears.carriedTo(
          w.access.context.sql,
          w.access.context.entity.repoId,
          "program/decisions/pause.md",
        ),
        // Its own repository keeps it too, in place.
        here: RecordBears.here(w.access.context.sql, 1).items.map((d) => [
          d.path,
          d.answer,
        ]),
        own: w.access.context.entity.repoId,
      };
    });
    expect(out.asked).toHaveLength(1);
    expect(out.sent.map(([t]) => t).toSorted((a, b) => a - b)).toEqual([
      501, 502,
    ]);
    expect(out.sent[0]?.[1]).toMatchObject({
      sourceRepoId: out.own,
      path: "program/decisions/pause.md",
      decision: {
        title: "Pausing ends an outage?",
        project: "program",
        answer: "no",
        because: "Pausing isn't recovering.",
        decidedBy: { accountId: 3, name: "Oren" },
        decidedAt: T0,
      },
    });
    expect(out.carried).toEqual([501, 502]);
    expect(out.sent.find(([t]) => t === 502)?.[1].decision?.issues).toEqual([
      3,
    ]);
    expect(out.here).toEqual([["program/decisions/pause.md", "no"]]);
  });

  it("carries a changed decision again, takes it back where it stops naming one, and all of it when reopened", async () => {
    const out = await withCollab(async (plain) => {
      const w = withPort(plain);
      const path = "program/decisions/pause.md";
      decision(w.access, path, { decided: "no" }, "acme/beat and acme/other");
      await carry(w.access, [path]);
      w.sent.length = 0;
      // Unchanged: nothing is sent.
      await carry(w.access, [path]);
      const quiet = w.sent.length;
      decision(w.access, path, { decided: "yes" }, "acme/beat only");
      await carry(w.access, [path]);
      const changed = w.sent.map(([t, b]) => [t, b.decision?.answer ?? null]);
      w.sent.length = 0;
      decision(w.access, path, {}, "acme/beat only");
      await carry(w.access, [path]);
      return {
        quiet,
        changed,
        reopened: w.sent.map(([t, b]) => [t, b.decision]),
        carried: RecordBears.carriedTo(
          w.access.context.sql,
          w.access.context.entity.repoId,
          path,
        ),
        here: RecordBears.here(w.access.context.sql, 1).total,
      };
    });
    expect(out.quiet).toBe(0);
    expect(out.changed.toSorted((a, b) => a[0] - b[0])).toEqual([
      [501, "yes"],
      [502, null],
    ]);
    expect(out.reopened).toEqual([[501, null]]);
    expect(out.carried).toEqual([]);
    expect(out.here).toBe(0);
  });

  it("keeps a send that failed, and makes it on a later step", async () => {
    const out = await withCollab(async (plain) => {
      const w = withPort(plain);
      decision(w.access, "p/decisions/a.md", { decided: "no" }, "acme/beat");
      w.fail.now = true;
      await carry(w.access, ["p/decisions/a.md"]);
      const during = w.sent.length;
      w.fail.now = false;
      await carry(w.access, []);
      return { during, after: w.sent.map(([t]) => t) };
    });
    expect(out.during).toBe(0);
    expect(out.after).toEqual([501]);
  });

  it("shows on an issue's page those that name it first, however old, then the newest, and ignores an older send", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const carried = (
        path: string,
        v: number,
        answer: string,
        at: number,
        issues: number[] = [],
      ): RecordBears.BearingBody => ({
        sourceRepoId: 900,
        path,
        v,
        decision: {
          title: "Pausing ends an outage?",
          project: "program",
          answer,
          because: null,
          decidedBy: null,
          decidedAt: at,
          issues,
        },
      });
      RecordBears.received(sql, carried("d/old.md", 1, "old", T0, [7]));
      for (let i = 1; i <= 25; i++)
        RecordBears.received(
          sql,
          carried("d/" + String(i) + ".md", 1, "n", T0 + i),
        );
      RecordBears.received(sql, carried("d/pause.md", 5, "no", T0 + 100));
      // Older than what's kept: ignored.
      RecordBears.received(sql, carried("d/pause.md", 4, "yes", T0 + 200));
      const seven = RecordBears.here(sql, 7);
      const other = RecordBears.here(sql, 8);
      const rest = RecordBears.here(sql, 7, 20);
      RecordBears.received(sql, {
        sourceRepoId: 900,
        path: "d/pause.md",
        v: 6,
        decision: null,
      });
      // A send from before it was taken back can't bring it back.
      RecordBears.received(sql, carried("d/pause.md", 5, "no", T0 + 100));
      return {
        seven,
        other,
        rest,
        after: RecordBears.here(sql, 8),
      };
    });
    expect(out.seven.items.map((d) => d.path).slice(0, 3)).toEqual([
      "d/old.md",
      "d/pause.md",
      "d/25.md",
    ]);
    expect(out.seven.items).toHaveLength(20);
    expect(out.seven.naming).toBe(1);
    expect(out.seven.total).toBe(27);
    expect(out.seven.items[1]?.answer).toBe("no");
    expect(out.other.items[0]?.path).toBe("d/pause.md");
    expect(out.other.naming).toBe(0);
    expect(out.rest.items.map((d) => d.path)).toEqual([
      "d/6.md",
      "d/5.md",
      "d/4.md",
      "d/3.md",
      "d/2.md",
      "d/1.md",
      "d/old.md",
    ]);
    expect(out.after.total).toBe(26);
    expect(out.after.items[0]?.path).toBe("d/25.md");
  });
});
