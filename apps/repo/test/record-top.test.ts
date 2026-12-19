// GET /record/top (record-top.ts): the top of a repository's own order from two expression indexes,
// the same cards in the same order as the whole board ranks them (apps/web lib/board-order.ts
// inRankOrder over its open cards), in a few rows however many issues there are, with plans that
// seek the indexes and sort nothing themselves.
import type { SqlStorage, SqlStorageCursor } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as RecordBoard from "../src/record/record-board.ts";
import { RECORD_ROUTES } from "../src/record/record-routes.ts";
import * as RecordTop from "../src/record/record-top.ts";
import type * as Record_ from "../src/record/record.ts";
import { withCollab } from "./fixtures/collab-world.ts";
import { declared } from "./rows-of.ts";
import issuesMigration from "../migrations/issues/0025-board-top.sql";
import recordMigration from "../migrations/record/0016-board-top.sql";

type SqlValue = ArrayBuffer | string | number | null;

/** `sql`, counting the rows its statements read once consumed (row-meter's count), each statement's too. */
function metered(sql: SqlStorage): {
  readonly sql: SqlStorage;
  readonly read: () => number;
  readonly each: () => string;
} {
  const cursors: [string, SqlStorageCursor<Record<string, SqlValue>>][] = [];
  const proxy = new Proxy(sql, {
    get(target, key, receiver) {
      if (key !== "exec") return Reflect.get(target, key, receiver) as unknown;
      return (query: string, ...bindings: unknown[]) => {
        const cursor = target.exec(query, ...bindings);
        cursors.push([
          query.slice(0, 60) + " " + JSON.stringify(bindings),
          cursor,
        ]);
        return cursor;
      };
    },
  });
  return {
    sql: proxy,
    read: () => cursors.reduce((n, [, c]) => n + c.rowsRead, 0),
    each: () =>
      cursors.map(([q, c]) => String(c.rowsRead) + "  " + q).join("\n"),
  };
}

const T = 1_700_000_000_000;

function file(
  sql: SqlStorage,
  path: string,
  project: string,
  front: Record<string, unknown>,
): void {
  sql.exec(
    "INSERT INTO record_files (path, project, kind, title, front, body, body_truncated, built_from, added_at) " +
      "VALUES (?, ?, 'issue', ?, ?, '', 0, '', ?)",
    path,
    project,
    "File " + path,
    JSON.stringify(front),
    T,
  );
}

function issue(
  sql: SqlStorage,
  state: "open" | "closed",
  rank: string | null,
  column: string | null = null,
): number {
  const number = IssuesSql.allocateNumber(sql, "issue", null, T);
  sql.exec(
    "INSERT INTO issues (number, is_pull, title, body, author_id, author_owner_id, author_relation, " +
      "milestone, created_at, updated_at, state, board_state, board_rank) VALUES (?, 0, ?, '', 1, NULL, 'OWNER', NULL, ?, ?, ?, ?, ?)",
    number,
    "Issue " + String(number),
    T + number,
    T + number,
    state,
    column,
    rank,
  );
  return number;
}

/**
 * A repository's issues: files in each state of the default schema (todo, doing, done), none and
 * GitHub's "open", some ranked, some not, some with a rank that isn't a number or is a list, in
 * projects at several depths; the lowest ranks of all on closed cards, so a top read must pass them;
 * and numbered issues, open and closed, one open in the closed column.
 */
