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
    await env.DB_ACCOUNTS.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...params)
      .all<{ detail: string }>()
  ).results.map((r) => r.detail);

/** Table scans in a plan: any SCAN but of a json_each list (the query's own parameters). */
const scans = (details: string[]) =>
  details.filter((d) => /^SCAN /.test(d) && !d.includes("json_each"));

const names = JSON.stringify(["ana", "bo"]);

describe("directory reads use an index", () => {
  it("every principals, repository and search query plans without a table scan", async () => {
    // The Registry brings DB_ACCOUNTS up to the bundled migrations on first use.
    const reg = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    await reg.accountsForWrite(["acceptance"]);
    const [count, page] = reposQueries({
      q: parseMeta("user:ana", REPO_FIELDS, ["name", "description"]),
      readable: "all",
      sort: undefined,
      order: "desc",
      offset: 0,
      limit: 10,
    });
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
    ];
    for (const [what, sql, params] of queries)
      expect(scans(await plan(sql, params)), what).toEqual([]);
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
