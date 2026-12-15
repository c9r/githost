// GET …/forks/network (forks/routes.ts) reads bounded lists: at most NETWORK_LIST live packs and
// NETWORK_LIST garbage with their totals, and at most NETWORK_HOLDERS holders a pack with its count.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { NETWORK_HOLDERS, NETWORK_LIST } from "../src/repo";

describe("forks/network's reads", () => {
  it("lists at most NETWORK_LIST packs and garbage, with their totals", async () => {
    const stub = await constructed(
      env.REPO.get(env.REPO.idFromName("netcap/repo")),
    );
    await runInDurableObject(stub, (_o, state) => {
      const sql = state.storage.sql;
      for (let i = 0; i < NETWORK_LIST + 5; i++)
        sql.exec(
          "INSERT INTO packs (key, objects, bytes, agent, at) VALUES (?, 1, 1, 'a', 0)",
          `p${String(i).padStart(5, "0")}`,
        );
      for (let i = 0; i < NETWORK_LIST + 3; i++)
        sql.exec(
          "INSERT INTO pack_garbage (key, at) VALUES (?, ?)",
          `g${i}`,
          i,
        );
    });
    const n = await stub.networkInfo();
    expect(n.packs).toHaveLength(NETWORK_LIST);
    expect(n.packs[0]).toBe("p00000");
    expect(n.packs_total).toBe(NETWORK_LIST + 5);
    expect(n.garbage).toHaveLength(NETWORK_LIST);
    expect(n.garbage_total).toBe(NETWORK_LIST + 3);
  });

  it("lists at most NETWORK_HOLDERS holders a pack, with each pack's count, for at most 2 × NETWORK_LIST packs", async () => {
    const ledger = await constructed(
      env.REPO.get(env.REPO.idFromName("@network/netcap")),
    );
    await runInDurableObject(ledger, (_o, state) => {
      const sql = state.storage.sql;
      for (let i = 0; i < NETWORK_HOLDERS + 50; i++)
        sql.exec(
          "INSERT INTO pack_holders (key, repo) VALUES ('busy', ?)",
          `o/r${String(i).padStart(4, "0")}`,
        );
      for (const r of ["o/a", "o/b", "o/c"])
        sql.exec("INSERT INTO pack_holders (key, repo) VALUES ('few', ?)", r);
    });
    const h = await ledger.packHolders(["busy", "few", "none"]);
    expect(h.holders.busy).toHaveLength(NETWORK_HOLDERS);
    expect(h.holders.busy?.[0]).toBe("o/r0000");
    expect(h.counts.busy).toBe(NETWORK_HOLDERS + 50);
    expect(h.holders.few).toEqual(["o/a", "o/b", "o/c"]);
    expect(h.counts.few).toBe(3);
    expect(h.holders.none).toEqual([]);
    expect(h.counts.none).toBe(0);
    const keys = Array.from(
      { length: 2 * NETWORK_LIST + 10 },
      (_, i) => `k${i}`,
    );
    const many = await ledger.packHolders(keys);
    expect(Object.keys(many.holders)).toHaveLength(2 * NETWORK_LIST);
  });
});
