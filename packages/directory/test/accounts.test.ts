import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createAccount,
  exportAccounts,
  renameAccount,
  setCreator,
  setRetired,
  setRevoked,
  takeIdBlock,
  putAgent,
  retireAgent,
  markAgent,
  joinKeyByLoginQuery,
  takeJoinClaim,
  releaseJoinClaims,
} from "../src/accounts.ts";
import { Conflict, primary, reads } from "../src/d1.ts";
import { type Writer } from "../src/write.ts";
import {
  AGENT_IDS,
  GITHOST_ID,
  JOB_ID,
  MODS_ID,
  BLOCK_SIZE,
  LEGACY_AGENT_IDS,
  MAX_ID_BLOCKS,
  accountByLogin,
  accountsByIds,
  ownersOfAgents,
  standIns,
  messageSender,
  namedByIds,
  agentsByLogins,
  agentsPage,
  assignable,
  assignableQuery,
  builtinBot,
  isBuiltinLogin,
  tenantsOf,
} from "../src/read.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

function fresh(): { d1: SqliteD1; w: Writer } {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  return { d1, w: { reads: reads(d1), expected: DIRECTORY_MIGRATIONS.length } };
}

const count = (d1: SqliteD1, sql: string): number => {
  const [row] = d1.db.prepare(sql).all();
  return Number(row?.n);
};

