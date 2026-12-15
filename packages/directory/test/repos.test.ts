import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createAccount } from "../src/accounts.ts";
import { Conflict, Refused, reads, type Writer } from "../src/d1.ts";
import { repoByName, tenantsOf } from "../src/read.ts";
import {
  SWEEP_AFTER_MS,
  SWEEP_ROWS,
  claimRepo,
  finishRepos,
  markDeleting,
  moveRepo,
  releaseRepo,
  renameRepo,
  settleRepo,
  sweep,
  unmarkDeleting,
  unsettledRepos,
  type UnsettledRepo,
} from "../src/repos.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

async function fresh(): Promise<{ d1: SqliteD1; w: Writer; octo: number }> {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  const w = { reads: reads(d1), expected: DIRECTORY_MIGRATIONS.length };
  const { id } = await createAccount(w, { login: "octo", type: "User" });
  return { d1, w, octo: id };
}

const count = (d1: SqliteD1, sql: string): number => {
  const [row] = d1.db.prepare(sql).all();
  return Number(row?.n);
};

/** A ready repository's id. */
async function ready(
  w: Writer,
  ownerId: number,
  name: string,
): Promise<number> {
  const made = await claimRepo(w, { ownerId, name });
  assert.ok("id" in made);
  assert.equal(await settleRepo(w, made.id), true);
  return made.id;
}

void describe("repositories' writes", () => {
  void it("claims pending with the owner's tenant, readable once settled", async () => {
    const { w, octo } = await fresh();
    const made = await claimRepo(w, { ownerId: octo, name: "Cat" });
    assert.ok("id" in made);
    assert.equal(made.tenant, octo);
    assert.equal(
      await repoByName(w.reads, "octo", "cat"),
      undefined,
      "pending",
    );
    assert.equal(await settleRepo(w, made.id), true);
    assert.equal(
      await settleRepo(w, made.id),
      false,
      "a repeat changes nothing",
    );
    assert.equal((await repoByName(w.reads, "octo", "CAT"))?.id, made.id);
    const t = await tenantsOf(w.reads, [], [made.id]);
    assert.deepEqual([...t.repos], [[made.id, octo]]);
  });

  void it("refuses a taken name whole, and one of two claims at a name", async () => {
    const { d1, w, octo } = await fresh();
    await ready(w, octo, "cat");
    await assert.rejects(
      claimRepo(w, { ownerId: octo, name: "CAT" }),
      (e) => e instanceof Conflict && e.on === "repos.owner_id, repos.name_lc",
    );
    const out = await Promise.allSettled([
      claimRepo(w, { ownerId: octo, name: "dog" }),
      claimRepo(w, { ownerId: octo, name: "Dog" }),
    ]);
    assert.deepEqual(
      out.map((o) => o.status),
      ["fulfilled", "rejected"],
    );
    assert.equal(count(d1, "SELECT count(*) AS n FROM repos"), 2);
    assert.equal(
      count(d1, "SELECT count(*) AS n FROM repo_tenants"),
      2,
      "nothing half-written",
    );
  });

  void it("refuses past the plan's limit and for no owner, writing nothing", async () => {
    const { d1, w, octo } = await fresh();
    await ready(w, octo, "one");
    assert.deepEqual(
      await claimRepo(w, { ownerId: octo, name: "two", max: 1 }),
      {
        error: "limit",
      },
    );
    assert.deepEqual(await claimRepo(w, { ownerId: 999, name: "two" }), {
      error: "no owner",
    });
    assert.equal(count(d1, "SELECT count(*) AS n FROM repos"), 1);
  });

  void it("renames with a redirect the reads follow, and a create at the old name ends it", async () => {
    const { d1, w, octo } = await fresh();
    const id = await ready(w, octo, "kitten");
    assert.equal(await renameRepo(w, id, "Cat"), true);
    assert.equal(
      await renameRepo(w, id, "Cat"),
      false,
      "a repeat changes nothing",
    );
    const old = await repoByName(w.reads, "octo", "kitten");
    assert.deepEqual([old?.id, old?.name, old?.redirected], [id, "Cat", true]);

    // A refused claim leaves the redirect; a claim that lands ends it.
    await claimRepo(w, { ownerId: octo, name: "kitten", max: 1 });
    assert.equal(count(d1, "SELECT count(*) AS n FROM repo_redirects"), 1);
    const newer = await ready(w, octo, "Kitten");
    assert.equal(count(d1, "SELECT count(*) AS n FROM repo_redirects"), 0);
    assert.equal((await repoByName(w.reads, "octo", "kitten"))?.id, newer);
  });

  void it("deletes by id: release frees the name and leaves a newer repository alone", async () => {
    const { d1, w, octo } = await fresh();
    const id = await ready(w, octo, "cat");
    await renameRepo(w, id, "dog");
    assert.equal(
      await releaseRepo(w, id),
      false,
      "a ready repository isn't released",
    );
    assert.equal(await markDeleting(w, id), true);
    assert.equal(await markDeleting(w, id), false);
    assert.equal(await unmarkDeleting(w, id), true);
    assert.equal(await unmarkDeleting(w, id), false);
    assert.equal(await markDeleting(w, id), true);
    assert.equal(await releaseRepo(w, id), true);
    assert.equal(await releaseRepo(w, id), false, "a repeat changes nothing");
    assert.equal(count(d1, "SELECT count(*) AS n FROM repo_redirects"), 0);
    assert.equal(count(d1, "SELECT count(*) AS n FROM repo_tenants"), 0);
    const newer = await ready(w, octo, "dog");
    assert.notEqual(newer, id);
    assert.equal(await releaseRepo(w, id), false);
    assert.equal((await repoByName(w.reads, "octo", "dog"))?.id, newer);
  });

  void it("moves a repository to another owner and tenant, leaving a redirect", async () => {
    const { w, octo } = await fresh();
    const acme = await createAccount(w, {
      login: "acme",
      type: "Organization",
    });
    const id = await ready(w, octo, "cat");
    assert.equal(await moveRepo(w, id, acme.id, acme.tenant), true);
    assert.equal(
      await moveRepo(w, id, acme.id, acme.tenant),
      false,
      "a repeat changes nothing",
    );
    const moved = await repoByName(w.reads, "acme", "cat");
    assert.equal(moved?.id, id);
    assert.equal((await repoByName(w.reads, "octo", "cat"))?.owner, "acme");
    assert.deepEqual(
      [...(await tenantsOf(w.reads, [], [id])).repos],
      [[id, acme.id]],
    );
    await assert.rejects(
      moveRepo(w, id, 999, 999),
      (e) => e instanceof Refused && e.reason === "stale",
    );
    const other = await ready(w, octo, "cat");
    await assert.rejects(moveRepo(w, other, acme.id, acme.tenant), Conflict);
  });
});