function seed(sql: SqlStorage, n: number): void {
  const states = ["todo", "doing", "done", null, "open"];
  const projects = ["", "api", "api/v2"];
  for (let i = 0; i < n; i++) {
    const state = states[i % states.length] ?? null;
    const project = projects[i % projects.length] ?? "";
    const rank =
      i % 7 === 0
        ? undefined
        : i % 11 === 0
          ? "soon"
          : i % 13 === 0
            ? [String(i)]
            : state === "done"
              ? -1000 + i
              : (i * 37) % 501;
    file(
      sql,
      (project === "" ? "" : project + "/") +
        "issues/" +
        String(i).padStart(4, "0") +
        ".md",
      project,
      {
        ...(state === null ? {} : { state }),
        ...(rank === undefined ? {} : { rank }),
        assignees: ["ada"],
      },
    );
  }
  for (let k = 1; k <= Math.ceil(n / 3); k++)
    issue(
      sql,
      k % 4 === 0 ? "closed" : "open",
      k % 5 === 0 ? null : k === 2 ? "-5000" : String((k * 53) % 499),
      k === 3 ? "done" : null,
    );
  // Two cards at the same rank, a file in a project and a numbered issue at the root: the root's first.
  file(sql, "api/issues/tie.md", "api", { state: "todo", rank: 0.5 });
  issue(sql, "open", "0.5");
}

/** The board's open cards in Home's order (lib/board-order.ts inRankOrder), as the top read answers them. */
function boardTop(board: Record_.Board, n: number): string[] {
  const closed = board.schema?.closed ?? null;
  const num = (r: string | null) =>
    r !== null && /^-?\d+(\.\d+)?$/.test(r.trim()) ? Number(r) : undefined;
  const depth = (p: string) => (p === "" ? 0 : p.split("/").length);
  return board.columns
    .flatMap((c) => c.cards)
    .filter((c) => c.column === null || c.column !== closed)
    .flatMap((c) => {
      const r = num(c.rank);
      return r === undefined ? [] : [{ c, r }];
    })
    .sort((a, b) =>
      a.r !== b.r
        ? a.r - b.r
        : depth(a.c.project) !== depth(b.c.project)
          ? depth(a.c.project) - depth(b.c.project)
          : a.c.path < b.c.path
            ? -1
            : 1,
    )
    .slice(0, n)
    .map((x) => x.c.path);
}