void describe("accounts' writes", () => {
  void it("claims an account with its own tenant, and refuses a taken login whole", async () => {
    const { d1, w } = fresh();
    const made = await createAccount(w, { login: "Octo", type: "User" }, 5);
    assert.equal(made.tenant, made.id);
    const org = await createAccount(w, {
      login: "acme",
      type: "Organization",
      creatorId: made.id,
    });
    const kinds = d1.db
      .prepare("SELECT id, kind FROM tenants ORDER BY id")
      .all();
    assert.deepEqual(
      kinds.map((k) => [k.id, k.kind]),
      [
        [1, "org"],
        [made.id, "person"],
        [org.id, "org"],
      ],
    );
    const t = await tenantsOf(w.reads, [made.id, org.id], []);
    assert.deepEqual(
      [...t.accounts],
      [
        [made.id, made.id],
        [org.id, org.id],
      ],
    );
    const before = count(d1, "SELECT count(*) AS n FROM tenants");
    await assert.rejects(
      createAccount(w, { login: "OCTO", type: "Organization" }),
      (e) => e instanceof Conflict && e.on === "accounts.login_lc",
    );
    assert.equal(
      count(d1, "SELECT count(*) AS n FROM tenants"),
      before,
      "nothing half-written",
    );
    assert.equal(
      count(d1, "SELECT count(*) AS n FROM account_tenants"),
      before,
    );
    assert.equal((await accountByLogin(w.reads, "octo"))?.type, "User");
  });

  void it("lets only one of two claims at one login through", async () => {
    const { w } = fresh();
    const out = await Promise.allSettled([
      createAccount(w, { login: "twin", type: "User" }),
      createAccount(w, { login: "Twin", type: "Organization" }),
    ]);
    assert.deepEqual(
      out.map((o) => o.status),
      ["fulfilled", "rejected"],
    );
    const lost = out[1];
    assert.ok(lost.status === "rejected" && lost.reason instanceof Conflict);
  });

  void it("renames with a redirect the reads follow, and a create at the old login ends it", async () => {
    const { d1, w } = fresh();
    const { id } = await createAccount(w, { login: "octocat", type: "User" });
    assert.equal(await renameAccount(w, id, "Octo"), 1);
    assert.equal(
      await renameAccount(w, id, "Octo"),
      undefined,
      "a repeat changes nothing",
    );
    const viaOld = await accountByLogin(w.reads, "OctoCat");
    assert.deepEqual(
      [viaOld?.id, viaOld?.login, viaOld?.loginV],
      [id, "Octo", 1],
    );

    const other = await createAccount(w, {
      login: "octocat",
      type: "Organization",
    });
    assert.equal((await accountByLogin(w.reads, "octocat"))?.id, other.id);
    assert.equal(count(d1, "SELECT count(*) AS n FROM owner_redirects"), 0);
    assert.equal((await accountByLogin(w.reads, "octo"))?.id, id);

    await assert.rejects(
      renameAccount(w, id, "OCTOCAT"),
      (e) => e instanceof Conflict && e.on === "accounts.login_lc",
    );
    assert.equal(
      (await accountByLogin(w.reads, "octo"))?.loginV,
      1,
      "rolled back",
    );
  });

  void it("renames back onto its own old login, ending that redirect", async () => {
    const { d1, w } = fresh();
    const { id } = await createAccount(w, { login: "a1", type: "User" });
    await renameAccount(w, id, "b1");
    assert.equal(await renameAccount(w, id, "A1"), 2);
    const rows = d1.db.prepare("SELECT login_lc FROM owner_redirects").all();
    assert.deepEqual(
      rows.map((r) => r.login_lc),
      ["b1"],
    );
  });

  void it("sets the display copies once, and retiring frees the login", async () => {
    const { w } = fresh();
    const a = await createAccount(w, { login: "eve", type: "User" });
    const b = await createAccount(w, {
      login: "bob",
      type: "User",
      creatorId: a.id,
    });
    assert.equal(await setRevoked(w, a.id, true), true);
    assert.equal(await setRevoked(w, a.id, true), false);
    assert.equal(await setCreator(w, [b.id], 1), 1);
    assert.equal(await setCreator(w, [b.id], 1), 0);
    assert.equal(await setRetired(w, a.id, 99), true);
    assert.equal(await setRetired(w, a.id, 100), false);
    const got = await accountsByIds(w.reads, [a.id, b.id]);
    assert.equal(got.get(a.id)?.retiredAt, 99);
    assert.equal(got.get(a.id)?.revoked, true);
    assert.equal(got.get(b.id)?.creatorId, 1);
    assert.equal(await accountByLogin(w.reads, "eve"), undefined);
    const again = await createAccount(w, { login: "eve", type: "User" });
    assert.notEqual(again.id, a.id);
  });

  void it("takes id blocks whose ranges the reads map back to their owner", async () => {
    const { w } = fresh();
    const { id } = await createAccount(w, { login: "owner", type: "User" });
    const one = await takeIdBlock(w, id);
    const two = await takeIdBlock(w, id);
    assert.ok(one !== undefined && two !== undefined);
    assert.equal(one.first, AGENT_IDS + one.block * BLOCK_SIZE);
    assert.equal(one.last - one.first + 1, BLOCK_SIZE);
    assert.equal(two.block, one.block + 1, "a retry takes another block");
    const owners = await ownersOfAgents(w.reads, [
      one.first,
      one.last,
      two.first,
    ]);
    assert.deepEqual([...owners.values()], [id, id, id]);
    // An agent made before ids were kept under 2^31 still names its owner from its block.
    const old = LEGACY_AGENT_IDS + one.block * BLOCK_SIZE + 3;
    assert.deepEqual([...(await ownersOfAgents(w.reads, [old]))], [[old, id]]);
    assert.ok(two.last < 2 ** 31, "a new agent's id fits GraphQL's Int");
    assert.equal(await takeIdBlock(w, 999), undefined, "no such owner");
  });

  void it("keeps every agent's id inside GraphQL's Int, and refuses a block past it", async () => {
    const { d1, w } = fresh();
    const { id } = await createAccount(w, { login: "owner", type: "User" });
    // The next block is the last one there is room for (a block is taken once its owner exists, so
    // id_blocks' sequence row is there).
    await takeIdBlock(w, id);
    d1.db.exec(
      `UPDATE sqlite_sequence SET seq = ${String(MAX_ID_BLOCKS - 2)} WHERE name = 'id_blocks'`,
    );
    const last = await takeIdBlock(w, id);
    assert.ok(last !== undefined);
    assert.equal(last.block, MAX_ID_BLOCKS - 1);
    assert.equal(last.last, 2 ** 31 - 1, "GraphQL's largest Int");
    assert.ok(AGENT_IDS > 0 && last.first >= AGENT_IDS);
    await assert.rejects(takeIdBlock(w, id), /every agent id is given out/);
  });

  void it("names owned agents for display: a repeatable copy, renamed and retired, read in one batch with accounts", async () => {
    const { d1, w } = fresh();
    const { id: owner } = await createAccount(w, {
      login: "Octo",
      type: "User",
    });
    const block = await takeIdBlock(w, owner);
    assert.ok(block !== undefined);
    const scout = block.first;
    assert.deepEqual(
      await putAgent(w, { id: scout, ownerId: owner, name: "Scout" }),
      { id: scout, ownerId: owner, name: "Scout" },
    );
    // A retried create writes the same row again.
    await putAgent(w, { id: scout, ownerId: owner, name: "Scout" });
    await putAgent(w, { id: scout + 1, ownerId: owner, name: "helper" });
    // A rename rewrites the name; nothing here decides uniqueness (the owner's object does).
    await putAgent(w, { id: scout + 1, ownerId: owner, name: "aide" });
    assert.equal(await retireAgent(w, scout + 1, 50), true);
    assert.equal(await retireAgent(w, scout + 1, 60), false, "retired once");
    await assert.rejects(
      putAgent(w, { id: owner, ownerId: owner, name: "x" }),
      RangeError,
    );
    const before = d1.withSession().getBookmark();
    const named = await namedByIds(w.reads, [
      owner,
      scout,
      scout + 1,
      scout + 2,
    ]);
    assert.equal(
      Number(d1.withSession().getBookmark()) - Number(before),
      1,
      "one batch",
    );
    assert.deepEqual([...named.accounts.keys()], [owner]);
    assert.deepEqual(
      [...named.agents.values()].map((a) => [a.id, a.login, a.retiredAt]),
      [
        [scout, "Octo/Scout", undefined],
        // Retired agents keep their row: history still names them.
        [scout + 1, "Octo/aide", 50],
      ],
    );
    // By login, for a mention: any case, a live agent only, and not a person's login.
    const byLogin = await agentsByLogins(w.reads, [
      "octo/SCOUT",
      "Octo/aide",
      "Octo",
      "nobody/scout",
    ]);
    assert.deepEqual(
      [...byLogin].map(([k, a]) => [k, a.id]),
      [["octo/scout", scout]],
    );
    assert.deepEqual(await namedByIds(w.reads, []), {
      accounts: new Map(),
      agents: new Map(),
    });
  });

  void it("names the built-in bots, which have no row, and knows their logins", async () => {
    const { w } = fresh();
    const { accounts } = await namedByIds(w.reads, [
      JOB_ID,
      GITHOST_ID,
      MODS_ID,
    ]);
    for (const [id, login] of [
      [JOB_ID, "github-actions[bot]"],
      [GITHOST_ID, "githost[bot]"],
      [MODS_ID, "githost-mods[bot]"],
    ] as const) {
      assert.equal(accounts.get(id)?.login, login);
      assert.equal(builtinBot(id)?.login, login);
      assert.equal(isBuiltinLogin(login), true);
    }
    assert.equal(builtinBot(1), undefined);
    assert.equal(isBuiltinLogin("githost"), false);
  });

  void it("finds who stands in for a retired agent: past retired and revoked ones, to its person, in one query", async () => {
    const { w } = fresh();
    const { id: owner } = await createAccount(w, {
      login: "Octo",
      type: "User",
    });
    const { id: acme } = await createAccount(w, {
      login: "acme",
      type: "Organization",
    });
    const block = await takeIdBlock(w, owner);
    assert.ok(block !== undefined);
    const at = (n: number): number => block.first + n;
    // Octo made lead, which made mid, which made low; and an old agent the directory knows no maker of.
    const chain = [owner, at(0), at(1), at(2)];
    for (const [i, name] of ["lead", "mid", "low"].entries())
      await putAgent(w, {
        id: at(i),
        ownerId: acme,
        name,
        makerId: chain[i] ?? owner,
      });
    await putAgent(w, { id: at(3), ownerId: owner, name: "old" });
    await putAgent(w, { id: at(4), ownerId: acme, name: "orphan" });
    const low = async (): Promise<number | undefined> =>
      (await standIns(w.reads, [at(2)])).get(at(2))?.id;
    assert.equal(await low(), undefined, "live: no one stands in for it");
    const mark = (n: number, revoked: boolean, retired: boolean, t: number) =>
      markAgent(w, at(n), { revoked, retired, at: t });
    await mark(2, false, true, 1);
    assert.equal(await low(), at(1));
    assert.equal(
      (await standIns(w.reads, [at(2)])).get(at(2))?.login,
      "acme/mid",
    );
    await mark(1, true, false, 1);
    assert.equal(await low(), at(0), "a revoked one is passed over");
    await mark(1, false, false, 2);
    assert.equal(await low(), at(1), "and back once it's restored");
    await mark(1, false, true, 3);
    await mark(0, false, true, 1);
    assert.equal(await low(), owner, "then its person, not the organization");
    // Adopted by someone else meanwhile: its mark says by whom.
    const { id: ana } = await createAccount(w, { login: "ana", type: "User" });
    await markAgent(w, at(0), {
      revoked: false,
      retired: true,
      makerId: ana,
      at: 2,
    });
    assert.equal(await low(), ana);
    // A message's sender, to ask whom it may reach: the person at the top, past anyone retired.
    assert.deepEqual(await messageSender(w.reads, at(2)), {
      kind: "agent",
      id: at(2),
      login: "acme/low",
      owner: acme,
      chain: [ana],
    });
    assert.deepEqual(await messageSender(w.reads, ana), {
      kind: "user",
      id: ana,
      login: "ana",
      owner: null,
      chain: [],
    });
    assert.equal(await messageSender(w.reads, acme), null);
    assert.deepEqual((await messageSender(w.reads, at(4)))?.chain, []);
    await mark(3, false, true, 1);
    await mark(4, false, true, 1);
    const many = await standIns(w.reads, [at(0), at(2), at(3), at(4), owner]);
    assert.deepEqual(
      [...many]
        .map(([id, by]) => [id, by.id, by.login])
        .toSorted(([a], [b]) => Number(a) - Number(b)),
      [
        [at(0), ana, "ana"],
        [at(2), ana, "ana"],
        [at(3), owner, "Octo"],
      ],
    );
    // A retired agent is found by its login only when it's asked for.
    assert.equal((await agentsByLogins(w.reads, ["acme/low"])).size, 0);
    assert.equal(
      (await agentsByLogins(w.reads, ["acme/low"], "retired-too")).get(
        "acme/low",
      )?.id,
      at(2),
    );
  });

  void it("marks an agent revoked or live again, and retired, in the order of its marks", async () => {
    const { w } = fresh();
    const { id: owner } = await createAccount(w, {
      login: "Octo",
      type: "User",
    });
    const block = await takeIdBlock(w, owner);
    assert.ok(block !== undefined);
    const scout = block.first;
    await putAgent(w, { id: scout, ownerId: owner, name: "Scout" }, 7);
    // A rename keeps when it was made.
    await putAgent(w, { id: scout, ownerId: owner, name: "Scout" }, 9);
    assert.equal(
      (await namedByIds(w.reads, [scout])).agents.get(scout)?.createdAt,
      7,
    );
    const row = async () => {
      const a = (await namedByIds(w.reads, [scout])).agents.get(scout);
      return a === undefined ? undefined : [a.revoked, a.retiredAt];
    };
    assert.deepEqual(await row(), [false, undefined]);
    assert.equal(
      await markAgent(w, scout, { revoked: true, retired: false, at: 10 }),
      true,
    );
    assert.deepEqual(await row(), [true, undefined]);
    // The administrators' list says so.
    assert.deepEqual(
      (await agentsPage(w.reads, "", 10)).items.map((a) => [
        a.login,
        a.revoked,
      ]),
      [["Octo/Scout", true]],
    );
    // A revoked agent can't act, so it isn't assignable.
    assert.deepEqual(await assignable(w.reads, [scout], "", 10), []);
    // An older mark arriving late changes nothing; a retried one writes the same.
    assert.equal(
      await markAgent(w, scout, { revoked: false, retired: false, at: 5 }),
      false,
    );
    assert.deepEqual(await row(), [true, undefined]);
    assert.equal(
      await markAgent(w, scout, { revoked: true, retired: false, at: 10 }),
      true,
    );
    // Restored: live again.
    await markAgent(w, scout, { revoked: false, retired: false, at: 20 });
    assert.deepEqual(await row(), [false, undefined]);
    // Retired at its mark's time, once: a later mark keeps that time.
    await markAgent(w, scout, { revoked: true, retired: true, at: 30 });
    await markAgent(w, scout, { revoked: true, retired: true, at: 40 });
    assert.deepEqual(await row(), [true, 30]);
    // An agent the directory doesn't hold takes no mark.
    assert.equal(
      await markAgent(w, scout + 99, { revoked: true, retired: false, at: 1 }),
      false,
      "no row",
    );
  });

  void it("lists who can be assigned, by login prefix, live only", async () => {
    const { w } = fresh();
    const octo = (await createAccount(w, { login: "Octo", type: "User" })).id;
    const acme = (
      await createAccount(w, { login: "acme", type: "Organization" })
    ).id;
    const gone = (await createAccount(w, { login: "oscar", type: "User" })).id;
    const bad = (await createAccount(w, { login: "o_x", type: "User" })).id;
    await setRetired(w, gone, 9);
    await setRevoked(w, bad, true);
    const block = await takeIdBlock(w, acme);
    assert.notEqual(block, undefined);
    if (block === undefined) return;
    const { first } = block;
    await putAgent(w, { id: first, ownerId: acme, name: "Otto" });
    await putAgent(w, { id: first + 1, ownerId: acme, name: "builder" });
    await putAgent(w, { id: first + 2, ownerId: acme, name: "old" });
    await retireAgent(w, first + 2, 5);
    const ids = [octo, acme, gone, bad, first, first + 1, first + 2, 999];
    const rows = (prefix?: string, limit?: number) =>
      assignable(w.reads, ids, prefix, limit).then((xs) =>
        xs.map((x) => x.login + ":" + x.type),
      );
    assert.deepEqual(await rows(), [
      "acme:Organization",
      "acme/builder:Bot",
      "acme/Otto:Bot",
      "Octo:User",
    ]);
    // An agent matches by its owner, its name, or the whole login; the prefix is literal.
    assert.deepEqual(await rows("O"), ["acme/Otto:Bot", "Octo:User"]);
    assert.deepEqual(await rows("ACME/b"), ["acme/builder:Bot"]);
    assert.deepEqual(await rows("o_"), []);
    assert.deepEqual(await rows("", 2), [
      "acme:Organization",
      "acme/builder:Bot",
    ]);
    assert.deepEqual(await assignable(w.reads, []), []);
    assert.throws(
      () => assignableQuery(new Array<number>(501).fill(1)),
      RangeError,
    );
    assert.throws(() => assignableQuery([1], "", 101), RangeError);
  });

  void it("exports every account in pages", async () => {
    const { w } = fresh();
    for (const l of ["b", "c", "d"])
      await createAccount(w, { login: l, type: "User" });
    const p1 = await exportAccounts(w.reads, "", 2);
    assert.deepEqual(
      p1.items.map((a) => a.login),
      ["acceptance", "b"],
    );
    assert.equal(p1.next, "b");
    const p2 = await exportAccounts(w.reads, p1.next, 2);
    assert.deepEqual(
      p2.items.map((a) => a.login),
      ["c", "d"],
    );
    assert.equal(p2.next, undefined);
  });

  void it("exports live owned agents as owner/name among the accounts, in login order", async () => {
    const { w } = fresh();
    const { id: ada } = await createAccount(w, { login: "Ada", type: "User" });
    const { id: zed } = await createAccount(w, { login: "zed", type: "User" });
    const { id: gone } = await createAccount(w, {
      login: "gone",
      type: "User",
    });
    const block = await takeIdBlock(w, ada);
    assert.ok(block !== undefined);
    const at = (i: number) => block.first + i;
    await putAgent(
      w,
      { id: at(0), ownerId: ada, name: "Scout", makerId: ada },
      5,
    );
    await putAgent(
      w,
      { id: at(1), ownerId: ada, name: "kid", makerId: at(0) },
      6,
    );
    await putAgent(w, { id: at(2), ownerId: ada, name: "old" });
    await putAgent(w, { id: at(3), ownerId: gone, name: "orphan" });
    await putAgent(w, { id: at(4), ownerId: zed, name: "helper" });
    // Neither a retired agent nor a retired owner's agent can be made again, so neither is listed.
    await retireAgent(w, at(2));
    await setRetired(w, gone);
    await setRevoked(w, zed, false);

    const all = await exportAccounts(w.reads, "", 100);
    assert.deepEqual(
      all.items.map((a) => `${a.login}:${a.type}`),
      [
        "acceptance:Organization",
        "Ada:User",
        "Ada/kid:Bot",
        "Ada/Scout:Bot",
        "gone:User",
        "zed:User",
        "zed/helper:Bot",
      ],
    );
    const kid = all.items.find((a) => a.login === "Ada/kid");
    assert.ok(kid !== undefined);
    assert.deepEqual(
      {
        id: kid.id,
        createdAt: kid.createdAt,
        creatorId: kid.creatorId,
        revoked: kid.revoked,
      },
      { id: at(1), createdAt: 6, creatorId: at(0), revoked: false },
    );
    // Pages run through the agents: each resumes after the last login_lc, in any case.
    const p1 = await exportAccounts(w.reads, "", 3);
    assert.deepEqual(
      p1.items.map((a) => a.login),
      ["acceptance", "Ada", "Ada/kid"],
    );
    assert.equal(p1.next, "ada/kid");
    const p2 = await exportAccounts(w.reads, p1.next, 3);
    assert.deepEqual(
      p2.items.map((a) => a.login),
      ["Ada/Scout", "gone", "zed"],
    );
    const p3 = await exportAccounts(w.reads, p2.next, 3);
    assert.deepEqual(
      p3.items.map((a) => a.login),
      ["zed/helper"],
    );
    assert.equal(p3.next, undefined);
  });
});

