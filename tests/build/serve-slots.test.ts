// The machine-wide cap on serves tests start (scripts/serve-slots.ts).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SLOTS,
  held,
  holds,
  moveStale,
  releaseSlot,
  slotCount,
  slotsDir,
  STALE_MS,
  tryTake,
} from "../../scripts/serve-slots.ts";

const here = dirname(fileURLToPath(import.meta.url));

void test("GITHOST_SERVE_SLOTS sets the number; 0 turns the cap off; anything else is the default", () => {
  assert.equal(slotCount({}), DEFAULT_SLOTS);
  assert.equal(slotCount({ GITHOST_SERVE_SLOTS: "2" }), 2);
  assert.equal(slotCount({ GITHOST_SERVE_SLOTS: "0" }), 0);
  for (const bad of ["-1", "1.5", "many"])
    assert.equal(slotCount({ GITHOST_SERVE_SLOTS: bad }), DEFAULT_SLOTS, bad);
});

void test("the slots sit beside the shared binary cache; with the cache off there are none", () => {
  assert.equal(
    slotsDir({ GITHOST_BIN_CACHE: "/c/githost-bin" }),
    "/c/serve-slots",
  );
  assert.equal(slotsDir({ GITHOST_BIN_CACHE: "off" }), undefined);
  assert.equal(
    slotsDir({ GITHOST_BIN_CACHE: "off", GITHOST_SERVE_SLOTS_DIR: "/s" }),
    "/s",
  );
});

void test("n slots are taken once each; a stale one (its holder died) is taken over", () => {
  const dir = mkdtempSync(join(tmpdir(), "serve-slots-"));
  try {
    const a = tryTake(dir, 2)?.path;
    const b = tryTake(dir, 2)?.path;
    assert.ok(a !== undefined && b !== undefined && a !== b);
    assert.equal(tryTake(dir, 2), undefined);
    assert.equal(held(dir, 2), 2);
    // a's holder stops beating: past STALE_MS its slot is free again.
    const old = new Date(Date.now() - STALE_MS - 1000);
    utimesSync(join(a, "beat"), old, old);
    assert.equal(held(dir, 2), 1);
    assert.equal(tryTake(dir, 2)?.path, a);
    assert.equal(tryTake(dir, 2), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a waiter that judged a slot stale, after another took it over, puts back what it moved", () => {
  const dir = mkdtempSync(join(tmpdir(), "serve-slots-"));
  try {
    const dead = tryTake(dir, 1)!;
    const old = new Date(Date.now() - STALE_MS - 1000);
    utimesSync(join(dead.path, "beat"), old, old);
    // Waiters A and B both see slot-0 stale. A takes it over first.
    const a = tryTake(dir, 1)!;
    assert.equal(a.path, dead.path);
    // B, acting on its earlier look, moves the slot: it finds A's fresh slot and puts it back.
    assert.equal(moveStale(a.path, "b", Date.now()), false);
    assert.ok(holds(a.path, a.token));
    assert.equal(tryTake(dir, 1), undefined);
    assert.deepEqual(
      readdirSync(dir).filter((f) => f !== "slot-0"),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a holder whose slot was taken over (it stalled) leaves its successor's slot on exit", () => {
  const dir = mkdtempSync(join(tmpdir(), "serve-slots-"));
  try {
    const stalled = tryTake(dir, 1)!;
    const old = new Date(Date.now() - STALE_MS - 1000);
    utimesSync(join(stalled.path, "beat"), old, old);
    const next = tryTake(dir, 1)!;
    assert.equal(holds(stalled.path, stalled.token), false);
    releaseSlot(stalled);
    assert.ok(holds(next.path, next.token));
    releaseSlot(next);
    assert.equal(held(dir, 1), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Run the child suites at once; resolve with the events file's lines when all have exited. */
async function suites(
  dir: string,
  n: number,
  holds: [string, number][],
): Promise<string[]> {
  const events = join(dir, "events");
  await Promise.all(
    holds.map(
      ([name, ms]) =>
        new Promise<void>((resolve, reject) => {
          const c = spawn(
            process.execPath,
            [join(here, "serve-slots-child.ts"), events, name, String(ms)],
            {
              env: {
                ...process.env,
                GITHOST_SERVE_SLOTS: String(n),
                GITHOST_SERVE_SLOTS_DIR: join(dir, "slots"),
              },
              stdio: "inherit",
            },
          );
          c.on("exit", (code) =>
            code === 0
              ? resolve()
              : reject(new Error(`${name} exited ${code}`)),
          );
        }),
    ),
  );
  return readFileSync(events, "utf8").trim().split("\n");
}

void test("with one slot, a second suite waits until the first exits, and says it waited; a suite's second serve takes nothing more", async () => {
  const dir = mkdtempSync(join(tmpdir(), "serve-slots-"));
  try {
    // Each holds its slot long enough that the other, started with it, must wait.
    const lines = await suites(dir, 1, [
      ["a", 1500],
      ["b", 1500],
    ]);
    const order = lines.filter((l) => !l.includes(" said "));
    // Whichever took first was done before the other took.
    const first = order[0]!.split(" ")[0]!;
    const second = first === "a" ? "b" : "a";
    assert.deepEqual(order, [
      `${first} took`,
      `${first} done`,
      `${second} took`,
      `${second} done`,
    ]);
    assert.ok(
      lines.some((l) =>
        l.startsWith(`${second} said serve slots: waiting for one of 1`),
      ),
      lines.join("\n"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("with two slots, two suites serve at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "serve-slots-"));
  try {
    const lines = await suites(dir, 2, [
      ["a", 800],
      ["b", 800],
    ]);
    const order = lines.filter((l) => !l.includes(" said "));
    assert.deepEqual(
      order.slice(0, 2).map((l) => l.split(" ")[1]),
      ["took", "took"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
