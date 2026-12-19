// Why an agent stopped, by its newest session moment (lib/account/cause-words.ts momentWords).
import assert from "node:assert/strict";
import { test } from "node:test";
import { causeWords, momentWords } from "../src/lib/account/cause-words.ts";

void test("a stop nobody chose says why in the words its cause has everywhere", () => {
  const words = (moment: "ended" | "failed", why: string) =>
    momentWords({ moment, why } as Parameters<typeof momentWords>[0]);
  assert.equal(words("ended", "budget"), causeWords("budget"));
  assert.equal(words("ended", "runner-lost"), causeWords("machine-lost"));
  assert.equal(words("failed", "start"), causeWords("start-failed"));
  assert.equal(words("failed", "wake-refused"), causeWords("wake-refused"));
  assert.equal(words("failed", "turn"), causeWords("turn-refused"));
});

void test("one that's working, waiting, or stopped by someone says nothing", () => {
  for (const [moment, why] of [
    ["started", null],
    ["waiting", "limit"],
    ["ended", "stopped"],
    ["ended", "retired"],
  ])
    assert.equal(
      momentWords({ moment, why } as Parameters<typeof momentWords>[0]),
      null,
    );
  assert.equal(momentWords(null), null);
});