void describe("the sweep", () => {
  void it("finishes at most SWEEP_ROWS rows past SWEEP_AFTER_MS, oldest first", async () => {
    const { d1, w, octo } = await fresh();
    const t0 = 1_000_000;
    const ids: number[] = [];
    for (let i = 0; i < SWEEP_ROWS + 3; i++) {
      const made = await claimRepo(
        w,
        { ownerId: octo, name: "p" + String(i) },
        t0 + i,
      );
      assert.ok("id" in made);
      ids.push(made.id);
    }
    const doomed = await ready(w, octo, "doomed");
    await markDeleting(w, doomed, t0 - 1);
    const fresher = await claimRepo(
      w,
      { ownerId: octo, name: "fresh" },
      t0 + SWEEP_AFTER_MS,
    );
    assert.ok("id" in fresher);

    const now = t0 + SWEEP_AFTER_MS + 100;
    const rows = await unsettledRepos(w.reads, now);
    assert.equal(rows.length, SWEEP_ROWS);
    assert.equal(
      rows[0]?.id,
      doomed,
      "deleting rows aren't starved by pending ones",
    );
    assert.ok(rows.every((r) => r.id !== fresher.id));

    const seen: UnsettledRepo[] = [];
    const out = await sweep(
      w,
      {
        initialized: (r) => {
          seen.push(r);
          return Promise.resolve(r.id % 2 === 0);
        },
        deleteRepo: (r) => {
          seen.push(r);
          return Promise.resolve("deleted");
        },
      },
      now,
    );
    assert.equal(seen.length, SWEEP_ROWS, "one call a row, no more");
    assert.equal(out.settled + out.released, SWEEP_ROWS);
    assert.equal(out.left, 0);
    assert.equal(
      count(d1, "SELECT count(*) AS n FROM repos WHERE id = " + String(doomed)),
      0,
    );
    const left = await unsettledRepos(w.reads, now);
    assert.deepEqual(
      left.map((r) => r.id),
      ids.slice(SWEEP_ROWS - 1),
    );
  });

  void it("leaves a busy delete, and settles nothing a request already finished", async () => {
    const { w, octo } = await fresh();
    const id = await ready(w, octo, "busy");
    await markDeleting(w, id, 0);
    const out = await sweep(
      w,
      {
        initialized: () => Promise.resolve(true),
        deleteRepo: () => Promise.resolve("busy"),
      },
      SWEEP_AFTER_MS + 1,
    );
    assert.deepEqual(out, { settled: 0, released: 0, left: 1 });
    // A late release after the request made it ready again changes nothing.
    await unmarkDeleting(w, id);
    await finishRepos(w, [], [id]);
    assert.equal((await repoByName(w.reads, "octo", "busy"))?.id, id);
  });
});
