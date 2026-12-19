// githost's plugin sending an agent's transcript from a person's own machine (requirements §7):
// scrubbed here before anything leaves, whole lines at a time, only once githost takes it, and
// found again where githost's copy ends.
//
//   node --test plugins/githost/test/transcript.test.ts

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findLeaks } from "../../../packages/lib/src/leaked.ts";
import { KNOWN_KEYS } from "../../../packages/lib/src/known-keys.ts";
import { parse } from "../../../apps/web/src/lib/transcript.ts";
import {
  type Dock,
  type Host,
  type Rules,
  clearedFrom,
  dock,
  GITHOST_TOKEN,
  hideHome,
  KEY_PREFIXES,
  PIECE_BYTES,
  Shipper,
  shipId,
  maskKnown,
  scrub,
} from "../hooks/register.ts";
import { bareHost } from "./stub.ts";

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

  void test("no email address leaves, the person's own or anyone's, wherever a line has it", async () => {
    for (const said of [
      "jos\u00e9@example.org",
      "ada@b\u00fccher.example",
      "o'ada@example.org",
      "\u0430\u0434\u0430@\u043f\u043e\u0447\u0442\u0430.\u0440\u0444",
    ])
      assert.equal(maskKnown(said), "[email]");
    const address = "ada.k+work@mail.example.org";
    const lines = [
      {
        type: "user",
        message: { content: `I'm ${address}, also <${address}>.` },
      },
      { type: "attachment", attachment: { text: `userEmail\n${address}.\n` } },
      { type: "user", by: address, [address]: 1 },
      {
        type: "user",
        message: `https://example.org/?u=${encodeURIComponent(address)}&n=1`,
      },
      { type: "user", message: JSON.stringify({ email: address }) },
      { type: "user", [`x\n${address}`]: `line\n${address}` },
      { type: "user", message: "Author: A Person <ADA@EXAMPLE.ORG>" },
    ];
    const out = await scrub(
      lines.map((l) => JSON.stringify(l) + "\n").join("") +
        '{"type":"user","message":"ada.k\\u0040mail.example.org"}\n' +
        `not json ${address}\n`,
      redact,
    );
    assert.doesNotMatch(out, /ada|mail\.example/i);
    assert.equal(out.split("\n").length, lines.length + 3);
    // What only looks like one stays: how a repository or a package is named.
    for (const said of [
      "git@github.com:mona/kiosk.git",
      "react@19.2.0",
      "@types/node",
    ])
      assert.equal(maskKnown(said), said);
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
      `ghw_${SECRET}.1.5 ghb_${SECRET}.1.6`,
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
    { nativeId, path: PATH, size: await w.dock.size(PATH), at: NOW },
    run,
  );
};
/** The conversation open in the session that reads its rules now. */
let open = "";

/** When these tests' conversations began, and said all they say. */
const NOW = Date.now();
/** A line of the conversation, as Claude Code writes one. */
const line = (type: string, more: object, at = NOW): string =>
  JSON.stringify({ type, timestamp: new Date(at).toISOString(), ...more }) +
  "\n";
