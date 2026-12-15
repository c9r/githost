// A branched project's issue that both its branch and the default branch changed since they last
// met comes from the engine marked `diverged` (record/issues.rs `union`); the index keeps the mark
// through a diff and a rebuild, and a later diff that resolves it clears it.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  applyIssues,
  type RawIssueFile,
  readConversation,
} from "../src/repo/record";

const who = (a: { name: string; email: string }) => ({
  login: a.name,
  name: a.name,
  email: a.email,
  kind: "agent" as const,
  owner: null,
});

const file = (path: string, diverged?: boolean): RawIssueFile => ({
  path,
  project: "geocoding",
  kind: "issue",
  title: path,
  front: { state: "todo" },
  body: "",
  body_truncated: false,
  added_by: null,
  branch: "project/geocoding",
  ...(diverged === undefined ? {} : { diverged }),
});

describe("diverged issues", () => {
  it("are marked through a diff and a rebuild, and unmarked once resolved", async () => {
    const stub = await constructed(
      repoStub(env, `record-diverged-${Date.now()}`),
    );
    await stub.state(); // schema
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      const a = "geocoding/issues/a.md";
      const b = "geocoding/issues/b.md";
      const diverged = (path: string) => readConversation(sql, path)?.diverged;
      applyIssues(
        sql,
        {},
        {
          mode: "diff",
          sig: "s",
          built_from: "t1",
          sources: {},
          at: 0,
          files: [file(a, true), file(b)],
        },
        who,
      );
      expect(diverged(a)).toBe(true);
      expect(diverged(b)).toBe(false);
      // A rebuild writes the next table and swaps it in whole: the column comes along.
      applyIssues(
        sql,
        {},
        {
          mode: "page",
          sig: "s",
          built_from: "t2",
          sources: {},
          at: 0,
          files: [file(a, true), file(b)],
          next: null,
          truncated: false,
        },
        who,
      );
      expect(diverged(a)).toBe(true);
      expect(diverged(b)).toBe(false);
      // A merge that takes one side resolves it: the engine sends the file again, unmarked.
      applyIssues(
        sql,
        {},
        {
          mode: "diff",
          sig: "s",
          built_from: "t3",
          sources: {},
          at: 0,
          files: [file(a)],
        },
        who,
      );
      expect(diverged(a)).toBe(false);
    });
  });
});
