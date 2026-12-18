// githost's plugin sending an agent's transcript from a person's own machine (requirements §7):
// scrubbed here before anything leaves, whole lines at a time, only once githost takes it, and
// found again where githost's copy ends.
//
//   node --test plugins/githost/test/transcript.test.ts

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findLeaks } from "../../../packages/lib/src/leaked.ts";
import { KNOWN_KEYS } from "../../../packages/lib/src/known-keys.ts";
import {
  type Dock,
  type Host,
  dock,
  GITHOST_TOKEN,
  KEY_PREFIXES,
  PIECE_BYTES,
  Shipper,
  maskKnown,
  scrub,
} from "../hooks/register.ts";

const SECRET = "A".repeat(20) + "b".repeat(23);
const TOKEN = `ghp_${SECRET}.1.4242`;
const STAND_IN = "sk-ant-api03-githostStandIn" + "x7Q2".repeat(10);
const ANTHROPIC = "sk-ant-api03-" + "Zq9".repeat(30);
/** The engine's masking, as a stand-in: a password after `password=`. */
const redact = async (t: string): Promise<string> =>
  t.replace(/password=\S+/g, "password=[REDACTED]");

void describe("scrubbing on the machine", () => {
  void test("a line with a githost token, a held-back stand-in, a known key and a password reaches githost masked, still JSON", async () => {
    const line = JSON.stringify({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            content: `GITHOST_TOKEN=${TOKEN}\n${STAND_IN} ${ANTHROPIC} password=hunter2`,
          },
        ],
      },
    });
    const out = await scrub(line + "\n", redact);
    assert.ok(out.endsWith("\n"));
    const parsed = JSON.parse(out) as {
      message: { content: { content: string }[] };
    };
    const text = parsed.message.content[0]?.content ?? "";
    assert.ok(!text.includes(SECRET), "the token's secret");
    assert.ok(
      text.includes("ghp_" + "*".repeat(43) + ".1.4242"),
      "the token's shape stays",
    );
    assert.ok(!text.includes("githostStandIn"), "the stand-in");
    assert.ok(!text.includes("Zq9Zq9"), "the known key");
    assert.ok(
      text.includes("password=[REDACTED]") && !text.includes("hunter2"),
      "the engine's find",
    );
  });

  void test("a line that isn't JSON is masked as text; the same text always scrubs to the same bytes", async () => {
    const text = `not json ${TOKEN}\n{"a":"${TOKEN}"}\n`;
    const once = await scrub(text, redact);
    assert.equal(once, await scrub(text, redact));
    assert.ok(!once.includes(SECRET));
    assert.equal(
      once.split("\n")[0],
      "not json ghp_" + "*".repeat(43) + ".1.4242",
    );
  });

  void test("a credential lying across the engine's most for one call is still found", async () => {
    const said = "w".repeat(99_980) + " password=" + "s".repeat(40) + " end";
    const out = await scrub(JSON.stringify({ said }) + "\n", (text) => {
      assert.ok(text.length <= 100_000);
      return redact(text);
    });
    assert.ok(!out.includes("sss"));
    assert.ok(out.includes("password=[REDACTED] end"));
  });

  void test("an unfinished last line is left as it is (the shipper never sends one)", async () => {
    assert.equal(await scrub('{"a":1}\n{"b"', redact), '{"a":1}\n{"b"');
  });
});

void describe("the copy of githost's own patterns", () => {
  void test("finds exactly the tokens packages/lib's leaked.ts finds", () => {
    const cases = [
      TOKEN,
      `x${TOKEN}`,
      `_${TOKEN}`,
      `${TOKEN}9`,
      `gho_${SECRET}.12.9007199254740991`,
      `ghx_${SECRET}.1.1`,
      `ghp_${SECRET.slice(1)}.1.1`,
      `ghp_${SECRET}.0.1`,
      `see ghn_${SECRET}.3.77 and ghr_${SECRET}.4.88 here`,
    ];
    for (const c of cases) {
      const lib = findLeaks(new TextEncoder().encode(c), Infinity).leaks.map(
        (l) => l.token,
      );
      const ours = [...c.matchAll(GITHOST_TOKEN)].map((m) => m[0]);
      assert.deepEqual(ours, lib, c);
    }
  });

  void test("knows every prefix packages/lib's known-keys.ts knows", () => {
    for (const k of KNOWN_KEYS)
      for (const p of k.prefixes) assert.ok(KEY_PREFIXES.includes(p), p);
    for (const k of KNOWN_KEYS)
      for (const p of k.prefixes)
        assert.equal(maskKnown(p + "Q".repeat(24)), p + "*".repeat(24), p);
  });
});

