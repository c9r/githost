// Search per repository (src/search/repo.ts, migrations/search/0001-repo.sql): issue and comment
// text indexed by triggers below a watermark, a bounded backfill for rows from before the
// migration, the qualifiers over the Repo DO's own tables, and GET /search/issues and /commits
// needing repo:, with access checked inside each Repo DO call.
import { constructed } from "./construct";
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  ALL,
  FTS_PAGE,
  ftsBackfill,
  ftsReady,
  searchIssues,
} from "../src/search/repo";
import { ISSUE_FIELDS, parseMeta } from "../src/search/metaquery";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const page = { offset: 0, limit: 50, sort: undefined, order: "desc" as const };
const both = { issues: true, pulls: true };
const q = (s: string) =>
  parseMeta(s, ISSUE_FIELDS, ["title", "body", "comments"]);
const nums = (r: { rows: { number: number }[] }) =>
  r.rows.map((x) => x.number).sort((a, b) => a - b);

function issue(
  sql: SqlStorage,
  n: number,
  title: string,
  body = "",
  o: { author?: string; state?: string; pull?: boolean } = {},
) {
  sql.exec(
    "INSERT INTO issues (number, pull, title, body, author, author_kind, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'user', ?, ?, ?)",
    n,
    o.pull === true ? 1 : 0,
    title,
    body,
    o.author ?? "ann",
    o.state ?? "open",
    n,
    n,
  );
}
function comment(
  sql: SqlStorage,
  review: number,
  body: string,
  author = "bob",
) {
  sql.exec(
    "INSERT INTO comments (review, author, author_kind, body, revision, at) VALUES (?, ?, 'user', ?, 0, 0)",
    review,
    author,
    body,
  );
}
const integrity = (sql: SqlStorage) => {
  sql.exec("INSERT INTO issues_fts (issues_fts) VALUES ('integrity-check')");
  sql.exec(
    "INSERT INTO comments_fts (comments_fts) VALUES ('integrity-check')",
  );
};