describe("GET /record/top", () => {
  it("answers the board's first open ranked cards, in Home's order", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      seed(sql, 300);
      const board = RecordBoard.readBoard(sql, "", null, "issues", T);
      for (const n of [1, 3, 10]) {
        const top = RecordTop.readTop(sql, "issues", n);
        expect(top.indexed).toBe(true);
        expect(top.cards.map((c) => c.path)).toEqual(boardTop(board, n));
        expect(top.more).toBe(true);
      }
      const [first] = RecordTop.readTop(sql, "issues", 1).cards;
      // The lowest open rank is a numbered issue's; the closed cards' lower ones are passed over.
      expect(first).toMatchObject({
        path: "#2",
        number: 2,
        rank: "-5000",
        state: "open",
      });
    });
  });

  it("names the issue files' assignees, and says when nothing follows", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      file(sql, "issues/a.md", "", {
        state: "doing",
        rank: 2,
        assignees: ["ada", "bo"],
      });
      file(sql, "issues/b.md", "", { state: "done", rank: 1 });
      issue(sql, "open", "3");
      sql.exec(
        "INSERT INTO issue_assignees (number, account_id, act) VALUES (1, 77, 0)",
      );
      const top = RecordTop.readTop(sql, "issues", 3);
      expect(top).toEqual({
        indexed: true,
        more: false,
        cards: [
          {
            path: "issues/a.md",
            project: "",
            number: null,
            title: "File issues/a.md",
            state: "doing",
            rank: "2",
            assignees: ["ada", "bo"],
          },
          {
            path: "#1",
            project: "",
            number: 1,
            title: "Issue 1",
            state: "open",
            rank: "3",
            assignees: [],
            accounts: [77],
          },
        ],
      });
    });
  });

  it("seeks its indexes, sorts nothing itself, and reads the same few rows at 300 issues as at 3,000", async () => {
    const used = await Promise.all(
      [300, 3_000].map((n) =>
        withCollab((access) => {
          const { sql } = access.context;
          seed(sql, n);
          const plans = [
            sql
              .exec(
                "EXPLAIN QUERY PLAN " + RecordTop.FILES_TOP(false),
                "todo",
                4,
              )
              .toArray(),
            sql
              .exec("EXPLAIN QUERY PLAN " + RecordTop.FILES_TOP(true), 4)
              .toArray(),
            sql
              .exec("EXPLAIN QUERY PLAN " + RecordTop.ISSUES_TOP, "todo", 4)
              .toArray(),
          ].map((rows) =>
            rows
              .map((r) => (typeof r["detail"] === "string" ? r["detail"] : ""))
              .join(" | "),
          );
          expect(plans[0]).toContain("USING INDEX record_files_top");
          expect(plans[1]).toContain("USING INDEX record_files_top");
          expect(plans[2]).toContain("USING INDEX issues_board_top");
          for (const p of plans) expect(p).not.toContain("TEMP B-TREE");
          const m = metered(sql);
          RecordTop.readTop(m.sql, "issues", 3);
          return { read: m.read(), each: m.each() };
        }),
      ),
    );
    const [small = 0, large = 0] = used.map((u) => u.read);
    const each = used.map((u) => u.each).join("\n----\n");
    // Flat: ten times the issues, the same seeks. Only the cards shown differ (their assignees).
    expect(Math.abs(large - small), each).toBeLessThanOrEqual(3);
    const rows = declared(RECORD_ROUTES, "GET", "/record/top");
    expect(small).toBeLessThanOrEqual(rows.read);
    // Measured at 22 and 23 (2026-12-19): about 15 for the seven seeks (one a column for numbered
    // issues and for files, each its first entry and what it gives), the rest the shown cards'
    // rows and assignees. Architect's target for Home was 20 a repository, against the board's
    // whole read, about 160; this holds it to 25 whatever the number of issues.
    expect(Math.max(small, large), each).toBeLessThanOrEqual(25);
  });

  it("passes over open issues moved to the closed column without reading them", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      // More open issues in Done, below every real card, than a top of 3 reads.
      for (let k = 0; k < 8; k++) issue(sql, "open", String(-100 + k), "done");
      const a = issue(sql, "open", "1");
      const b = issue(sql, "open", "2", "doing");
      file(sql, "issues/c.md", "", { state: "todo", rank: 3 });
      file(sql, "issues/d.md", "", { state: "todo", rank: 4 });
      // A second state's seek of the same text, between the others: the seeks are stepped in turn.
      file(sql, "issues/e.md", "", { state: "doing", rank: 2.5 });
      const top = RecordTop.readTop(sql, "issues", 3);
      expect(top.cards.map((c) => c.path)).toEqual([
        "#" + String(a),
        "#" + String(b),
        "issues/e.md",
      ]);
      expect(top.more).toBe(true);
      // Five: two issue seeks (open, doing) and two file seeks (todo, doing), each with rows,
      // each read a row at a time and merged by rank.
      expect(
        RecordTop.readTop(sql, "issues", 5).cards.map((c) => c.path),
      ).toEqual([
        "#" + String(a),
        "#" + String(b),
        "issues/e.md",
        "issues/c.md",
        "issues/d.md",
      ]);
    });
  });

  it("leaves a schema that renames its state or rank to the board", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      sql.exec(
        "INSERT INTO record_files (path, project, kind, title, front, body, body_truncated, built_from) VALUES ('issues/schema.yaml', '', 'issue_schema', '', '{}', ?, 0, '')",
        "type: object\nx-githost:\n  rank: order\nproperties:\n  state:\n    enum: [todo, done]\n",
      );
      file(sql, "issues/a.md", "", { state: "todo", order: 1 });
      expect(RecordTop.readTop(sql, "issues", 3)).toEqual({
        indexed: false,
        cards: [],
        more: false,
      });
    });
  });

  it("holds the migrations to the indexes the reads are written against", () => {
    const sql = (text: string) =>
      text
        .split("\n")
        .filter((l) => !l.startsWith("--"))
        .join("\n")
        .trim();
    expect(sql(issuesMigration)).toBe(RecordTop.ISSUES_INDEX);
    expect(sql(recordMigration)).toBe(RecordTop.FILES_INDEX);
  });
});
