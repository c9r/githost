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
  type Rules,
  dock,
  GITHOST_TOKEN,
  KEY_PREFIXES,
  PIECE_BYTES,
  Shipper,
  shipId,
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

  void test("a long text with no white space isn't cut inside a credential", async () => {
    // One only the engine knows, lying across the most it takes at once.
    const secret = "tok_" + "Zq9".repeat(30);
    const whole: string[] = [];
    const said = "w,".repeat(49_980) + secret + ",end";
    const out = await scrub(JSON.stringify([said]) + "\n", async (text) => {
      assert.ok(text.length <= 100_000);
      if (text.includes(secret)) whole.push(text);
      return text.replaceAll(secret, "[REDACTED]");
    });
    assert.ok(whole.length > 0);
    assert.ok(!out.includes("Zq9"));
  });

  void test("a secret only its key gives away is masked, in the line's own JSON and in JSON inside a string", async () => {
    // As the engine does: a password by the name beside it, in JSON or as key=value.
    const engine = async (t: string): Promise<string> =>
      t
        .replace(/("password":\s*")[^"\\]+/g, "$1[REDACTED]")
        .replace(/password=\S+/g, "password=[REDACTED]");
    const out = await scrub('{"password":"hunter2","n":1}\n', engine);
    assert.deepEqual(JSON.parse(out), { password: "[REDACTED]", n: 1 });
    const nested = JSON.stringify({ text: '{"password":"hunter2"}' }) + "\n";
    assert.ok(!(await scrub(nested, engine)).includes("hunter2"));
  });

  void test("a line whose JSON the masking would break is masked string by string", async () => {
    const greedy = async (t: string): Promise<string> =>
      t.replace(/password.*/g, "[REDACTED]");
    const out = await scrub('{"password":"hunter2","n":1}\n', greedy);
    assert.deepEqual(JSON.parse(out), { password: "[REDACTED]", n: 1 });
  });

  void test("a token right after a color code or an escaped newline is masked", () => {
    for (const before of [
      "\u001b[32m",
      "\\u001b[1;32m",
      "\\x1b[0m",
      "\\n",
      "\\\\n",
      "\\t",
    ]) {
      assert.ok(!maskKnown(before + TOKEN).includes(SECRET), before);
      assert.ok(!maskKnown(before + ANTHROPIC).includes("Zq9"), before);
    }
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
      `\\u001b[32m${TOKEN}`,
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

const ADA = "https://githost.test 7";
const RUN = { session: "0123456789abcdef0123", who: ADA };
const PATH = "/t.jsonl";
const N1 = shipId("n1", ADA);
const N2 = shipId("n2", ADA);
const N3 = shipId("n3", ADA);

/** A session starting on the file as it is now. */
const begin = async (
  w: { dock: Dock },
  ship: Shipper,
  nativeId: string,
  run: { session: string; who: string },
): Promise<void> => {
  open = nativeId;
  await ship.begun(
    { nativeId, path: PATH, size: await w.dock.size(PATH) },
    run,
  );
};
/** The conversation open in the session that reads its rules now. */
let open = "";

/** A transcript file and githost, in memory. `sent` is every text handed to githost, taken or not. */
function world(opts: { answer: "githost" | "unasked" }) {
  let file = new Uint8Array();
  const held: string[] = [];
  const sent: { session: string; text: string }[] = [];
  const state = {
    answer: opts.answer,
    final: false,
    rules: "clear" as Rules,
    refuse: undefined as string | undefined,
  };
  const kept = new Map<string, unknown>();
  const enc = new TextEncoder();
  const githostBytes = (): number => enc.encode(held.join("")).byteLength;
  const dock: Dock = {
    append: async (session, offset, text, last) => {
      sent.push({ session, text });
      if (state.refuse !== undefined) return { refused: state.refuse };
      if (state.answer !== "githost") return { refused: "not-chosen" };
      if (offset !== githostBytes()) return { have: githostBytes() };
      held.push(text);
      if (last) state.final = true;
      return { bytes: githostBytes(), final: last };
    },
    size: async () => file.byteLength,
    read: async (_p, offset, length) => file.slice(offset, offset + length),
    redact,
    rules: async () => state.rules,
    current: async () => open,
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
  return { dock, write, held, sent, state, kept, githost: () => held.join("") };
}

void describe("sending a session's transcript", () => {
  void test("keeps it on the machine until githost takes it, then sends whole lines, scrubbed, and closes it once the session ended", async () => {
    const w = world({ answer: "unasked" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(`{"turn":1,"said":"${TOKEN}"}\n{"turn":2`);
    await ship.ship(N1);
    assert.deepEqual(
      w.sent.map((c) => c.text),
      [""],
      "asked with no text: not one line left the machine",
    );
    const own = await ship.kept(N1);
    assert.ok(own !== undefined);
    assert.equal((await ship.sent(N1, own)).local, 0, "nothing counted");

    w.state.answer = "githost";
    await ship.ship(N1);
    assert.equal(
      w.githost(),
      `{"turn":1,"said":"ghp_${"*".repeat(43)}.1.4242"}\n`,
    );

    w.write("}\n");
    await ship.ship(N1);
    assert.equal(
      w.githost().split("\n").length,
      3,
      "the second line once whole",
    );

    await ship.ended(N1);
    await ship.ship(N1);
    assert.equal(w.state.final, true);
    const closed = w.sent.length;
    await ship.ship(N1);
    assert.equal(w.sent.length, closed, "nothing more is tried");
  });

  void test("a person who says no later is heard before the next line leaves", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write('{"a":1}\n');
    await ship.ship(N1);
    w.state.answer = "unasked";
    w.write('{"b":2}\n');
    const before = w.sent.length;
    await ship.ship(N1);
    assert.deepEqual(
      w.sent.slice(before).map((c) => c.text),
      [""],
    );
  });

  void test("reads Claude Code's data rules: any rule holds, none is clear, and not known is neither", async () => {
    let rules: readonly string[] | undefined;
    const $ = {
      session: { info: async () => ({ dataRules: rules }) },
    } as unknown as Host;
    for (const [given, want] of [
      [undefined, "unknown"],
      [["zdr"], "held"],
      [["a-later-rule"], "held"],
      [[], "clear"],
    ] as const) {
      rules = given;
      assert.equal(await dock($).rules(), want);
    }
  });

  void test("sends nothing until the session's data rules are known, then what waited", async () => {
    const w = world({ answer: "githost" });
    w.state.rules = "unknown";
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write('{"a":1}\n');
    await ship.ship(N1);
    assert.deepEqual(w.sent, [], "githost isn't even asked");
    w.state.rules = "clear";
    await ship.ship(N1);
    assert.equal(w.githost(), '{"a":1}\n');
  });

  void test("a session a data rule held never goes: not once the rule is gone, not resumed, not from another session", async () => {
    const w = world({ answer: "githost" });
    w.state.rules = "held";
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write('{"a":1}\n');
    await ship.ship(N1);
    w.state.rules = "clear";
    await ship.ship(N1);
    await ship.ended(N1);
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    const next = new Shipper(w.dock);
    await begin(w, next, "n2", { ...RUN, session: "f".repeat(20) });
    await next.catchUp(N2, ADA);
    const resumed = new Shipper(w.dock);
    await begin(w, resumed, "n1", RUN);
    await resumed.ship(N1);
    assert.deepEqual(w.sent, []);
  });

  void test("a session that never learned its data rules isn't sent on another's reading", async () => {
    const w = world({ answer: "githost" });
    w.state.rules = "unknown";
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write('{"a":1}\n');
    await first.ended(N1);
    w.state.rules = "clear";
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    const next = new Shipper(w.dock);
    await begin(w, next, "n2", { ...RUN, session: "f".repeat(20) });
    await next.catchUp(N2, ADA);
    assert.deepEqual(w.sent, []);
  });

  void test("another agent's leftovers, or another githost's, are left for it, and still go when it's back", async () => {
    const w = world({ answer: "unasked" });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write('{"a":1}\n');
    await first.ship(N1);
    await first.ended(N1);
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    const before = w.sent.length;
    w.state.refuse = "no-session";
    for (const who of ["https://githost.test 8", "https://other.test 7"])
      await new Shipper(w.dock).catchUp(N2, who);
    assert.equal(w.sent.length, before, "nobody else's is even asked about");
    w.state.refuse = undefined;
    w.state.answer = "githost";
    await new Shipper(w.dock).catchUp(N3, ADA);
    assert.equal(w.githost(), '{"a":1}\n');
  });

  void test("a session that ends while a piece is going is still closed", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write('{"a":1}\n');
    const append: Dock["append"] = w.dock.append.bind(w.dock);
    let ended: Promise<void> | undefined;
    w.dock.append = async (...call) => {
      if (call[2] !== "") await (ended ??= ship.ended(N1));
      return append(...call);
    };
    await ship.ship(N1);
    assert.ok(ended !== undefined);
    assert.equal(w.state.final, true);
  });

  void test("finds where githost's copy ends when the store forgot it", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(`{"a":"${TOKEN}"}\n{"b":2}\n`);
    await ship.ship(N1);
    const before = w.githost();
    // How far it went is lost, a new line written: githost answers how much it has.
    w.kept.delete("transcript-sent/" + N1);
    w.write(`{"c":3}\n`);
    await ship.ship(N1);
    assert.equal(w.githost(), before + `{"c":3}\n`);
  });

  void test("never sends a piece over githost's most, and a line too long for one goes as a note", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const big = "x".repeat(300 << 10);
    for (let i = 0; i < 8; i++) w.write(JSON.stringify({ i, big }) + "\n");
    w.write(JSON.stringify({ huge: "y".repeat(PIECE_BYTES + 10) }) + "\n");
    w.write('{"after":1}\n');
    await ship.ship(N1);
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
    await begin(w, first, "n1", RUN);
    w.write('{"a":1}\n');
    await first.ship(N1);
    await first.ended(N1);
    // A while later the person says githost, and another session starts here.
    w.state.answer = "githost";
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    await new Shipper(w.dock).catchUp(N2, ADA);
    assert.equal(w.githost(), '{"a":1}\n');
    assert.equal(w.state.final, true);
  });

  void test("a session catching another up never undoes a data rule that comes into force there meanwhile", async () => {
    const w = world({ answer: "unasked" });
    const a = new Shipper(w.dock);
    await begin(w, a, "n1", RUN);
    w.write('{"said":"while clear"}\n');
    await a.ship(N1);
    const append: Dock["append"] = w.dock.append.bind(w.dock);
    w.state.answer = "githost";
    let turned = false;
    const racing: Dock["append"] = async (...call) => {
      const r = await append(...call);
      if (call[2] !== "" && !turned) {
        turned = true;
        // Under the rule, one session writes more and ends its turn while the other is sending.
        w.state.rules = "held";
        w.write('{"said":"SECRET"}\n');
        await a.ship(N1);
      }
      return r;
    };
    const later = Date.now() + 10 * 60_000;
    // The other session's dock: the same store and file, its own rules.
    const b = new Shipper({
      ...w.dock,
      append: racing,
      rules: async () => "clear",
      current: async () => "n2",
      now: () => later,
    });
    await b.catchUp(N2, ADA);
    assert.ok(turned, "the first piece went");
    assert.equal(w.githost(), '{"said":"while clear"}\n');
    assert.equal((await b.kept(N1))?.rules, "held", "and it still says so");
  });

  void test("what a session wrote after it last read its rules isn't sent by the next, and holds the conversation opened again", async () => {
    const w = world({ answer: "unasked" });
    const died = new Shipper(w.dock);
    await begin(w, died, "n1", RUN);
    w.write('{"type":"user","message":"one"}\n');
    await died.ship(N1);
    w.write('{"type":"user","message":"mid-turn"}\n');
    // It died there. Another session sends what it vouched for, and no more.
    w.state.answer = "githost";
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    open = "n2";
    await new Shipper(w.dock).catchUp(N2, ADA);
    assert.equal(w.githost(), '{"type":"user","message":"one"}\n');
    const again = new Shipper(w.dock);
    await begin(w, again, "n1", RUN);
    w.write('{"type":"user","message":"after"}\n');
    await again.ship(N1);
    assert.equal(w.githost(), '{"type":"user","message":"one"}\n');
    assert.equal((await again.kept(N1))?.why, "before");
  });

  void test("a conversation opened again after it ended goes on where it was, past Claude Code's own lines", async () => {
    const w = world({ answer: "githost" });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write('{"type":"user","message":"one"}\n');
    await first.ship(N1);
    await first.ended(N1);
    w.write('{"type":"mode","mode":"normal"}\n');
    const again = new Shipper(w.dock);
    await begin(w, again, "n1", RUN);
    w.write('{"type":"user","message":"two"}\n');
    await again.ship(N1);
    assert.equal(w.githost().split("\n").length, 4);
  });

  void test("a conversation that starts with text from before, as a fork does, is held, and the log says why", async () => {
    const w = world({ answer: "githost" });
    const logged: string[] = [];
    w.dock.log = (text) => void logged.push(text);
    w.write('{"type":"user","message":"said in another conversation"}\n');
    const fork = new Shipper(w.dock);
    await begin(w, fork, "n1", RUN);
    w.write('{"type":"user","message":"said in this one"}\n');
    await fork.ship(N1);
    await fork.ship(N1);
    assert.deepEqual(w.sent, []);
    assert.equal(logged.length, 1);
    assert.match(logged[0] ?? "", /text from before this session/);
  });

  void test("a session whose person opened another conversation doesn't vouch for the one it began on", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    open = "n2";
    w.write('{"type":"user","message":"written by another process"}\n');
    await ship.ship(N1);
    assert.equal(w.githost(), "");
  });

  void test("what was said as one agent never goes up as another, on this githost or elsewhere, and is still the first one's to send", async () => {
    for (const who of ["https://githost.test 8", "https://other.test 7"]) {
      const w = world({ answer: "unasked" });
      const first = new Shipper(w.dock);
      await begin(w, first, "n1", RUN);
      w.write('{"type":"user","message":"said as the first"}\n');
      await first.ship(N1);
      await first.ended(N1);
      // The same conversation opened again, connected as another agent.
      w.state.answer = "githost";
      const other = new Shipper(w.dock);
      const run = { session: "e".repeat(20), who };
      await begin(w, other, "n1", run);
      w.write('{"type":"user","message":"said as the other"}\n');
      const asked = w.sent.length;
      await other.ship(shipId("n1", who));
      await other.ended(shipId("n1", who));
      assert.equal(w.sent.length, asked, "nothing of it, not even asked");
      assert.equal((await other.kept(shipId("n1", who)))?.why, "before");
      // The first agent's next session here sends what it vouched for, and none of the other's.
      const later = Date.now() + 10 * 60_000;
      w.dock.now = () => later;
      open = "n2";
      await new Shipper(w.dock).catchUp(N2, ADA);
      assert.equal(
        w.githost(),
        '{"type":"user","message":"said as the first"}\n',
      );
      assert.ok(w.sent.every((c) => c.session === RUN.session));
    }
  });

  void test("open in two processes, a hold one of them wrote over is written again", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.state.rules = "held";
    await ship.ship(N1);
    const key = "transcript/" + N1;
    w.kept.set(key, { ...(w.kept.get(key) as object), rules: "clear" });
    await ship.ship(N1);
    assert.equal((w.kept.get(key) as { rules: string }).rules, "held");
    assert.deepEqual(w.sent, []);
  });

  void test("a conversation open as two agents at once: neither vouches for what the other writes", async () => {
    const w = world({ answer: "githost" });
    const logged: string[] = [];
    w.dock.log = (text) => void logged.push(text);
    const a = new Shipper(w.dock);
    await begin(w, a, "n1", RUN);
    w.write('{"type":"user","message":"as A, alone"}\n');
    await a.ship(N1);
    const who = "https://githost.test 8";
    const b = new Shipper(w.dock);
    await begin(w, b, "n1", { session: "e".repeat(20), who });
    w.write('{"type":"user","message":"as B"}\n');
    await a.ship(N1);
    await b.ship(shipId("n1", who));
    await a.ended(N1);
    await a.ship(N1);
    assert.equal(w.githost(), '{"type":"user","message":"as A, alone"}\n');
    assert.ok(logged.some((l) => l.includes("as another agent too")));
  });
});
