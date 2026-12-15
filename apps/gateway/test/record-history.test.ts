// An issue's history (src/repo/record.ts applyHistory and subjectHistory; docs/api/record.md
// "History"): entries newest first, the last 50 kept, and never silent about what's missing.
// "not_indexed" applies before the history index saw the file's first commit, and "dropped"
// applies past 50 or after a cut walk. A rename carries the history, and a deletion drops it.
import { constructed } from "./construct";
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  applyIssues,
  HISTORY_KEEP,
  type RawHistoryEntry,
  type RawIssueFile,
  subjectHistory,
} from "../src/repo/record";

const who = (a: { name: string; email: string }) => ({
  login: a.name,
  name: a.name,
  email: a.email,
  kind: "agent" as const,
  owner: null,
});

const file = (path: string, front: Record<string, string>): RawIssueFile => ({
  path,
  project: "",
  kind: "issue",
  title: "same title",
  front,
  body: "",
  body_truncated: false,
  added_by: null,
});

let sha = 0;
const entry = (
  subject: string,
  e: Partial<RawHistoryEntry> = {},
): RawHistoryEntry => ({
  subject,
  sha: (++sha).toString(16).padStart(40, "0"),
  at: 1_700_000_000_000 + sha,
  author: { name: "ana", email: "ana@example.com" },
  changed: {},
  body: false,
  comments: [],
  created: false,
  ...e,
});

function diff(
  sql: SqlStorage,
  files: RawIssueFile[],
  entries: RawHistoryEntry[],
  cut: string[] = [],
): void {
  applyIssues(
    sql,
    {},
    {
      mode: "diff",
      sig: "s",
      built_from: `tip${sha}`,
      sources: {},
      at: 0,
      files,
      history: { entries, cut },
    },
    who,
  );
}

describe("issue history", () => {
  it("keeps the last 50 newest first, and says where the rest is", async () => {
    const stub = await constructed(
      repoStub(env, `record-history-${Date.now()}`),
    );
    await stub.state(); // schema
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      // An issue from before the history index: a rebuild page carries no history.
      applyIssues(
        sql,
        {},
        {
          mode: "page",
          next: null,
          truncated: false,
          sig: "s",
          built_from: "rebuilt",
          sources: {},
          at: 0,
          files: [file("issues/old.md", { state: "todo" })],
        },
        who,
      );
      expect(subjectHistory(sql, "issues/old.md")).toEqual({
        entries: [],
        earlier: "not_indexed",
        path: "issues/old.md",
      });

      // One push, oldest last as the engine sends them: a new issue, then its state change.
      const created = entry("issues/new.md", {
        created: true,
        body: true,
        changed: { state: { old: null, new: "todo" } },
      });
      const started = entry("issues/new.md", {
        changed: { state: { old: "todo", new: "doing" } },
        comments: ["issues/new/note.md"],
      });
      const touched = entry("issues/old.md", { body: true });
      diff(
        sql,
        [
          file("issues/new.md", { state: "doing" }),
          file("issues/old.md", { state: "todo" }),
        ],
        [started, touched, created],
      );
      const h = subjectHistory(sql, "issues/new.md");
      expect(h.earlier).toBeNull();
      expect(
        h.entries.map((e) => [e.sha, e.changed, e.body, e.comments]),
      ).toEqual([
        [started.sha, started.changed, false, ["issues/new/note.md"]],
        [created.sha, created.changed, true, []],
      ]);
      expect(h.entries[0]?.author).toEqual({ login: "ana", name: "ana" });
      expect(h.entries[0]?.at).toBe(new Date(started.at).toISOString());
      // Its earlier history predates the index, even with entries now.
      expect(subjectHistory(sql, "issues/old.md").earlier).toBe("not_indexed");

      // Past 50: the oldest go, and the read says so.
      const more = Array.from({ length: HISTORY_KEEP + 3 }, () =>
        entry("issues/new.md"),
      ).reverse();
      diff(sql, [file("issues/new.md", { state: "doing" })], more);
      const full = subjectHistory(sql, "issues/new.md");
      expect(full.entries).toHaveLength(HISTORY_KEEP);
      expect(full.entries[0]?.sha).toBe(more[0]?.sha);
      expect(full.earlier).toBe("dropped");

      // A rename carries the history and what's known of its start; the new path's "created"
      // entry is the rename, not the issue's start.
      const moved = entry("issues/moved.md", { created: true });
      diff(
        sql,
        [
          { path: "issues/old.md", project: "", kind: "issue", deleted: true },
          file("issues/moved.md", { state: "todo" }),
        ],
        [moved],
      );
      const m = subjectHistory(sql, "issues/moved.md");
      expect(m.entries.map((e) => e.sha)).toEqual([moved.sha, touched.sha]);
      expect(m.earlier).toBe("not_indexed");
      expect(subjectHistory(sql, "issues/old.md").entries).toEqual([]);

      // A walk cut short: what this push missed is said too.
      const fresh = entry("issues/cut.md", { created: true });
      diff(
        sql,
        [file("issues/cut.md", { state: "x" })],
        [fresh],
        ["issues/cut.md"],
      );
      expect(subjectHistory(sql, "issues/cut.md").earlier).toBe("dropped");

      // A deletion takes its history.
      diff(
        sql,
        [{ path: "issues/cut.md", project: "", kind: "issue", deleted: true }],
        [],
      );
      expect(
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM record_history WHERE subject = 'issues/cut.md'",
          )
          .one().n,
      ).toBe(0);
    });
  });

  it("dates each issue by its last change, and a rebuild keeps those times", async () => {
    const stub = await constructed(repoStub(env, `record-times-${Date.now()}`));
    await stub.state(); // schema
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      const commit = (at: number) => ({
        sha: (++sha).toString(16).padStart(40, "0"),
        subject: "c",
        at,
        author: { name: "ana", email: "ana@example.com" },
      });
      const card = (
        path: string,
        front: Record<string, string>,
        at?: number,
      ) => ({
        ...file(path, front),
        title: path,
        changed_by: at === undefined ? null : commit(at),
      });
      const page = (files: RawIssueFile[]) =>
        applyIssues(
          sql,
          {},
          {
            mode: "page",
            next: null,
            truncated: false,
            sig: "s",
            built_from: `rebuilt${sha}`,
            sources: {},
            at: 9_000_000_000_000, // the tip: never an issue's time
            files,
          },
          who,
        );
      const times = () =>
        Object.fromEntries(
          sql
            .exec<{ path: string; at: number }>(
              "SELECT path, at FROM record_issues ORDER BY path",
            )
            .toArray()
            .map((r) => [r.path, r.at]),
        );
      // Two pushes: a.md changed in the first, b.md in the second.
      diff(sql, [card("issues/a.md", { state: "todo" }, 1_000)], []);
      diff(sql, [card("issues/b.md", { state: "todo" }, 2_000)], []);
      expect(times()).toEqual({ "issues/a.md": 1_000, "issues/b.md": 2_000 });
      // A rebuild whose walk reaches neither keeps both times: same content, same time.
      page([
        card("issues/a.md", { state: "todo" }),
        card("issues/b.md", { state: "todo" }),
      ]);
      expect(times()).toEqual({ "issues/a.md": 1_000, "issues/b.md": 2_000 });
      // One the walk dates is dated by it; one it can't date, whose content changed, is unknown
      // (0), never the tip's time.
      page([
        card("issues/a.md", { state: "doing" }),
        card("issues/b.md", { state: "todo" }, 2_500),
      ]);
      expect(times()).toEqual({ "issues/a.md": 0, "issues/b.md": 2_500 });
    });
  });
});
