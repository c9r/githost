// An issue's parent, from the file and from the repository's top (collab-lead, 2026-12-15): a
// `parent:` value is resolved like a Markdown link and, when nothing is there, as the same path
// from the top; one in neither place is shown as written.
import { constructed } from "./construct";
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { readConversation } from "../src/conversations/read";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { applyIssues, type Front, type RawIssueFile } from "../src/repo/record";

const who = (a: { name: string; email: string }) => ({
  login: null,
  name: a.name,
  email: a.email,
  kind: "unknown" as const,
  owner: null,
});

function issue(path: string, front: Front): RawIssueFile {
  return {
    path,
    project: "",
    kind: "issue",
    title: path,
    front,
    body: "",
    body_truncated: false,
    added_by: null,
  };
}

const D = "projects/design/issues";

describe("a parent named from the file or from the top (shown at read time on main)", () => {
  it("shows the link from the file when it's there, else the path from the top, and one in neither place as written", async () => {
    const stub = await constructed(
      repoStub(env, `record-parent-${Date.now()}`),
    );
    await stub.state(); // schema
    const out = await runInDurableObject(stub, (_: Repo, s) => {
      const sql: SqlStorage = s.storage.sql;
      sql.exec(
        "INSERT OR REPLACE INTO record_summary (id, githost, config_tree, config, body, tips, gen, computed_at) VALUES (1, 1, NULL, ?, '{}', '[]', 0, 0)",
        JSON.stringify({ keys: { issues: "issues/" }, warnings: [] }),
      );
      sql.exec(
        "INSERT OR REPLACE INTO record_projects (path, parent, last_at, body, doc) VALUES ('', NULL, 0, '{}', NULL)",
      );
      const stored = (path: string) =>
        sql
          .exec<{ parent: string | null }>(
            "SELECT parent FROM record_issues WHERE path = ?",
            path,
          )
          .one().parent;
      const shown = (path: string) => {
        const c = readConversation(sql, { kind: "file", path }, "");
        return c?.parent === null || c?.parent === undefined
          ? null
          : [c.parent.path, c.parent.found, c.parent.title];
      };
      const build = (files: RawIssueFile[], sha: string) =>
        applyIssues(
          sql,
          {},
          {
            mode: "page",
            next: null,
            truncated: false,
            sig: "s",
            built_from: sha,
            sources: {},
            at: 0,
            files,
          },
          who,
        );
      build(
        [
          issue(`${D}/heads.md`, { parent: `${D}/sweep.md` }),
          issue(`${D}/near.md`, { parent: "sweep.md" }),
          issue(`${D}/lost.md`, { parent: `${D}/gone.md` }),
          issue(`${D}/sweep.md`, {}),
        ],
        "c1",
      );
      const first = {
        heads: shown(`${D}/heads.md`),
        near: shown(`${D}/near.md`),
        lost: shown(`${D}/lost.md`),
        // Children key on the stored link: a parent found only from the top doesn't roll up here.
        headsStored: stored(`${D}/heads.md`),
      };
      // An issue at the link's own place: the link from the file wins.
      build(
        [
          issue(`${D}/heads.md`, { parent: `${D}/sweep.md` }),
          issue(`${D}/${D}/sweep.md`, {}),
          issue(`${D}/sweep.md`, {}),
        ],
        "c2",
      );
      return { first, both: shown(`${D}/heads.md`) };
    });
    expect(out.first).toEqual({
      heads: [`${D}/sweep.md`, true, `${D}/sweep.md`],
      near: [`${D}/sweep.md`, true, `${D}/sweep.md`],
      // Neither place: as written, never joined onto the file's folder.
      lost: [`${D}/gone.md`, false, null],
      headsStored: `${D}/${D}/sweep.md`,
    });
    expect(out.both).toEqual([
      `${D}/${D}/sweep.md`,
      true,
      `${D}/${D}/sweep.md`,
    ]);
  });
});