/** A transcript file and githost, in memory. */
function world(opts: { answer: "githost" | "unasked" }) {
  let file = new Uint8Array();
  const held: string[] = [];
  const state = { answer: opts.answer, final: false, appends: 0 };
  const kept = new Map<string, unknown>();
  const enc = new TextEncoder();
  const githostBytes = (): number => enc.encode(held.join("")).byteLength;
  const dock: Dock = {
    append: async (_s, offset, text, last) => {
      state.appends++;
      if (state.answer !== "githost") return { refused: "not-chosen" };
      if (offset !== githostBytes()) return { have: githostBytes() };
      held.push(text);
      if (last) state.final = true;
      return { bytes: githostBytes(), final: last };
    },
    end: async () => undefined,
    size: async () => file.byteLength,
    read: async (_p, offset, length) => file.slice(offset, offset + length),
    redact,
    heldBack: async () => false,
    store: {
      get: async (k) => kept.get(k),
      set: async (k, v) => void kept.set(k, structuredClone(v)),
      delete: async (k) => void kept.delete(k),
      keys: async () => [...kept.keys()],
    },
    log: () => undefined,
    now: () => Date.now(),
  };
  const write = (text: string): void => {
    const add = enc.encode(text);
    const next = new Uint8Array(file.byteLength + add.byteLength);
    next.set(file);
    next.set(add, file.byteLength);
    file = next;
  };
  return { dock, write, held, state, kept, githost: () => held.join("") };
}

void describe("sending a session's transcript", () => {
  void test("keeps it on the machine until githost takes it, then sends whole lines, scrubbed, and closes it once the session ended", async () => {
    const w = world({ answer: "unasked" });
    const ship = new Shipper(w.dock);
    await ship.begun("n1", "0123456789abcdef0123", "/t.jsonl");
    w.write(`{"turn":1,"said":"${TOKEN}"}\n{"turn":2`);
    await ship.ship("n1");
    assert.equal(w.githost(), "");
    assert.equal((await ship.kept("n1"))?.local, 0, "nothing counted as sent");

    w.state.answer = "githost";
    await ship.ship("n1");
    assert.equal(
      w.githost(),
      `{"turn":1,"said":"ghp_${"*".repeat(43)}.1.4242"}\n`,
    );

    w.write("}\n");
    await ship.ship("n1");
    assert.equal(
      w.githost().split("\n").length,
      3,
      "the second line once whole",
    );

    await ship.ended("n1");
    await ship.ship("n1");
    assert.equal(w.state.final, true);
    assert.equal(await ship.kept("n1"), undefined, "let go once closed");
  });

  void test("sends nothing while a data rule applies or isn't known, and what waited once it's settled", async () => {
    const w = world({ answer: "githost" });
    let rules: readonly string[] | undefined;
    const $ = {
      session: { info: async () => ({ dataRules: rules }) },
    } as unknown as Host;
    w.dock.heldBack = () => dock($).heldBack();
    const ship = new Shipper(w.dock);
    await ship.begun("n1", "0123456789abcdef0123", "/t.jsonl");
    w.write('{"a":1}\n');
    for (rules of [undefined, ["zdr"], ["a-later-rule"]]) {
      await ship.ship("n1");
      assert.equal(w.state.appends, 0, String(rules));
    }
    rules = [];
    await ship.ship("n1");
    assert.equal(w.githost(), '{"a":1}\n');
  });

  void test("finds where githost's copy ends when the store forgot it", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await ship.begun("n1", "0123456789abcdef0123", "/t.jsonl");
    w.write(`{"a":"${TOKEN}"}\n{"b":2}\n`);
    await ship.ship("n1");
    const before = w.githost();
    // The store lost, a new line written: begun again from nothing, githost answers how much it has.
    w.kept.clear();
    await ship.begun("n1", "0123456789abcdef0123", "/t.jsonl");
    w.write(`{"c":3}\n`);
    await ship.ship("n1");
    assert.equal(w.githost(), before + `{"c":3}\n`);
  });

  void test("never sends a piece over githost's most, and a line too long for one goes as a note", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await ship.begun("n1", "0123456789abcdef0123", "/t.jsonl");
    const big = "x".repeat(300 << 10);
    for (let i = 0; i < 8; i++) w.write(JSON.stringify({ i, big }) + "\n");
    w.write(JSON.stringify({ huge: "y".repeat(PIECE_BYTES + 10) }) + "\n");
    w.write('{"after":1}\n');
    await ship.ship("n1");
    for (const piece of w.held)
      assert.ok(new TextEncoder().encode(piece).byteLength <= PIECE_BYTES);
    const lines = w
      .githost()
      .split("\n")
      .filter((l) => l !== "");
    assert.equal(lines.length, 10);
    assert.match(lines[8] ?? "", /too long to send/);
    assert.equal(lines[9], '{"after":1}');
  });

  void test("what an earlier session left goes from the next session on the machine", async () => {
    const w = world({ answer: "unasked" });
    const first = new Shipper(w.dock);
    await first.begun("n1", "0123456789abcdef0123", "/t.jsonl");
    w.write('{"a":1}\n');
    await first.ship("n1");
    await first.ended("n1");
    // A while later the person says githost, and another session starts here.
    w.state.answer = "githost";
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    await new Shipper(w.dock).catchUp("n2");
    assert.equal(w.githost(), '{"a":1}\n');
    assert.equal(w.state.final, true);
  });
});
