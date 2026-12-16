// The path rule (project-items-gate.ts) over real DO SQL: a caller limited to some paths writes an
// issue only where its paths cover the folder of every folder-Project the issue is an item of, and
// adds or removes items of a folder-Project only within its folder. Anyone unlimited, or an issue in
// no folder-Project, is judged as before.
import { describe, expect, it } from "vitest";
import type * as Issues from "../src/issues/issues.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as ProjectItemsGate from "../src/project-items/project-items-gate.ts";
import * as ProjectItemsSql from "../src/project-items/project-items-sql.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  OTHER,
  OWNER,
  T0,
  acting,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";

const HOOKS = 70;
const PLAIN = 71;

const limitedTo = (path: string): Issues.Acting => ({
  ...acting(OTHER, "write"),
  paths: pathGate([{ source: "helper's grant", paths: [path] }]),
});

/** An issue that's an item of the hooks folder's Project and of a plain one. */
function setUp(access: Repo.ContextAccess): number {
  const { sql } = access.context;
  const n = IssuesOps.openIssue(
    access,
    acting(OWNER, "admin"),
    { create: { title: "Hooks drop deliveries" }, mentions: [] },
    T0,
  ).number;
  ProjectItemsSql.setFolder(sql, HOOKS, "projects/hooks");
  ProjectItemsSql.join(sql, n, { projectId: HOOKS, itemId: 1 }, T0);
  ProjectItemsSql.join(sql, n, { projectId: PLAIN, itemId: 1 }, T0);
  return n;
}

const titleOf = (access: Repo.ContextAccess, n: number): string | undefined =>
  IssuesSql.selectRow(access.context.sql, n)?.title;

describe("the path rule", () => {
  it("refuses an issue's writes outside its folder-Project's folder, and leaves nothing written", async () => {
    await withCollab((access) => {
      const n = setUp(access);
      const outside = limitedTo("projects/other/");
      const edit = (who: Issues.Acting, title: string) =>
        IssuesOps.editIssue(
          access,
          who,
          { number: n, patch: { title }, mentions: [] },
          T0 + 1,
        );
      const refused = thrown(() => edit(outside, "Renamed"));
      expect(refused.status).toBe(403);
      expect(refused.message).toContain("projects/hooks/");
      expect(titleOf(access, n)).toBe("Hooks drop deliveries");
      expect(
        thrown(() =>
          IssuesOps.commentOn(
            access,
            outside,
            { number: n, body: "me too", mentions: [] },
            T0 + 2,
          ),
        ).status,
      ).toBe(403);
      // Paths that cover the folder write; so does anyone unlimited.
      edit(limitedTo("projects/hooks/"), "Within");
      expect(titleOf(access, n)).toBe("Within");
      edit(acting(OTHER, "write"), "Anyone");
      expect(titleOf(access, n)).toBe("Anyone");
    });
  });

  it("judges an issue in no folder-Project as before", async () => {
    await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        acting(OWNER, "admin"),
        { create: { title: "Loose" }, mentions: [] },
        T0,
      ).number;
      ProjectItemsSql.join(
        access.context.sql,
        n,
        { projectId: PLAIN, itemId: 2 },
        T0,
      );
      IssuesOps.editIssue(
        access,
        limitedTo("projects/other/"),
        { number: n, patch: { title: "Still mine" }, mentions: [] },
        T0 + 1,
      );
      expect(titleOf(access, n)).toBe("Still mine");
    });
  });

  it("judges adding to or taking from a folder-Project on its folder", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      ProjectItemsSql.setFolder(sql, HOOKS, "projects/hooks");
      const outside = limitedTo("projects/other/").paths;
      expect(
        thrown(() => ProjectItemsGate.mayMoveItem(sql, outside, HOOKS)).status,
      ).toBe(403);
      ProjectItemsGate.mayMoveItem(sql, outside, PLAIN);
      ProjectItemsGate.mayMoveItem(
        sql,
        limitedTo("projects/hooks/").paths,
        HOOKS,
      );
      // No longer a folder's: anyone moves its items.
      ProjectItemsSql.setFolder(sql, HOOKS, null);
      ProjectItemsGate.mayMoveItem(sql, outside, HOOKS);
    });
  });

  it("judges a pull request's writes as an issue's", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
        "a".repeat(40),
      );
      const n = PullsOps.openPull(
        access,
        acting(OWNER, "admin"),
        {
          create: {
            title: "Hooks retry",
            head: { ref: "fix", oid: "b".repeat(40), repoId: 1001 },
            base: { ref: "main", oid: "a".repeat(40), repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      ProjectItemsSql.setFolder(sql, HOOKS, "projects/hooks");
      ProjectItemsSql.join(sql, n, { projectId: HOOKS, itemId: 3 }, T0);
      const edit = (who: Issues.Acting, title: string) =>
        PullsOps.editPull(
          access,
          who,
          { number: n, patch: { title }, mentions: [] },
          T0 + 1,
        );
      expect(
        thrown(() => edit(limitedTo("projects/other/"), "Out")).status,
      ).toBe(403);
      expect(titleOf(access, n)).toBe("Hooks retry");
      edit(limitedTo("projects/hooks/"), "In");
      expect(titleOf(access, n)).toBe("In");
    });
  });

  it("judges relinking a folder's Project on the folder it leaves as well as the one it takes", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      ProjectItemsSql.setFolder(sql, HOOKS, "projects/hooks");
      const other = limitedTo("projects/other/").paths;
      // Pointing the hooks board at a folder the caller holds still lifts the hooks folder's rule.
      expect(
        thrown(() =>
          ProjectItemsGate.mayRelink(sql, other, HOOKS, "projects/other"),
        ).status,
      ).toBe(403);
      expect(
        thrown(() => ProjectItemsGate.mayRelink(sql, other, HOOKS, undefined))
          .status,
      ).toBe(403);
      const both = pathGate([
        { source: "helper's grant", paths: ["projects/"] },
      ]);
      ProjectItemsGate.mayRelink(sql, both, HOOKS, "projects/other");
      // A Project that's no folder's yet: only the new folder.
      ProjectItemsGate.mayRelink(sql, other, PLAIN, "projects/other");
      expect(
        thrown(() =>
          ProjectItemsGate.mayRelink(sql, other, PLAIN, "projects/hooks"),
        ).status,
      ).toBe(403);
    });
  });
});