describe("issue and comment text in the Repo DO", () => {
  it("indexes as rows are written, updated and deleted (a new repository needs no backfill)", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/sr-live")),
      (_: Repo, state) => {
        const sql = state.storage.sql;
        expect(ftsReady(sql)).toBe(true);
        issue(sql, 1, "Parser crashes on tabs", "steps to reproduce");
        issue(sql, 2, "Docs typo");
        comment(sql, 2, "the zebra paragraph is wrong");
        expect(nums(searchIssues(sql, q("parser"), both, page))).toEqual([1]);
        expect(nums(searchIssues(sql, q("zebra"), both, page))).toEqual([2]);
        expect(
          nums(searchIssues(sql, q("zebra in:title"), both, page)),
        ).toEqual([]);
        sql.exec(
          "UPDATE issues SET title = 'Lexer crashes on tabs' WHERE number = 1",
        );
        expect(nums(searchIssues(sql, q("parser"), both, page))).toEqual([]);
        expect(nums(searchIssues(sql, q("lexer"), both, page))).toEqual([1]);
        sql.exec("UPDATE comments SET body = 'fixed now' WHERE review = 2");
        expect(nums(searchIssues(sql, q("zebra"), both, page))).toEqual([]);
        sql.exec("DELETE FROM issues WHERE number = 1");
        expect(nums(searchIssues(sql, q("lexer"), both, page))).toEqual([]);
        integrity(sql);
      },
    );
  });

  it(
    "backfills rows from before the migration in bounded pages, never twice, with writes in between",
    { timeout: 120_000 },
    async () => {
      const stub = await constructed(repoStub(env, "acceptance/sr-backfill"));
      await runInDurableObject(stub, (_: Repo, state) => {
        const sql = state.storage.sql;
        // As the migration finds a repository with rows: watermark 0, nothing indexed.
        sql.exec(
          "UPDATE meta SET v = '0' WHERE k IN ('fts_issues_through', 'fts_comments_through')",
        );
        const n = FTS_PAGE + 500;
        for (let i = 1; i <= n; i++) issue(sql, i, `needle ${i}`, "");
        comment(sql, 7, "haystack");
        expect(ftsReady(sql)).toBe(false);
        expect(searchIssues(sql, q("needle"), both, page).total).toBe(0);
        // The first page: up to FTS_PAGE indexed; an update below and above the watermark.
        expect(ftsBackfill(sql)).toBe(false);
        expect(searchIssues(sql, q("needle"), both, page).total).toBe(FTS_PAGE);
        sql.exec("UPDATE issues SET title = 'moved 5' WHERE number = 5");
        sql.exec("UPDATE issues SET title = 'moved late' WHERE number = ?", n);
        issue(sql, n + 1, "needle new");
        expect(ftsBackfill(sql)).toBe(true);
        expect(
          sql
            .exec<{ v: string }>(
              "SELECT v FROM meta WHERE k = 'fts_issues_through'",
            )
            .one().v,
        ).toBe(String(ALL));
        expect(searchIssues(sql, q("needle"), both, page).total).toBe(
          n + 1 - 2,
        );
        expect(nums(searchIssues(sql, q("moved"), both, page))).toEqual([5, n]);
        expect(nums(searchIssues(sql, q("haystack"), both, page))).toEqual([7]);
        integrity(sql);
        // Then the alarm's pass has nothing to do.
        sql.exec("UPDATE meta SET v = '0' WHERE k = 'fts_comments_through'");
        sql.exec(
          "INSERT INTO comments_fts (comments_fts) VALUES ('delete-all')",
        );
      });
      // The alarm runs the pass ("search_fts").
      await runInDurableObject(stub, (_: Repo, state) =>
        state.storage.setAlarm(Date.now()),
      );
      await runDurableObjectAlarm(stub);
      await runInDurableObject(stub, (_: Repo, state) => {
        expect(ftsReady(state.storage.sql)).toBe(true);
        expect(
          nums(searchIssues(state.storage.sql, q("haystack"), both, page)),
        ).toEqual([7]);
      });
    },
  );

  it("filters by state, kind, people, labels and draft from the Repo DO's own tables", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/sr-quals")),
      (_: Repo, state) => {
        const sql = state.storage.sql;
        issue(sql, 1, "open issue", "cc @Dee please", { author: "Ann" });
        issue(sql, 2, "closed issue", "", { author: "bob", state: "closed" });
        issue(sql, 3, "a pull request", "", { author: "ann", pull: true });
        sql.exec(
          "INSERT INTO reviews (id, title, target, author, author_kind, state, head, revision, created_at, updated_at, draft) VALUES (3, 'a pull request', 'refs/heads/main', 'ann', 'user', 'open', 'x', 1, 3, 3, 1)",
        );
        sql.exec(
          "INSERT INTO pull_reviewers (pull, login, kind) VALUES (3, 'Cy', 'user')",
        );
        sql.exec(
          "INSERT INTO issue_assignees (issue, login, kind) VALUES (2, 'cy', 'user')",
        );
        sql.exec(
          "INSERT INTO labels (name, color, created_at) VALUES ('bug', 'f00', 0)",
        );
        sql.exec(
          "INSERT INTO issue_labels (issue, label) SELECT 1, id FROM labels WHERE name = 'bug'",
        );
        comment(sql, 2, "me too", "eve");
        const r = (s: string, k = both) =>
          nums(searchIssues(sql, q(s), k, page));
        expect(r("is:open")).toEqual([1, 3]);
        expect(r("is:closed")).toEqual([2]);
        expect(r("is:pr")).toEqual([3]);
        expect(r("author:ann")).toEqual([1, 3]);
        expect(r("assignee:cy")).toEqual([2]);
        expect(r("commenter:eve")).toEqual([2]);
        expect(r("mentions:dee")).toEqual([1]);
        expect(r("review-requested:cy")).toEqual([3]);
        expect(r("involves:cy")).toEqual([2, 3]);
        expect(r("label:BUG")).toEqual([1]);
        expect(r("no:label")).toEqual([2, 3]);
        expect(r("draft:true")).toEqual([3]);
        expect(r("is:draft")).toEqual([3]);
        // Only what the caller may read here.
        expect(r("author:ann", { issues: true, pulls: false })).toEqual([1]);
        expect(r("author:ann", { issues: false, pulls: true })).toEqual([3]);
        const row = searchIssues(sql, q("label:bug"), both, page).rows[0];
        expect(row).toMatchObject({
          labels: [{ name: "bug", color: "f00" }],
          state: "open",
          merged: 0,
        });
      },
    );
  });
});

