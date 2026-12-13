// The record summary's scheduling in the Repo DO (src/repo/record.ts): when a compute is armed.
// The summary itself, computed by the engine, is in tests/api/record.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";

let k = 0;
const fresh = async () => {
  const stub = repoStub(env, `record-unit-${++k}-${Date.now()}`);
  await stub.state(); // schema
  return stub;
};
const armed = (stub: Awaited<ReturnType<typeof fresh>>) =>
  runInDurableObject(
    stub,
    (_: Repo, s) =>
      s.storage.sql
        .exec<{ due: number }>(
          "SELECT due FROM _retention WHERE pass = 'record'",
        )
        .toArray()[0]?.due ?? null,
  );
const viewer = { login: undefined, owner: true };

describe("record scheduling", () => {
  it("a repository whose refs never moved arms nothing and has no record", async () => {
    const stub = await fresh();
    expect(await stub.recordSummary(viewer)).toBeNull();
    expect((await stub.accessInfoWith(false, false)).record).toBe(false);
    expect(await armed(stub)).toBeNull();
  });

  it("a repository with branches from before records (an upgrade) is computed on its first read", async () => {
    const stub = await fresh();
    // Branches, but no ref update ever counted and no summary: as after an upgrade.
    await runInDurableObject(stub, (_: Repo, s) =>
      s.storage.sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
        "a".repeat(40),
      ),
    );
    expect(await armed(stub)).toBeNull();
    const r = await stub.recordSummary(viewer);
    expect(r !== null && r !== "no-project" && r.pending).toBe(true);
    const due = await armed(stub);
    expect(due).not.toBeNull();
    expect(due! - Date.now()).toBeLessThanOrEqual(2_000);
  });

  it("the repository's GET starts it too", async () => {
    const stub = await fresh();
    await runInDurableObject(stub, (_: Repo, s) =>
      s.storage.sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
        "a".repeat(40),
      ),
    );
    expect((await stub.accessInfoWith(false, false)).record).toBe(false);
    expect(await armed(stub)).not.toBeNull();
    // And once: a second read finds it counted.
    const gen = await runInDurableObject(
      stub,
      (_: Repo, s) =>
        s.storage.sql
          .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'record_gen'")
          .one().v,
    );
    await stub.accessInfoWith(false, false);
    expect(
      await runInDurableObject(
        stub,
        (_: Repo, s) =>
          s.storage.sql
            .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'record_gen'")
            .one().v,
      ),
    ).toBe(gen);
  });
});
