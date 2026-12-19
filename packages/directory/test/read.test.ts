import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reads, Conflict, Refused, type Query, type Reads } from "../src/d1.ts";
import { write, refuse } from "../src/write.ts";
import {
  AGENT_IDS,
  accountByLogin,
  accountsByIds,
  accountsByLogins,
  accountsPage,
  agentsPage,
  MAX_NAMED,
  namedByIds,
  namedByIdsWithRepos,
  ownerRepos,
  ownersOfAgents,
  peopleAbove,
  repoAndLogins,
  repoByName,
  reposByIds,
  siteAdminsBetween,
  tenantsOf,
  TooMany,
} from "../src/read.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

function fresh(): { d1: SqliteD1; r: Reads } {
  const d1 = new SqliteD1();
  assert.equal(d1.migrate(MIGRATIONS), DIRECTORY_MIGRATIONS.length);
  return { d1, r: reads(d1) };
}

function seed(d1: SqliteD1): void {
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
      "(2, 'Octo', 'octo', 'User', 10), (3, 'acme', 'acme', 'Organization', 11), (4, 'bob', 'bob', 'User', 12);" +
      "INSERT INTO owner_redirects (login_lc, account_id, at) VALUES ('octocat', 2, 1);" +
      "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES " +
      "(10, 2, 'Cat', 'cat', 20, 'ready', 20), (11, 2, 'dog', 'dog', 21, 'pending', 21), " +
      "(12, 3, 'site', 'site', 22, 'ready', 22), (13, 2, 'ant', 'ant', 23, 'ready', 23);" +
      "INSERT INTO repo_redirects (owner_id, name_lc, repo_id, at) VALUES (2, 'kitten', 10, 1);" +
      "INSERT INTO account_tenants (id, tenant) VALUES (2, 2), (3, 3);" +
      "INSERT INTO repo_tenants (id, tenant) VALUES (10, 2), (12, 3);" +
      "INSERT INTO id_blocks (b, owner_id) VALUES (1, 3);",
  );
}

