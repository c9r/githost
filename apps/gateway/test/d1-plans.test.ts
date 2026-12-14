// The directory's reads by index (issue agents-list-scans-accounts): each query a request path
// sends DB_ACCOUNTS is planned against the migrated schema, and none may scan a table. A scan of
// accounts or repos reads every row at any scale, on a single-threaded database.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { NAMED_REPOS } from "../src/auth/readable";
import {
  PRINCIPAL_ONE,
  PRINCIPALS_ALL,
  principalsShown,
} from "../src/events/tenant-reads";
import { directoryReposSql } from "../src/registry-client";
import { parseMeta, REPO_FIELDS } from "../src/search/metaquery";
import { reposQueries } from "../src/search/repos";

const plan = async (sql: string, params: unknown[]) =>
  (
    await env.accounts
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...params)
      .all<{ detail: string }>()
  ).results.map((r) => r.detail);

/**
 * Table scans in a plan: any SCAN but of a json_each list (the query's own parameters), of a
 * search's bounded walk (`cand`, LIMIT DIRECTORY_WALK, as `c`) or bounded count (a subquery
 * with its own LIMIT, over a constant row), of the walk's own index
 * (repo_recency_at, read in order and stopped by the LIMIT), or of repos_fts by a MATCH
 * constraint (an FTS5 index lookup, whose idxStr carries `M`).
 */
const scans = (details: string[]) =>
  details.filter(
    (d) =>
      /^SCAN /.test(d) &&
      !d.includes("json_each") &&
      !/^SCAN (c|cand|CONSTANT ROW|\(subquery-\d+\))$/.test(d) &&
      d !== "SCAN repo_recency USING COVERING INDEX repo_recency_at" &&
      !/^SCAN (x|repos_fts) VIRTUAL TABLE INDEX \d+:=?M/.test(d),
  );

const names = JSON.stringify(["ana", "bo"]);

describe("directory reads use an index", () => {
  it("every principals, repository and search query plans without a table scan", async () => {
    // The Registry brings DB_ACCOUNTS up to the bundled migrations on first use.
    const reg = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    await reg.accountsForWrite(["acceptance"]);
    const search = (text: string, sort?: string) =>
      reposQueries({
        q: parseMeta(text, REPO_FIELDS, ["name", "description"]),
        readable: "all",
        sort,
        order: "desc",
        offset: 0,
        limit: 10,
      });
    const [count, page] = search("user:ana");
    // A site administrator's search over the whole directory: no qualifier, a text, a range.
    const [allCount, allPage] = search("");
    const [textCount, textPage] = search("atlas");
    const [textByRecency] = search("atlas", "updated").slice(1);
    const [rangeCount, rangePage] = search("pushed:>2020-01-01");
    const queries: [string, string, unknown[]][] = [
      ["principals, every page", PRINCIPALS_ALL, ["", 100]],
      ["one principal", PRINCIPAL_ONE, ["ana"]],
      ["a tenant's page", principalsShown("open"), [names, ""]],
      [
        "a tenant's page, bounded",
        principalsShown("through"),
        [names, "", "m"],
      ],
      ["one of a tenant's", principalsShown("only"), [names, "", "ana"]],
      ["named repositories", NAMED_REPOS, [names]],
      ["the directory's repositories", directoryReposSql(false), ["", 100]],
      [
        "named directory repositories",
        directoryReposSql(true),
        ["", names, 100],
      ],
      ["search by owner, count", count.sql, count.params],
      ["search by owner, page", page.sql, page.params],
      ["search everything, count", allCount.sql, allCount.params],
      ["search everything, page", allPage.sql, allPage.params],
      ["search a text, count", textCount.sql, textCount.params],
      ["search a text, page", textPage.sql, textPage.params],
      [
        "search a text by recency, page",
        textByRecency?.sql ?? "",
        textByRecency?.params ?? [],
      ],
      ["search a range, count", rangeCount.sql, rangeCount.params],
      ["search a range, page", rangePage.sql, rangePage.params],
    ];
    for (const [what, sql, params] of queries)
      expect(scans(await plan(sql, params)), what).toEqual([]);
    // The check sees a scan where there is one: the directory search's count before
    // admin-repo-search-scans-directory, and the agents page's query before this issue.
    expect(
      scans(
        await plan(
          "SELECT count(*) AS n FROM repo_facts f JOIN repos r ON r.id = f.id",
          [],
        ),
      ),
    ).not.toEqual([]);
    // The check sees a scan where there is one: the agents page's query before this issue.
    expect(
      scans(
        await plan(
          "SELECT name FROM agents a WHERE lower(a.name) IN (SELECT value FROM json_each(?)) OR (a.admin = 1 AND lower(a.name) > ?)",
          [names, ""],
        ),
      ),
    ).toEqual(["SCAN accounts"]);
  });
});