const message = (text: string): object => ({
  message: { content: [{ type: "text", text }] },
});
const say = (text: string, at = NOW): string => line("user", message(text), at);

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
    home: async () => "/Users/ada",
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
    const second = say("two");
    w.write(say(TOKEN) + second.slice(0, 20));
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
    assert.equal(w.githost(), say(`ghp_${"*".repeat(43)}.1.4242`));

    w.write(second.slice(20));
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
    w.write(say("a1"));
    await ship.ship(N1);
    w.state.answer = "unasked";
    w.write(say("b2"));
    const before = w.sent.length;
    await ship.ship(N1);
    assert.deepEqual(
      w.sent.slice(before).map((c) => c.text),
      [""],
    );
  });

  void test("reads Claude Code's data rules: any rule holds, none is clear, and not known is neither", async () => {
    let rules: readonly string[] | undefined;
    const bare = bareHost();
    const $: Host = {
      ...bare,
      session: { ...bare.session, info: async () => ({ dataRules: rules }) },
    };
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
    w.write(say("a1"));
    await ship.ship(N1);
    assert.deepEqual(w.sent, [], "githost isn't even asked");
    w.state.rules = "clear";
    await ship.ship(N1);
    assert.equal(w.githost(), say("a1"));
  });

  void test("a session a data rule held never goes: not once the rule is gone, not resumed, not from another session", async () => {
    const w = world({ answer: "githost" });
    w.state.rules = "held";
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("a1"));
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
    w.write(say("a1"));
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
    w.write(say("a1"));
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
    assert.equal(w.githost(), say("a1"));
  });

  void test("a session that ends while a piece is going is still closed", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("a1"));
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
    w.write(say("c3"));
    await ship.ship(N1);
    assert.equal(w.githost(), before + say("c3"));
  });

  void test("never sends a piece over githost's most, and a line too long for one goes as a note", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const big = "x".repeat(300 << 10);
    for (let i = 0; i < 8; i++) w.write(say(String(i) + big));
    w.write(say("y".repeat(PIECE_BYTES + 10)));
    w.write(say("after1"));
    await ship.ship(N1);
    for (const piece of w.held)
      assert.ok(new TextEncoder().encode(piece).byteLength <= PIECE_BYTES);
    const lines = w
      .githost()
      .split("\n")
      .filter((l) => l !== "");
    assert.equal(lines.length, 10);
    assert.match(lines[8] ?? "", /too long to send/);
    assert.equal(lines[9] + "\n", say("after1"));
  });

  void test("what an earlier session left goes from the next session on the machine", async () => {
    const w = world({ answer: "unasked" });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("a1"));
    await first.ship(N1);
    await first.ended(N1);
    // A while later the person says githost, and another session starts here.
    w.state.answer = "githost";
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    await new Shipper(w.dock).catchUp(N2, ADA);
    assert.equal(w.githost(), say("a1"));
    assert.equal(w.state.final, true);
  });

  void test("a session catching another up never undoes a data rule that comes into force there meanwhile", async () => {
    const w = world({ answer: "unasked" });
    const a = new Shipper(w.dock);
    await begin(w, a, "n1", RUN);
    w.write(say("while clear"));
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
        w.write(say("SECRET"));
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
    assert.equal(w.githost(), say("while clear"));
    assert.equal((await b.kept(N1))?.rules, "held", "and it still says so");
  });

  void test("what a session wrote after it last read its rules isn't sent by the next, and holds the conversation opened again", async () => {
    const w = world({ answer: "unasked" });
    const died = new Shipper(w.dock);
    await begin(w, died, "n1", RUN);
    w.write(say("one"));
    await died.ship(N1);
    w.write(say("mid-turn"));
    // It died there. Another session sends what it vouched for, and no more.
    w.state.answer = "githost";
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    open = "n2";
    await new Shipper(w.dock).catchUp(N2, ADA);
    assert.equal(w.githost(), say("one"));
    const again = new Shipper(w.dock);
    await begin(w, again, "n1", RUN);
    w.write(say("after"));
    await again.ship(N1);
    assert.equal(w.githost(), say("one"));
    assert.equal((await again.kept(N1))?.why, "before");
  });

  void test("a conversation opened again after it ended goes on where it was, past Claude Code's own lines", async () => {
    const w = world({ answer: "githost" });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("one"));
    await first.ship(N1);
    await first.ended(N1);
    w.write('{"type":"mode","mode":"normal"}\n');
    const again = new Shipper(w.dock);
    await begin(w, again, "n1", RUN);
    w.write(say("two"));
    await again.ship(N1);
    assert.equal(w.githost(), say("one") + say("two"));
  });

  void test("a conversation that starts with text from before, as a fork does, is held, and the log says why", async () => {
    const w = world({ answer: "githost" });
    const logged: string[] = [];
    w.dock.log = (text) => void logged.push(text);
    w.write(say("said in another conversation"));
    const fork = new Shipper(w.dock);
    await begin(w, fork, "n1", RUN);
    w.write(say("said in this one"));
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
    w.write(say("written by another process"));
    await ship.ship(N1);
    assert.equal(w.githost(), "");
  });

  void test("what was said as one agent never goes up as another, on this githost or elsewhere, and is still the first one's to send", async () => {
    for (const who of ["https://githost.test 8", "https://other.test 7"]) {
      const w = world({ answer: "unasked" });
      const first = new Shipper(w.dock);
      await begin(w, first, "n1", RUN);
      w.write(say("said as the first"));
      await first.ship(N1);
      await first.ended(N1);
      // The same conversation opened again, connected as another agent.
      w.state.answer = "githost";
      const other = new Shipper(w.dock);
      const run = { session: "e".repeat(20), who };
      await begin(w, other, "n1", run);
      w.write(say("said as the other"));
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
      assert.equal(w.githost(), say("said as the first"));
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
    w.write(say("as A, alone"));
    await a.ship(N1);
    const who = "https://githost.test 8";
    const b = new Shipper(w.dock);
    await begin(w, b, "n1", { session: "e".repeat(20), who });
    w.write(say("as B"));
    await a.ship(N1);
    await b.ship(shipId("n1", who));
    await a.ended(N1);
    await a.ship(N1);
    assert.equal(w.githost(), say("as A, alone"));
    assert.ok(logged.some((l) => l.includes("as another agent too")));
  });

  void test("only the conversation leaves: what else Claude Code keeps in its file stays, known or not, and where githost's copy ends is still found", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const queued = line("attachment", {
      attachment: { type: "queued_command", prompt: "and this" },
    });
    const kept = [
      "session-owner",
      "api-request",
      "api-request-blob",
      "attachment",
      "data-flow-records",
      "a-later-type",
    ].map((t) => line(t, { text: "STAYS" }));
    w.write(kept.join("") + say("one") + "STAYS, not JSON\n");
    w.write(line("assistant", message("two")) + kept.join("") + queued);
    w.write(line("api-request-blob", { text: "STAYS".repeat(500_000) }));
    w.write(line("system", { subtype: "compact_boundary" }));
    await ship.ship(N1);
    const all =
      say("one") +
      line("assistant", message("two")) +
      queued +
      line("system", { subtype: "compact_boundary" });
    assert.equal(w.githost(), all);
    assert.ok(w.sent.every((c) => !c.text.includes("STAYS")));

    // How far it went is lost, with githost's copy ending inside what one read holds.
    w.kept.delete("transcript-sent/" + N1);
    w.write(kept.join("") + say("three"));
    await ship.ship(N1);
    assert.equal(w.githost(), all + say("three"));
  });

  void test("a fork whose history is copied in after it starts is held, by what its lines say", async () => {
    const before = NOW - 10 * 60_000;
    for (const copied of [
      say("said in another conversation", before),
      line("derived-from", {}) + say("copied just now"),
      JSON.stringify({ type: "user", ...message("no saying when") }) + "\n",
    ]) {
      const w = world({ answer: "githost" });
      const logged: string[] = [];
      w.dock.log = (text) => void logged.push(text);
      const fork = new Shipper(w.dock);
      await begin(w, fork, "n1", RUN);
      w.write(copied + say("said in this one"));
      await fork.ship(N1);
      w.write(say("and this"));
      await fork.ended(N1);
      await fork.ship(N1);
      assert.deepEqual(w.sent, []);
      assert.equal((await fork.kept(N1))?.why, "before");
      assert.match(logged[0] ?? "", /\((user|derived-from)\)/);
    }
  });

  void test("a conversation opened again long after goes on: its old lines were vouched for as they were written", async () => {
    const w = world({ answer: "githost" });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("one"));
    await first.ship(N1);
    await first.ended(N1);
    const later = NOW + 86_400_000;
    const again = new Shipper(w.dock);
    open = "n1";
    const size = await w.dock.size(PATH);
    await again.begun({ nativeId: "n1", path: PATH, size, at: later }, RUN);
    w.write(say("two", later));
    await again.ship(N1);
    assert.equal(w.githost(), say("one") + say("two", later));
  });

  void test("a line left unfinished as a session starts holds it: nothing says what it'll be", async () => {
    const w = world({ answer: "githost" });
    const text = say("another's");
    w.write(text.slice(0, 20));
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(text.slice(20));
    await ship.ship(N1);
    assert.deepEqual(w.sent, []);
  });

  void test("a hold written while the file was being read stays", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("one"));
    const read: Dock["read"] = w.dock.read.bind(w.dock);
    let turned = false;
    w.dock.read = async (...a) => {
      if (!turned) {
        turned = true;
        w.state.rules = "held";
        await ship.ended(N1);
      }
      return read(...a);
    };
    await ship.ship(N1);
    assert.ok(turned);
    const own = await ship.kept(N1);
    assert.deepEqual([own?.rules, own?.ended], ["held", true]);
    assert.deepEqual(w.sent, []);
  });

  void test("the session page shows the same of what was sent as of the whole file, and no field it doesn't show leaves", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const extra = { requestId: "STAYS", userType: "STAYS", cwd: "/work/kiosk" };
    const text = (t: string): object => ({ type: "text", text: t, x: "STAYS" });
    const user = (content: unknown, more: object = {}): string =>
      line("user", { ...extra, ...more, message: { role: "user", content } });
    w.write(
      [
        user("a string"),
        user([text("<system-reminder>STAYS</system-reminder>and words")]),
        user("<system-reminder>STAYS</system-reminder>"),
        user("STAYS, Claude Code's own", { isMeta: true }),
        user("STAYS, a summary", { isCompactSummary: true }),
        user("<command-name>/status</command-name> STAYS"),
        user("<local-command-stdout>Account: STAYS</local-command-stdout>"),
        user("<local-command-stderr>STAYS</local-command-stderr>"),
        user("<bash-input>sign-in --now</bash-input>"),
        // An output holding the tags around it, or cut short, and reminders before, in and after one.
        ...[
          "<bash-stdout>a</bash-stdout>STAYS</bash-stdout><bash-stderr></bash-stderr>",
          "<bash-stdout></bash-stdout><bash-stderr>a</bash-stdout>STAYS</bash-stderr>",
          "<bash-stdout>STAYS, cut",
          "<bash-stdout>a<system-reminder>b</bash-stdout>STAYS<system-reminder>STAYS</system-reminder>",
        ].flatMap((t) => [user(t), user("<bash-input>ls</bash-input>" + t)]),
        user(
          "<bash-stdout>STAYS\n</bash-stdout><bash-stderr>STAYS</bash-stderr>",
        ),
        user(
          [
            {
              type: "tool_result",
              tool_use_id: "t1",
              x: "STAYS",
              content: [
                text("an answer"),
                { type: "image", source: { data: "STAYS" } },
              ],
            },
          ],
          { toolUseResult: { x: "STAYS" } },
        ),
        line("assistant", {
          ...extra,
          message: {
            id: "STAYS",
            usage: { x: "STAYS" },
            content: [
              { type: "thinking", thinking: "hm", signature: "STAYS" },
              { type: "redacted_thinking", data: "STAYS" },
              text("said"),
              {
                type: "tool_use",
                id: "t1",
                name: "Read",
                input: { file_path: "/work/kiosk/a.ts" },
              },
            ],
          },
        }),
        line("system", { subtype: "api_error", error: { headers: "STAYS" } }),
        line("system", { subtype: "compact_boundary", x: "STAYS" }),
        ...["and this", "<task-notification>STAYS</task-notification>"].map(
          (prompt) =>
            line("attachment", {
              attachment: { type: "queued_command", prompt, x: "STAYS" },
            }),
        ),
      ].join(""),
    );
    await ship.ship(N1);
    assert.doesNotMatch(w.githost(), /STAYS/);
    const page = (t: string): unknown => {
      const { rows, answers } = parse(t);
      return { rows: rows.map((r) => ({ ...r, n: 0 })), answers };
    };
    const whole = new TextDecoder().decode(await w.dock.read(PATH, 0, 1 << 20));
    assert.deepEqual(page(w.githost()), page(whole));
    assert.equal(parse(w.githost()).rows.length, 18);
    assert.match(
      JSON.stringify(page(w.githost())),
      /"! sign-in --now".*"\(What it printed isn't shown\. Claude's answer may repeat it\.\)"/,
    );
  });

  void test("the person's home folder goes as ~, in a path and in a project folder's name", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(
      line("user", {
        cwd: "/Users/ada/kiosk", // paths-ok: a made-up home, what hideHome masks
        ...message("/Users/ada/kiosk/a.ts ~/.claude/projects/-Users-ada-kiosk"), // paths-ok: a made-up home, what hideHome masks
      }),
    );
    await ship.ship(N1);
    assert.equal(
      w.githost(),
      line("user", {
        cwd: "~/kiosk",
        ...message("~/kiosk/a.ts ~/.claude/projects/-home-kiosk"),
      }),
    );
    assert.equal(
      hideHome("/Users/adam /Users/ada.", "/Users/ada"),
      "/Users/adam ~.",
    );
    assert.equal(
      hideHome("a -root flag, /root/x", "/root"),
      "a -root flag, ~/x",
    );
    for (const path of ["%2FUsers%2Fada", "\\/Users\\/ada"])
      assert.equal(hideHome(path + "/x", "/Users/ada"), "~/x");
    const win = "C:\\Users\\ada";
    assert.equal(hideHome(JSON.stringify(win + "\\x"), win), '"~\\\\x"');
    const device = "\\\\?\\C:\\Users\\ada\\x";
    assert.equal(hideHome(device, win), "\\\\?\\~\\x");
    const share = "\\\\server\\ada";
    assert.equal(hideHome(JSON.stringify(share + "\\x"), share), '"~\\\\x"');
    assert.equal(hideHome("C:/Users/ada/x", win), "~/x"); // paths-ok: a made-up home, what hideHome masks
    assert.equal(hideHome("C:%5C%5CUsers%5C%5Cada", win), "~");
    assert.equal(hideHome("/a", ""), "/a");
    // Nested JSON doubles its backslashes at every level: a long run mustn't stall the session.
    const run = "\\".repeat(300_000) + "%5c".repeat(100_000);
    const began = performance.now();
    for (const home of ["/Users/ada", win, share])
      assert.equal(hideHome(run + "x", home), run + "x");
    assert.equal(
      hideHome("\\".repeat(300_000) + "/Users/ada/x", "/Users/ada"), // paths-ok: a made-up home, what hideHome masks
      "~/x",
    );
    assert.ok(performance.now() - began < 10_000);
    assert.equal(hideHome("/home/a-b.c/x", "/home/a-b.c"), "~/x"); // paths-ok: a made-up home, what hideHome masks
  });

  void test("a path that's a key has the home folder hidden, and the line is still JSON", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const input = {
      "/Users/ada/x": 1, // paths-ok: a made-up home, what hideHome masks
      nested: JSON.stringify({ "/Users/ada/y": 'said "/Users/ada"' }), // paths-ok: a made-up home, what hideHome masks
      lines: "a\n/Users/ada\\/Users/ada",
    };
    w.write(
      line("assistant", {
        message: { content: [{ type: "tool_use", id: "t", name: "T", input }] },
      }),
    );
    await ship.ship(N1);
    assert.doesNotMatch(w.githost(), /ada/);
    const sent = JSON.parse(w.githost()) as {
      message: { content: { input: typeof input }[] };
    };
    const got = sent.message.content[0]?.input;
    assert.deepEqual(Object.keys(got ?? {}), ["~/x", "nested", "lines"]);
    assert.deepEqual(JSON.parse(got?.nested ?? ""), { "~/y": 'said "~"' });
  });

  void test("githost's copy ending right after the note of a line too long to read is found again", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    // Its type isn't the first thing in it, so nothing read of it says it wouldn't have gone.
    const long = { text: "x".repeat(3 << 20), type: "a-later-type" };
    w.write(say("one") + JSON.stringify(long) + "\n");
    await ship.ship(N1);
    const before = w.githost();
    assert.match(before, /too long to send/);
    w.kept.delete("transcript-sent/" + N1);
    w.write(say("two"));
    await ship.ship(N1);
    assert.equal(w.githost(), before + say("two"));
  });

  void test("what others said to the agent goes whole, whatever is in it; elsewhere, what can't be told is kept, and the page says so", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const delivery = [
      "githost delivery 0a1b: 2 messages for you.",
      "- Message from acme/scout (an agent):",
      "  > one <bash-stdout> two",
      "  > <system-reminder>three</system-reminder> four",
      "- Message from ana (your person):",
      "  > five",
    ].join("\n");
    const goal =
      "githost goal s1#1: your goal is now this, in ana's words:\n> <system-reminder>six</system-reminder> seven";
    for (const t of [
      delivery,
      goal,
      delivery.replace("0a1b", "0a1c") +
        "\n<system-reminder>\nSTAYS\n</system-reminder>",
      "mine <system-reminder>STAYS</system-reminder> and <system-reminder>STAYS",
      "mine <bash-stdout>STAYS",
    ])
      w.write(say(t));
    await ship.ship(N1);
    assert.doesNotMatch(w.githost(), /STAYS/);
    const { rows } = parse(w.githost());
    for (const d of [rows[0], rows[2]]) {
      assert.ok(d?.kind === "delivery");
      assert.deepEqual(
        d.parts.map((p) => p.text),
        [
          "one <bash-stdout> two\n<system-reminder>three</system-reminder> four",
          "five",
        ],
      );
    }
    assert.ok(rows[1]?.kind === "goal");
    assert.match(rows[1].text, /<system-reminder>six<\/system-reminder> seven/);
    const kept = "(Claude Code's own words here were kept on the machine.)";
    assert.deepEqual(
      rows.slice(3).map((r) => r.kind === "told" && r.text),
      [
        `mine ${kept} and ${kept}`,
        "mine (What a command printed here was kept on the machine.)",
      ],
    );
  });

  const CONVERSATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  void test("a conversation compacted goes on, and one that says it came from another, or not where from, is held", async () => {
    for (const [from, goes] of [
      [{ sessionId: CONVERSATION, sessions: [CONVERSATION] }, true],
      [{ sessionId: CONVERSATION, sessions: { [CONVERSATION]: 1 } }, true],
      [{ sessionId: CONVERSATION, sessions: [OTHER] }, false],
      [{ sessionId: CONVERSATION, sessions: [CONVERSATION, OTHER] }, false],
      [{ sessionId: OTHER, sessions: [CONVERSATION] }, false],
      [{ sessionId: CONVERSATION, sessions: [] }, false],
      [{ sessionId: CONVERSATION }, false],
    ] as const) {
      const w = world({ answer: "githost" });
      const ship = new Shipper(w.dock);
      await begin(w, ship, CONVERSATION, RUN);
      const id = shipId(CONVERSATION, ADA);
      w.write(say("one"));
      await ship.ship(id);
      w.write(line("derived-from", from) + say("two"));
      await ship.ship(id);
      assert.equal(
        w.githost(),
        goes ? say("one") + say("two") : say("one"),
        JSON.stringify(from),
      );
    }
  });

  void test("one begun by /clear may say it came from the one before it, then and when it's opened again", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    open = CONVERSATION;
    const id = shipId(CONVERSATION, ADA);
    const start = { nativeId: CONVERSATION, path: PATH, size: 0, at: NOW };
    const from = line("derived-from", { sessions: [OTHER, CONVERSATION] });
    w.write(from);
    await ship.begun({ ...start, from: [OTHER] }, RUN);
    w.write(say("one"));
    await ship.ship(id);
    await ship.ended(id);
    const again = new Shipper(w.dock);
    await begin(w, again, CONVERSATION, RUN);
    w.write(from + say("two"));
    await again.ship(id);
    assert.equal(w.githost(), say("one") + say("two"));
  });

  void test("one held by its data rules is never one a conversation /clear began may say it came from", () => {
    assert.deepEqual(clearedFrom("c2", { rules: "clear", from: ["c1"] }), [
      "c2",
      "c1",
    ]);
    assert.deepEqual(clearedFrom("c2", undefined), ["c2"]);
    assert.deepEqual(clearedFrom("c2", { rules: "held", from: ["c1"] }), []);
  });

  void test("what was vouched for and never sent goes as the conversation is opened again, before anything holds it", async () => {
    const w = world({ answer: "unasked" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("one"));
    await ship.ship(N1);
    w.state.answer = "githost";
    const again = new Shipper(w.dock);
    await begin(w, again, "n1", RUN);
    await again.leftOver(N1);
    assert.equal(w.githost(), say("one"));
    const asked = w.sent.length;
    await again.leftOver(N1);
    assert.equal(w.sent.length, asked, "nothing left, nothing asked");
  });
});
