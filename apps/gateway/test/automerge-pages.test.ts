// Pull requests past a page go on as `collab.mergeable` steps rather than being left out: the
// auto-merge scan a change makes (AUTO_MERGE_SCAN) and the refresh CI's checks make on a head
// (HEAD_CHECKS_PAGE) each work one page and queue the rest after its last id. tests/api's
// protection check shows the 21st waiting pull request merging over HTTP.
import { constructed } from "./construct";
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { actorOf } from "../src/events/emit";
import { AUTO_MERGE_SCAN, autoMergeDueWhere } from "../src/pulls/automerge";
import type { MergeableStep } from "../src/pulls/mergeable";
import { HEAD_CHECKS_PAGE, headChecksChanged } from "../src/pulls/store";
import type { Repo } from "../src/repo";

const SHA = "c".repeat(40);

/** `n` open pull requests from SHA into main, numbered 1..n, auto-merge on when `auto`. */
function seed(sql: SqlStorage, n: number, auto: boolean): void {
  for (let id = 1; id <= n; id++)
    sql.exec(
      "INSERT INTO reviews (id, title, target, author, author_kind, state, head, revision, created_at, updated_at, auto_merge) VALUES (?, 't', 'refs/heads/main', 'ann', 'user', 'open', ?, 1, 0, 0, ?)",
      id,
      SHA,
      auto
        ? JSON.stringify({ by: "ann", byKind: "user", method: "merge" })
        : null,
    );
}

/** The `collab.mergeable` steps queued so far. */
const steps = (sql: SqlStorage): MergeableStep[] =>
  sql
    .exec<{ payload: string }>(
      "SELECT payload FROM repo_events WHERE type = 'collab.mergeable' ORDER BY seq",
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as MergeableStep);

describe("auto-merge and head checks page past their first", () => {
  it("the auto-merge scan works AUTO_MERGE_SCAN and queues the rest after the last", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/am-pages")),
      (_: Repo, state) => {
        const sql = state.storage.sql;
        seed(sql, AUTO_MERGE_SCAN + 5, true);
        const a = actorOf("ann", "user");
        autoMergeDueWhere(sql, "all", 0, a);
        expect(steps(sql)).toEqual([
          { op: "auto", where: "all", after: AUTO_MERGE_SCAN },
        ]);
        // The next page is the last: no step more.
        autoMergeDueWhere(sql, "all", 0, a, AUTO_MERGE_SCAN);
        expect(steps(sql)).toHaveLength(1);
      },
    );
  });

  it("a head's checks refresh HEAD_CHECKS_PAGE pull requests and queue the rest after the last", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/head-pages")),
      (_: Repo, state) => {
        const sql = state.storage.sql;
        seed(sql, HEAD_CHECKS_PAGE + 5, false);
        headChecksChanged(sql, SHA);
        expect(steps(sql)).toEqual([
          { op: "head", sha: SHA, after: HEAD_CHECKS_PAGE },
        ]);
        headChecksChanged(sql, SHA, HEAD_CHECKS_PAGE);
        expect(steps(sql)).toHaveLength(1);
      },
    );
  });
});