void describe("join keys", () => {
  void it("reads a claim's key by login in any case, and takes it over only with that key", async () => {
    const { d1, w } = fresh();
    const made = await createAccount(w, {
      login: "Octo",
      type: "User",
      joinKey: "k1",
    });
    const [[row]] = await primary(w.reads, [joinKeyByLoginQuery("OCTO")]);
    assert.deepEqual({ ...row }, { id: made.id, type: "User", join_key: "k1" });
    assert.equal(await takeJoinClaim(w, "octo", "other"), undefined);
    assert.deepEqual(await takeJoinClaim(w, "Octo", "k1"), {
      id: made.id,
      type: "User",
    });
    // Taken over once: the key is gone, so neither a second take nor a sweep finds it.
    assert.equal(await takeJoinClaim(w, "Octo", "k1"), undefined);
    assert.deepEqual(await releaseJoinClaims(w, ["k1"]), []);
    assert.equal(
      count(d1, "SELECT COUNT(*) AS n FROM accounts WHERE login_lc = 'octo'"),
      1,
    );
    // An account made without a key reads as null, and is never released.
    const plain = await createAccount(w, { login: "plain", type: "User" });
    const [[p]] = await primary(w.reads, [joinKeyByLoginQuery("plain")]);
    assert.deepEqual({ ...p }, { id: plain.id, type: "User", join_key: null });
  });

  void it("refuses a second claim with the same key, writing nothing", async () => {
    const { d1, w } = fresh();
    await createAccount(w, { login: "a", type: "User", joinKey: "k" });
    await assert.rejects(
      createAccount(w, { login: "b", type: "User", joinKey: "k" }),
      Conflict,
    );
    assert.equal(
      count(d1, "SELECT COUNT(*) AS n FROM accounts WHERE login_lc = 'b'"),
      0,
    );
  });

  void it("frees abandoned claims with their tenants, and leaves any that something hangs from", async () => {
    const { d1, w } = fresh();
    const gone = await createAccount(w, {
      login: "gone",
      type: "User",
      joinKey: "g",
    });
    const repo = await createAccount(w, {
      login: "repo",
      type: "User",
      joinKey: "r",
    });
    const block = await createAccount(w, {
      login: "block",
      type: "User",
      joinKey: "b",
    });
    const maker = await createAccount(w, {
      login: "maker",
      type: "User",
      joinKey: "m",
    });
    await createAccount(w, {
      login: "made",
      type: "Organization",
      creatorId: maker.id,
    });
    d1.db
      .prepare(
        "INSERT INTO repos (owner_id, name, name_lc, created_at, at) VALUES (?, 'x', 'x', 0, 0)",
      )
      .run(repo.id);
    assert.notEqual(await takeIdBlock(w, block.id), undefined);
    const freed = await releaseJoinClaims(w, ["g", "r", "b", "m", "unknown"]);
    assert.deepEqual(freed, [gone.id]);
    for (const t of ["accounts", "tenants", "account_tenants"])
      assert.equal(
        count(
          d1,
          "SELECT COUNT(*) AS n FROM " + t + " WHERE id = " + String(gone.id),
        ),
        0,
      );
    assert.equal(
      count(
        d1,
        "SELECT COUNT(*) AS n FROM tenants WHERE id = " + String(repo.id),
      ),
      1,
    );
    // The login is free again, for anyone.
    const again = await createAccount(w, { login: "Gone", type: "User" });
    assert.notEqual(again.id, gone.id);
    // Nothing to free costs nothing; too many is refused before any write.
    assert.deepEqual(await releaseJoinClaims(w, []), []);
    await assert.rejects(
      releaseJoinClaims(
        w,
        Array.from({ length: 101 }, (_, i) => String(i)),
      ),
      /101/,
    );
  });

  void it("a sweep that frees a claim first leaves the late join nothing to take", async () => {
    const { w } = fresh();
    await createAccount(w, { login: "late", type: "User", joinKey: "l" });
    assert.equal((await releaseJoinClaims(w, ["l"])).length, 1);
    assert.equal(await takeJoinClaim(w, "late", "l"), undefined);
    const [rows] = await primary(w.reads, [joinKeyByLoginQuery("late")]);
    assert.deepEqual(rows, []);
  });
});