describe("GET /search/issues and /search/commits need repo:", () => {
  it("answers 422 without repo:, with the scope hint; searches named repositories; refuses unreadable ones", async () => {
    await SELF.fetch("http://h/acceptance/agents", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ name: "sr-writer" }),
    });
    const w = await (
      await SELF.fetch("http://h/acceptance/agents", {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ name: "sr-outsider" }),
      })
    ).json<{ token: string }>();
    const writer = await (
      await SELF.fetch("http://h/acceptance/agents", {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ name: "sr-writer2" }),
      })
    ).json<{ token: string }>();
    expect(
      (
        await SELF.fetch("http://h/acceptance/repos", {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ name: "sr-api", writers: ["sr-writer2"] }),
        })
      ).status,
    ).toBe(201);
    const as = (t: string) => ({
      authorization: `Bearer ${t}`,
      "content-type": "application/json",
    });
    const made = await SELF.fetch(
      "http://h/api/v3/repos/acceptance/sr-api/issues",
      {
        method: "POST",
        headers: as(writer.token),
        body: JSON.stringify({ title: "Quokka sighting" }),
      },
    );
    expect(made.status).toBe(201);

    for (const kind of ["issues", "commits", "code"]) {
      const r = await SELF.fetch(`http://h/api/v3/search/${kind}?q=quokka`, {
        headers: as(writer.token),
      });
      expect(r.status, kind).toBe(422);
      const b = await r.json<{
        message: string;
        errors: {
          resource: string;
          field: string;
          code: string;
          message: string;
        }[];
      }>();
      expect(b.message).toBe("Validation Failed");
      const [err] = b.errors;
      if (err === undefined) throw new Error(`${kind}: no error in the 422`);
      expect(err).toMatchObject({
        resource: "Search",
        field: "q",
        code: "missing",
      });
      expect(err.message).toContain("repo:");
    }
    const ok = await SELF.fetch(
      "http://h/api/v3/search/issues?q=quokka+repo:acceptance/sr-api",
      { headers: as(writer.token) },
    );
    expect(ok.status).toBe(200);
    const body = await ok.json<{
      total_count: number;
      items: { title: string; repository: { full_name: string } }[];
    }>();
    expect(body.total_count).toBe(1);
    expect(body.items[0]).toMatchObject({
      title: "Quokka sighting",
      repository: { full_name: "acceptance/sr-api" },
    });
    // @me is the caller.
    const mine = await (
      await SELF.fetch(
        "http://h/api/v3/search/issues?q=author:@me+repo:sr-api",
        { headers: as(writer.token) },
      )
    ).json<{ total_count: number }>();
    expect(mine.total_count).toBe(1);
    // An outsider can't search it (422, as GitHub); a stranger is told it doesn't exist (404, as
    // its pages say); six repo: are too many.
    expect(
      (
        await SELF.fetch("http://h/api/v3/search/issues?q=quokka+repo:sr-api", {
          headers: as(w.token),
        })
      ).status,
    ).toBe(422);
    expect(
      (await SELF.fetch("http://h/api/v3/search/issues?q=quokka+repo:sr-api"))
        .status,
    ).toBe(404);
    const six = [1, 2, 3, 4, 5, 6].map((i) => `repo:r${i}`).join("+");
    expect(
      (
        await SELF.fetch(`http://h/api/v3/search/issues?q=x+${six}`, {
          headers: as(writer.token),
        })
      ).status,
    ).toBe(422);
  });
});
