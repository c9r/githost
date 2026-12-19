// githost's own tokens found in bytes (src/leaked.ts): where, whose, and written over in place.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  findLeaks,
  LEAK_TAIL,
  MAX_LEAKS,
  MAX_TOKEN,
  redact,
} from "../src/leaked.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const SECRET = "A".repeat(20) + "b-c_d" + "9".repeat(18);

function token(kind = "p", accountId = 42, version = 1): string {
  return `gh${kind}_${SECRET}.${String(version)}.${String(accountId)}`;
}

void describe("findLeaks", () => {
  void it("finds each kind auth mints, with its byte offsets and account", () => {
    for (const kind of ["p", "o", "u", "r", "c", "a", "n", "w", "b"]) {
      const text = `export TOKEN=${token(kind, 7)}\n`;
      const { leaks, more } = findLeaks(enc.encode(text));
      assert.equal(more, false);
      assert.deepEqual(leaks, [
        {
          start: 13,
          end: 13 + token(kind, 7).length,
          token: token(kind, 7),
          accountId: 7,
        },
      ]);
    }
  });

  void it("counts offsets in bytes, past multi-byte characters", () => {
    const before = "é😀 ";
    const { leaks } = findLeaks(enc.encode(before + token()));
    assert.equal(leaks[0]?.start, enc.encode(before).length);
  });

  void it("finds none in look-alikes", () => {
    for (const text of [
      `ghx_${SECRET}.1.42`, // no such kind
      `ghs_${SECRET}.1.42`, // `s` is the stored kind; a session token's text is gho_
      `ghp_${SECRET.slice(1)}.1.42`, // a secret too short
      `ghp_${SECRET}.0.42`, // no version 0
      `ghp_${SECRET}.1.0`, // no account 0
      `ghp_${SECRET}.1.${"1".repeat(17)}`, // an account id too long
      `ghp_${SECRET}`, // the pre-versioned shape: no account in it
      "gha_agent",
    ])
      assert.deepEqual(findLeaks(enc.encode(text)).leaks, [], text);
  });

  void it("finds a token whatever comes before it, as in a transcript's escapes", () => {
    for (const before of ["\u001b[32m", "\\n", "x", "_", "9", "é"]) {
      const text = before + token("p", 7);
      const { leaks } = findLeaks(enc.encode(text));
      assert.deepEqual(
        leaks.map((l) => [l.start, l.token]),
        [[enc.encode(before).length, token("p", 7)]],
        JSON.stringify(before),
      );
    }
  });

  void it("takes the longest token whole, and says MAX_TOKEN is its length", () => {
    const longest = token("p", 1_234_567_890_123_456, 999_999);
    assert.equal(longest.length, MAX_TOKEN);
    assert.equal(findLeaks(enc.encode(longest)).leaks[0]?.token, longest);
  });

  void it("stops at MAX_LEAKS and says there were more", () => {
    const many = Array.from({ length: MAX_LEAKS + 1 }, (_, i) =>
      token("p", i + 1),
    ).join(" ");
    const { leaks, more } = findLeaks(enc.encode(many));
    assert.equal(leaks.length, MAX_LEAKS);
    assert.equal(more, true);
  });

  void it("finds a token split anywhere across two pieces, given the first's LEAK_TAIL", () => {
    const whole = enc.encode(
      "say " + token("p", 1_234_567_890_123_456, 999_999),
    );
    for (let cut = 1; cut < whole.length; cut += 1) {
      const first = whole.slice(0, cut);
      const second = whole.slice(cut);
      const tail = first.slice(Math.max(0, first.length - LEAK_TAIL));
      const joined = new Uint8Array(tail.length + second.length);
      joined.set(tail);
      joined.set(second, tail.length);
      const inFirst = findLeaks(first).leaks.length;
      const inJoined = findLeaks(joined).leaks.length;
      assert.equal(inFirst + inJoined >= 1, true, String(cut));
    }
  });
});

void describe("redact", () => {
  void it("writes the secret over with *, byte for byte, keeping kind, version and account", () => {
    const text = `a ${token("a", 9)} b ${token("p", 10)}`;
    const bytes = enc.encode(text);
    const out = redact(bytes, findLeaks(bytes).leaks);
    assert.equal(out.length, bytes.length);
    const stars = "*".repeat(43);
    assert.equal(dec.decode(out), `a gha_${stars}.1.9 b ghp_${stars}.1.10`);
    // The input is left as it was.
    assert.equal(dec.decode(bytes), text);
  });
});