void describe("the directory's reads", () => {
  void it("finds accounts by id and by login in any case, and through an old login", async () => {
    const { d1, r } = fresh();
    seed(d1);
    const byId = await accountsByIds(r, [2, 3, 99, 2]);
    assert.deepEqual(
      [...byId.keys()].sort((a, b) => a - b),
      [2, 3],
    );
    assert.equal(byId.get(2)?.login, "Octo");
    const byLogin = await accountsByLogins(r, ["OCTO", "octocat", "nobody"]);
    assert.equal(byLogin.get("octo")?.id, 2);
    assert.equal(byLogin.get("octocat")?.login, "Octo");
    assert.equal(byLogin.has("nobody"), false);
    assert.equal((await accountByLogin(r, "Acme"))?.type, "Organization");
    assert.equal((await accountByLogin(r, "acceptance"))?.id, 1);
  });

  void it("finds a ready repository by owner and name, old names included", async () => {
    const { d1, r } = fresh();
    seed(d1);
    const cat = await repoByName(r, "OCTO", "cat");
    assert.ok(cat !== undefined);
    assert.equal(cat.id, 10);
    assert.equal(cat.owner, "Octo");
    assert.equal(cat.redirected, false);
    assert.equal((await repoByName(r, "octocat", "Cat"))?.id, 10);
    const old = await repoByName(r, "octo", "kitten");
    assert.ok(old !== undefined);
    assert.equal(old.id, 10);
    assert.equal(old.redirected, true);
    assert.equal(await repoByName(r, "octo", "dog"), undefined, "pending");
    assert.equal(await repoByName(r, "acme", "cat"), undefined);
    assert.deepEqual(
      [...(await reposByIds(r, [10, 11, 12])).keys()].sort((a, b) => a - b),
      [10, 12],
    );
  });

  void it("answers a write's repository and the people and agents it names, in one batch", async () => {
    const { d1, r } = fresh();
    seed(d1);
    d1.db.exec(
      "INSERT INTO agents (id, owner_id, name, name_lc, retired_at) VALUES " +
        `(${String(AGENT_IDS + 1)}, 2, 'Scout', 'scout', NULL), (${String(AGENT_IDS + 2)}, 2, 'old', 'old', 5);`,
    );
    const names = await repoAndLogins(r, "octocat", "kitten", [
      "BOB",
      "octo/scout",
      "octo/old",
      "nobody",
      "bob",
    ]);
    assert.ok(names.repo !== undefined);
    assert.equal(names.repo.id, 10);
    assert.equal(names.repo.redirected, true);
    assert.deepEqual([...names.accounts.keys()].sort(), ["bob"]);
    assert.equal(names.accounts.get("bob")?.id, 4);
    assert.deepEqual([...names.agents.keys()], ["octo/scout"]);
    assert.equal(names.agents.get("octo/scout")?.id, AGENT_IDS + 1);
    const none = await repoAndLogins(r, "octo", "dog", []);
    assert.equal(none.repo, undefined, "pending");
    assert.equal(none.accounts.size + none.agents.size, 0);
    await assert.rejects(
      repoAndLogins(
        r,
        "octo",
        "cat",
        Array.from({ length: 101 }, (_, i) => "u" + String(i)),
      ),
      TooMany,
    );
  });

  void it("pages an owner's repositories and the accounts by name", async () => {
    const { d1, r } = fresh();
    seed(d1);
    const p1 = await ownerRepos(r, 2, "", 1);
    assert.deepEqual(
      p1.items.map((x) => x.name),
      ["ant"],
    );
    assert.equal(p1.next, "ant");
    const p2 = await ownerRepos(r, 2, "ant", 1);
    assert.deepEqual(
      p2.items.map((x) => x.name),
      ["Cat"],
    );
    assert.equal(p2.next, undefined);
    const users = await accountsPage(r, "", 10, "User");
    assert.deepEqual(
      users.items.map((x) => x.login),
      ["bob", "Octo"],
    );
  });

  void it("lists every live agent by owner/name, a page at a time", async () => {
    const { d1, r } = fresh();
    seed(d1);
    d1.db.exec(
      "INSERT INTO agents (id, owner_id, name, name_lc, retired_at) VALUES " +
        "(1099511627777, 2, 'Scout', 'scout', NULL), (1099511627778, 2, 'builder', 'builder', 50), " +
        "(1099511627779, 3, 'ci', 'ci', NULL), (1099511627780, 4, 'zed', 'zed', NULL);",
    );
    const seen: string[] = [];
    let after = "";
    for (let i = 0; i < 10; i++) {
      const page = await agentsPage(r, after, 1);
      seen.push(...page.items.map((a) => a.login));
      if (page.next === undefined) break;
      after = page.next;
    }
    // Octo's builder is retired: history names it, the list doesn't.
    assert.deepEqual(seen, ["acme/ci", "bob/zed", "Octo/Scout"]);
    const all = await agentsPage(r, "", 10);
    assert.equal(all.next, undefined);
    assert.deepEqual(
      all.items.map((a) => [a.login, a.ownerType, a.retiredAt]),
      [
        ["acme/ci", "Organization", undefined],
        ["bob/zed", "User", undefined],
        ["Octo/Scout", "User", undefined],
      ],
    );
    // A key past an owner's last agent goes on to the next owner.
    assert.deepEqual(
      (await agentsPage(r, "octo/builder", 10)).items.map((a) => a.login),
      ["Octo/Scout"],
    );
  });

  void it("counts each account's ready repositories on the administrators' list, as each repository moves", async () => {
    const { d1, r } = fresh();
    seed(d1);
    const counts = async (): Promise<Record<string, number>> =>
      Object.fromEntries(
        (await accountsPage(r, "", 10)).items.map((a) => [
          a.login,
          a.reposCount,
        ]),
      );
    // Octo's pending one isn't counted.
    assert.deepEqual(await counts(), {
      acceptance: 0,
      acme: 1,
      bob: 0,
      Octo: 2,
    });
    // Ready, transferred, in its restore window, and gone.
    d1.db.exec("UPDATE repos SET state = 'ready' WHERE id = 11");
    d1.db.exec("UPDATE repos SET owner_id = 3 WHERE id = 13");
    d1.db.exec("UPDATE repos SET state = 'deleted' WHERE id = 10");
    d1.db.exec("DELETE FROM repos WHERE id = 12");
    assert.deepEqual(await counts(), {
      acceptance: 0,
      acme: 1,
      bob: 0,
      Octo: 1,
    });
    // A name change touches no count.
    d1.db.exec("UPDATE repos SET name = 'Dog', name_lc = 'dog' WHERE id = 11");
    d1.db.exec("UPDATE repos SET state = 'ready' WHERE id = 10");
    assert.deepEqual(await counts(), {
      acceptance: 0,
      acme: 1,
      bob: 0,
      Octo: 2,
    });
  });

  void it("answers the site administrators in a range of logins, by login", async () => {
    const { d1, r } = fresh();
    seed(d1);
    d1.db.exec("UPDATE accounts SET site_admin = 1 WHERE id IN (2, 4)");
    const logins = async (after: string, through: string | null) =>
      (await siteAdminsBetween(r, after, through, 10)).map((a) => a.login);
    assert.deepEqual(await logins("", null), ["bob", "Octo"]);
    // After is exclusive, through inclusive, both case-insensitive.
    assert.deepEqual(await logins("bob", null), ["Octo"]);
    assert.deepEqual(await logins("", "BOB"), ["bob"]);
    assert.deepEqual(await logins("c", "n"), []);
  });

  void it("answers tenants and owned agents' owners", async () => {
    const { d1, r } = fresh();
    seed(d1);
    const t = await tenantsOf(r, [2, 3, 4], [10, 12]);
    assert.deepEqual(
      [...t.accounts],
      [
        [2, 2],
        [3, 3],
      ],
    );
    assert.deepEqual(
      [...t.repos],
      [
        [10, 2],
        [12, 3],
      ],
    );
    const owners = await ownersOfAgents(r, [
      AGENT_IDS + 1024 + 5,
      AGENT_IDS + 7,
      2,
    ]);
    assert.deepEqual([...owners], [[AGENT_IDS + 1024 + 5, 3]]);
  });

  void it("names a page's people past MAX_LOOKUP in one batch, and refuses past MAX_NAMED", async () => {
    const { d1, r } = fresh();
    const rows = Array.from(
      { length: 150 },
      (_, i) =>
        `(${String(100 + i)}, 'u${String(i)}', 'u${String(i)}', 'User', 1)`,
    );
    d1.db.exec(
      "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
        rows.join(", "),
    );
    const before = d1.withSession().getBookmark();
    const named = await namedByIds(
      r,
      Array.from({ length: 150 }, (_, i) => 100 + i),
    );
    assert.equal(named.accounts.size, 150);
    // One batch: one subrequest, whatever the count.
    assert.equal(Number(d1.withSession().getBookmark()) - Number(before), 1);
    await assert.rejects(
      namedByIds(
        r,
        Array.from({ length: MAX_NAMED + 1 }, (_, i) => i + 1),
      ),
      TooMany,
    );
  });

  void it("names people, agents and repositories in one batch, and leaves out what isn't there", async () => {
    const { d1, r } = fresh();
    d1.db.exec(
      "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (100, 'ada', 'ada', 'User', 1), (101, 'geo', 'geo', 'Organization', 1)",
    );
    d1.db.exec(
      "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (900, 101, 'Atlas', 'atlas', 1, 'ready', 1)",
    );
    const before = d1.withSession().getBookmark();
    const named = await namedByIdsWithRepos(r, [100, 100, 555], [900, 901]);
    assert.equal(Number(d1.withSession().getBookmark()) - Number(before), 1);
    assert.deepEqual([...named.accounts.keys()], [100]);
    assert.deepEqual(
      [...named.repos].map(([id, x]) => [id, x.owner, x.ownerType, x.name]),
      [[900, "geo", "Organization", "Atlas"]],
    );
  });

  void it("refuses more than 100 at once, never cutting", async () => {
    const { r } = fresh();
    await assert.rejects(
      accountsByIds(
        r,
        Array.from({ length: 101 }, (_, i) => i + 1),
      ),
      TooMany,
    );
  });
});

