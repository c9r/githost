// Repo.stateFor (LANDING #99): reads resolve a ref from a narrow state, not every ref. It must
// resolve exactly as resolveRef over the full state() does, at 100,000 refs as at 10.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { resolveRef } from "../src/code/engine";

const hex = (i: number) => i.toString(16).padStart(40, "0");

describe("Repo.stateFor", () => {
  it("resolves every kind of name as the full state does, holding only the rows it needs", async () => {
    const stub = await constructed(
      env.REPO.get(env.REPO.idFromName("statefor")),
    );
    await runInDurableObject(stub, (_o, state) => {
      const sql = state.storage.sql;
      for (let i = 0; i < 100_000; i++)
        sql.exec(
          "INSERT INTO refs VALUES (?, ?, NULL)",
          `refs/heads/b${String(i).padStart(6, "0")}`,
          hex(i + 1),
        );
      sql.exec(
        "INSERT INTO refs VALUES ('refs/heads/main', ?, NULL)",
        "abcdef1" + "0".repeat(33),
      );
      sql.exec(
        "INSERT INTO refs VALUES ('refs/tags/v1', ?, ?)",
        "c".repeat(40),
        "abcdef2" + "0".repeat(33),
      );
      sql.exec(
        "INSERT INTO refs VALUES ('refs/heads/v1', ?, NULL)",
        "d".repeat(40),
      );
      sql.exec(
        "INSERT INTO refs VALUES ('refs/tags/abcdef1', ?, NULL)",
        "e".repeat(40),
      );
      sql.exec(
        "INSERT INTO reviews (title, target, author, author_kind, state, head, revision, created_at, updated_at) VALUES ('t', 'refs/heads/main', 'a', 'agent', 'open', ?, 1, 0, 0)",
        "f00d" + "0".repeat(36),
      );
    });
    const full = await stub.state();
    const names = [
      null,
      "main",
      "refs/heads/main",
      "v1",
      "refs/tags/v1",
      "b001234",
      "refs/heads/b099999",
      "abcdef1",
      "abcdef",
      "abcdef2",
      "f00d000",
      "refs/pull/1/head",
      hex(5),
      "nope",
      "0000000000000000000000000000000000000000",
    ];
    for (const n of names) {
      const narrow = await stub.stateFor([n]);
      expect(resolveRef(narrow, n ?? undefined), String(n)).toEqual(
        resolveRef(full, n ?? undefined),
      );
      expect(narrow.head).toBe(full.head);
      expect(narrow.packs).toEqual(full.packs);
      expect(narrow.refs.length, String(n)).toBeLessThanOrEqual(6);
    }
    // Two names at once (compare), and nothing at all (packs only).
    const two = await stub.stateFor(["main", "b000007"]);
    expect([resolveRef(two, "main"), resolveRef(two, "b000007")]).toEqual([
      resolveRef(full, "main"),
      resolveRef(full, "b000007"),
    ]);
    expect((await stub.stateFor([])).refs.map((r) => r.name)).toEqual([
      "refs/heads/main",
    ]);
  }, 120_000);
});
