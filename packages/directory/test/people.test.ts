import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reads } from "../src/d1.ts";
import { commitPeople } from "../src/people.ts";
import { AGENT_IDS } from "../src/read.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");
const ORIGIN = "http://127.0.0.1:62799";
const SCOUT = AGENT_IDS + 1;

void describe("commit emails as accounts", () => {
  void it("reads a scoped agent's address back as the agent, in the form githost writes it", async () => {
    const d1 = new SqliteD1();
    assert.equal(d1.migrate(MIGRATIONS), DIRECTORY_MIGRATIONS.length);
    d1.db.exec(
      "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
        "(2, 'acceptance-agents', 'acceptance-agents', 'User', 10), (4, 'bob', 'bob', 'User', 12), (5, 'a.b', 'a.b', 'User', 13);" +
        "INSERT INTO id_blocks (b, owner_id) VALUES (1, 2);" +
        "INSERT INTO agents (id, owner_id, name, name_lc, retired_at) VALUES " +
        `(${String(SCOUT)}, 2, 'scout-R', 'scout-r', NULL), (${String(SCOUT + 1)}, 2, 'old', 'old', 5);`,
    );
    const emails = {
      // githost's own form: the id, and the login with its `/` as `.`.
      own: `${String(SCOUT)}+acceptance-agents.scout-R@noreply.127.0.0.1`,
      // GitHub's form, with the instance's port.
      users: `${String(SCOUT)}+acceptance-agents.scout-R@users.noreply.127.0.0.1:62799`,
      // No id: the login alone, dotted or slashed, and the older `@githost`.
      bare: "acceptance-agents.scout-R@users.noreply.127.0.0.1:62799",
      slashed: "acceptance-agents/scout-r@noreply.127.0.0.1",
      older: "acceptance-agents.scout-R@githost",
      // An id that isn't the agent's.
      wrongId: `${String(SCOUT + 5)}+acceptance-agents.scout-R@noreply.127.0.0.1`,
      // A retired agent's commits are still its own.
      retired: `${String(SCOUT + 1)}+acceptance-agents.old@noreply.127.0.0.1`,
      // Another host's.
      elsewhere: "acceptance-agents.scout-R@users.noreply.elsewhere.example",
      // A person, and a person whose login has a dot: a login, not an agent.
      person: "4+bob@noreply.127.0.0.1",
      dotted: "5+a.b@noreply.127.0.0.1",
    };
    const who = await commitPeople(reads(d1), ORIGIN, Object.values(emails));
    const owner = { login: "acceptance-agents", type: "User" };
    const scout = {
      login: "acceptance-agents/scout-R",
      id: SCOUT,
      type: "Bot",
      owner,
    };
    assert.deepEqual(who(emails.own), scout);
    assert.deepEqual(who(emails.users), scout);
    assert.deepEqual(who(emails.bare), scout);
    assert.deepEqual(who(emails.slashed), scout);
    assert.deepEqual(who(emails.older), scout);
    assert.equal(who(emails.wrongId), null);
    assert.deepEqual(who(emails.retired), {
      login: "acceptance-agents/old",
      id: SCOUT + 1,
      type: "Bot",
      owner,
    });
    assert.equal(who(emails.elsewhere), null);
    assert.deepEqual(who(emails.person), { login: "bob", id: 4, type: "User" });
    assert.deepEqual(who(emails.dotted), { login: "a.b", id: 5, type: "User" });
  });
});