void describe("writes", () => {
  void it("runs a batch as one transaction and maps UNIQUE and refusals", async () => {
    const { r } = fresh();
    const w = { reads: r, expected: DIRECTORY_MIGRATIONS.length };
    const insert: Query<{ id: number }[]> = {
      sql: "INSERT INTO accounts (login, login_lc, type, created_at) VALUES (?, ?, 'User', 1) RETURNING id",
      params: ["eve", "eve"],
    };
    const [made] = await write(w, [insert]);
    assert.equal(made.length, 1);
    assert.equal(r.writes, 1);
    await assert.rejects(
      write(w, [
        {
          sql: "INSERT INTO accounts (login, login_lc, type, created_at) VALUES ('Eve', 'eve', 'User', 1)",
          params: [],
        },
      ]),
      (e) => e instanceof Conflict && e.on === "accounts.login_lc",
    );
    await assert.rejects(
      write(w, [
        {
          sql: "INSERT INTO accounts (login, login_lc, type, created_at) VALUES ('zed', 'zed', 'User', 1)",
          params: [],
        },
        refuse("claimed", "1 = 1"),
      ]),
      (e) => e instanceof Refused && e.reason === "claimed",
    );
    assert.equal(await accountByLogin(r, "zed"), undefined, "rolled back");
  });

  void it("refuses to write while D1 is behind the code's migrations", async () => {
    const { d1, r } = fresh();
    await assert.rejects(
      write({ reads: r, expected: DIRECTORY_MIGRATIONS.length + 1 }, []),
      (e) => e instanceof Refused && e.reason === "upgrading",
    );
    d1.db.exec("DROP TABLE d1_migrations");
    await assert.rejects(
      write({ reads: r, expected: 1 }, []),
      (e) => e instanceof Refused && e.reason === "upgrading",
    );
  });

  void it("finds the people above an agent, nearest first, then its owner, none revoked or retired", async () => {
    const { d1, r } = fresh();
    seed(d1);
    const A = AGENT_IDS;
    // acme (3) owns a lead made by Octo (2), and a worker made by the lead. bob (4) owns one he made.
    d1.db.exec(
      "INSERT INTO agents (id, owner_id, name, name_lc, maker_id) VALUES " +
        `(${A + 1}, 3, 'lead', 'lead', 2), (${A + 2}, 3, 'worker', 'worker', ${A + 1}), ` +
        `(${A + 3}, 4, 'mine', 'mine', 4);`,
    );
    assert.deepEqual(await peopleAbove(r, A + 2, 2), [
      { id: 2, login: "Octo" },
    ]);
    // A person owner comes after the makers, once.
    assert.deepEqual(await peopleAbove(r, A + 3, 2), [{ id: 4, login: "bob" }]);
    d1.db.exec(`UPDATE agents SET owner_id = 4 WHERE id = ${A + 2}`);
    assert.deepEqual(await peopleAbove(r, A + 2, 2), [
      { id: 2, login: "Octo" },
      { id: 4, login: "bob" },
    ]);
    assert.deepEqual(await peopleAbove(r, A + 2, 1), [
      { id: 2, login: "Octo" },
    ]);
    // A revoked person isn't one; a retired agent has nobody.
    d1.db.exec("UPDATE accounts SET revoked = 1 WHERE id = 2");
    assert.deepEqual(await peopleAbove(r, A + 2, 2), [{ id: 4, login: "bob" }]);
    d1.db.exec(`UPDATE agents SET retired_at = 1 WHERE id = ${A + 2}`);
    assert.deepEqual(await peopleAbove(r, A + 2, 2), []);
    assert.deepEqual(await peopleAbove(r, 2, 2), []);
  });
});
