// scripts/turns.ts: the machine's queue of heavy runs, shared with the program's turn.ts.
import { strict as assert } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { HELD, STALE, takeTurn, turnsDir } from "../../scripts/turns.ts";

/** A fresh cache with its turns folder and a limit of `n` at once. */
function cache(n: number): { dir: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(join(tmpdir(), "turns-test-"));
  writeFileSync(join(root, "turns-at-once"), String(n));
  const dir = join(root, "turns");
  return { dir, env: { GITHOST_TURNS_DIR: dir } };
}
const quiet = (): void => {};
const tick = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

void describe("turns", () => {
  void it("are found beside the shared binary cache, or not at all", () => {
    assert.equal(turnsDir({ GITHOST_BIN_CACHE: "/c/githost-bin" }), "/c/turns");
    assert.equal(turnsDir({ GITHOST_BIN_CACHE: "off" }), undefined);
    assert.equal(turnsDir({}), undefined);
    assert.equal(
      turnsDir({ GITHOST_TURNS_DIR: "off", GITHOST_BIN_CACHE: "/c/b" }),
      undefined,
    );
  });

  void it("with nowhere to queue, or a turn held around it, start at once", async () => {
    const none = await takeTurn({ who: "t", say: quiet, env: {} });
    assert.deepEqual(none.env, {});
    const { dir, env } = cache(1);
    const inside = await takeTurn({
      who: "t",
      say: quiet,
      env: { ...env, [HELD]: "1" },
    });
    assert.deepEqual(inside.env, {});
    assert.throws(() => readdirSync(dir));
  });

  void it("run n at once, the next waiting until one is given back, with its share of the cores", async () => {
    const { dir, env } = cache(1);
    const first = await takeTurn({ who: "a", say: quiet, env });
    assert.equal(first.env[HELD], "1");
    assert.ok(Number(first.env.CARGO_BUILD_JOBS) >= 2);
    const said: string[] = [];
    let second = false;
    const waiting = takeTurn({ who: "b", say: (l) => said.push(l), env }).then(
      (t) => ((second = true), t),
    );
    await tick(4_000);
    assert.equal(second, false, "waits while the one turn is held");
    assert.match(said.join("\n"), /number 1 in line, 1 running/);
    first.release();
    (await waiting).release();
    assert.equal(second, true);
    assert.deepEqual(readdirSync(dir), []);
  });

  void it("don't count an owner that stopped beating", async () => {
    const { dir, env } = cache(1);
    // A running turn whose owner died: its file is left, untouched past STALE.
    mkdirSync(dir, { recursive: true });
    const dead = join(dir, "r-2026-12-17T00-00-00-000Z-dead-1");
    writeFileSync(dead, "");
    const old = new Date(Date.now() - STALE - 5_000);
    utimesSync(dead, old, old);
    const next = await takeTurn({ who: "next", say: quiet, env });
    next.release();
  });

  void it("are shared by a group: a second serve of one suite runs beside its first", async () => {
    const { env } = cache(1);
    const first = await takeTurn({ who: "s", group: "g", say: quiet, env });
    const second = await takeTurn({ who: "s", group: "g", say: quiet, env });
    second.release();
    first.release();
  });
});
