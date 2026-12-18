// Commit emails to the accounts they name (src/lib/directory/people.ts), through the directory's
// real reads on a D1 over SQLite (packages/directory/test/sqlite-d1.ts), as the fronts read it.
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_IDS,
  BLOCK_SIZE,
  blockOf,
  reads,
  type D1Like,
} from "@githost/directory/read";
import { commitPeople, emailLogin } from "../src/lib/directory/people.ts";
import { SqliteD1 } from "../../../packages/directory/test/sqlite-d1.ts";

const ORIGIN = "https://githost.example";
const MIGRATIONS = join(
  import.meta.dirname,
  "../../../packages/directory/migrations/directory",
);
/** An agent of acme's: the first id of block 1 (blocks start at AGENT_IDS). */
const AGENT = AGENT_IDS + BLOCK_SIZE;

function directory(): SqliteD1 {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
      "(2, 'Ines', 'ines', 'User', 1), (3, 'acme', 'acme', 'Organization', 1), (4, 'bob', 'bob', 'User', 1);" +
      "INSERT INTO owner_redirects (login_lc, account_id, at) VALUES ('ines-old', 2, 1);" +
      `INSERT INTO id_blocks (b, owner_id) VALUES (${blockOf(AGENT)}, 3);` +
      `INSERT INTO agents (id, owner_id, name, name_lc) VALUES (${AGENT}, 3, 'builder', 'builder');`,
  );
  return d1;
}

void test("an email names a login only on this host's noreply addresses", () => {
  assert.deepEqual(emailLogin("1+Ines@noreply.githost.example", ORIGIN), {
    login: "ines",
    id: 1,
  });
  assert.deepEqual(emailLogin("ines@users.noreply.githost.example", ORIGIN), {
    login: "ines",
    id: undefined,
  });
  assert.deepEqual(emailLogin("ines@githost", ORIGIN), {
    login: "ines",
    id: undefined,
  });
  assert.equal(emailLogin("ines@noreply.elsewhere.example", ORIGIN), undefined);
  assert.equal(emailLogin("ines@example.com", ORIGIN), undefined);
  assert.equal(emailLogin("githost@githost", ORIGIN), undefined);
});

void test("people by login, through an old login, checked against the id; never an organization", async () => {
  const person = await commitPeople(reads(directory()), ORIGIN, [
    "2+ines@noreply.githost.example",
    "ines-old@noreply.githost.example",
    "9+ines@noreply.githost.example",
    "acme@noreply.githost.example",
    "nobody@noreply.githost.example",
    "bob@example.com",
  ]);
  assert.deepEqual(person("2+ines@noreply.githost.example"), {
    login: "Ines",
    id: 2,
    type: "User",
  });
  assert.deepEqual(person("ines-old@noreply.githost.example"), {
    login: "Ines",
    id: 2,
    type: "User",
  });
  assert.equal(person("9+ines@noreply.githost.example"), null);
  assert.equal(person("acme@noreply.githost.example"), null);
  assert.equal(person("nobody@noreply.githost.example"), null);
  assert.equal(person("bob@example.com"), null);
});

void test("an agent is a Bot when its owner has an agent of that name, with the address's id", async () => {
  // githost writes a scoped agent's `/` as `.` (docs/api/auth.md); the `/` form reads the same.
  const person = await commitPeople(reads(directory()), ORIGIN, [
    `${AGENT}+acme.builder@noreply.githost.example`,
    `${AGENT}+acme/builder@noreply.githost.example`,
    `${AGENT}+bob.builder@noreply.githost.example`,
    `${AGENT + BLOCK_SIZE}+acme.builder@noreply.githost.example`,
    `${AGENT}+builder@noreply.githost.example`,
  ]);
  for (const e of [
    `${AGENT}+acme.builder@noreply.githost.example`,
    `${AGENT}+acme/builder@noreply.githost.example`,
  ])
    assert.deepEqual(person(e), {
      login: "acme/builder",
      id: AGENT,
      type: "Bot",
      owner: { login: "acme", type: "Organization" },
    });
  // Another owner's name on acme's agent id, an id that isn't the agent's, and no owner at all.
  assert.equal(person(`${AGENT}+bob.builder@noreply.githost.example`), null);
  assert.equal(
    person(`${AGENT + BLOCK_SIZE}+acme.builder@noreply.githost.example`),
    null,
  );
  assert.equal(person(`${AGENT}+builder@noreply.githost.example`), null);
});

void test("no email of this host's asks the directory nothing", async () => {
  const d1 = directory();
  let asked = 0;
  const counting: D1Like = {
    withSession: () => {
      const s = d1.withSession();
      return {
        prepare: (sql) => (asked++, s.prepare(sql)),
        batch: (statements) => s.batch(statements),
        getBookmark: () => s.getBookmark(),
      };
    },
  };
  const person = await commitPeople(reads(counting), ORIGIN, [
    "a@example.com",
    "b@example.org",
  ]);
  assert.equal(person("a@example.com"), null);
  assert.equal(asked, 0);
});
