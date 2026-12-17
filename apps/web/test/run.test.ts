// Whether a status still speaks for an agent at work (lib/standing/run.ts): the count leans on it,
// so each way a session can stand is here.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lastWord,
  notNowWords,
  runOf,
  sleepsFor,
  speaksNow,
  type Moment,
  type Sessions,
} from "../src/lib/standing/run.ts";

const at = (
  moment: Moment["moment"],
  when: number,
  rest: Partial<Moment> = {},
): Moment => ({
  moment,
  why: null,
  until: null,
  detail: null,
  at: when,
  ...rest,
});
const of = (
  session: string | null,
  now: Moment | null,
  agent: (Moment & { session: string }) | null = now === null ||
  session === null
    ? null
    : { ...now, session },
): Sessions => ({ session, sessionNow: now, agentNow: agent });

void test("no session known is unknown, and still counts as what it's on", () => {
  const r = runOf(of(null, null));
  assert.deepEqual(r, { kind: "unknown" });
  assert.equal(speaksNow(r), true);
});

void test("its session running, or asleep, is at work; asleep until a time is waiting", () => {
  assert.deepEqual(runOf(of("a", at("started", 1))), { kind: "at-work" });
  // A new Remote Control link is a running session's moment: still at work.
  assert.deepEqual(runOf(of("a", at("remote-control", 1))), {
    kind: "at-work",
  });
  assert.deepEqual(runOf(of("a", at("resumed", 1))), { kind: "at-work" });
  assert.deepEqual(
    runOf(of("a", at("waiting", 1, { why: "limit", until: 9 }))),
    {
      kind: "waiting",
      until: 9,
    },
  );
});

void test("an ended or failed session is over, in a fixed word, with the runner's first line for a failed turn", () => {
  const words = (m: Moment) => {
    const r = runOf(of("a", m));
    assert.equal(speaksNow(r), false);
    return r.kind === "over"
      ? r.detail === undefined
        ? r.words
        : `${r.words}: ${r.detail}`
      : r.kind;
  };
  assert.equal(
    words(at("ended", 1, { why: "runner-lost" })),
    "its runner was lost",
  );
  assert.equal(words(at("ended", 1, { why: "stopped" })), "stopped");
  assert.equal(words(at("ended", 1, { why: "budget" })), "out of budget");
  assert.equal(
    words(at("failed", 1, { why: "start" })),
    "its session couldn't start",
  );
  assert.equal(
    words(
      at("failed", 1, {
        why: "turn",
        detail: "API Error: 529 overloaded\nretrying…",
      }),
    ),
    "its last turn failed: API Error: 529 overloaded",
  );
  assert.equal(
    words(at("failed", 1, { why: "turn", detail: "" })),
    "its last turn failed",
  );
  const long = words(at("failed", 1, { why: "turn", detail: "x".repeat(200) }));
  assert.ok(long.length < 120 && long.endsWith("…"));
});

void test("at work in a newer session is back, without having said on what; a renewal's words stand", () => {
  const back = runOf(
    of("a", at("ended", 1, { why: "stopped" }), {
      ...at("resumed", 5),
      session: "b",
    }),
  );
  assert.deepEqual(back, { kind: "back", at: 5 });
  assert.equal(speaksNow(back), false);
  assert.deepEqual(
    runOf(
      of("a", at("ended", 1, { why: "renewed" }), {
        ...at("started", 5),
        session: "b",
      }),
    ),
    { kind: "at-work" },
  );
  // A newer session that's over says why, whatever the first one did.
  const r = runOf(
    of("a", at("ended", 1, { why: "renewed" }), {
      ...at("ended", 5, { why: "budget" }),
      session: "b",
    }),
  );
  assert.equal(r.kind === "over" ? r.words : r.kind, "out of budget");
});

void test("its own session's word is newer than an older one's elsewhere", () => {
  // Said in its newest session: the agent's moment is the same one.
  assert.deepEqual(
    runOf(of("b", at("started", 5), { ...at("started", 5), session: "b" })),
    {
      kind: "at-work",
    },
  );
});

void test('what happened to it, after its name or as "It"', () => {
  const failed = {
    kind: "over",
    words: "its last turn failed",
    at: 0,
    detail: undefined,
  } as const;
  assert.equal(notNowWords("tiler", failed), "tiler's last turn failed");
  assert.equal(notNowWords("It", failed), "Its last turn failed");
  assert.equal(
    notNowWords("It", { ...failed, words: "stopped" }),
    "It was stopped",
  );
  assert.equal(
    notNowWords("It", { ...failed, words: "out of budget" }),
    "It is out of budget",
  );
  assert.equal(
    notNowWords("pricer", { kind: "back", at: 0 }),
    "pricer is at work again without saying on what",
  );
  assert.equal(notNowWords("router", { kind: "at-work" }), undefined);
});

void test("asleep for a while reads as a duration: another hour, not \"until in 1 h\"", () => {
  const now = 1_000_000_000;
  const min = 60_000;
  assert.equal(sleepsFor(now + 65 * min, now), "another hour");
  assert.equal(sleepsFor(now + 20 * min, now), "another 20 minutes");
  assert.equal(sleepsFor(now + 30_000, now), "another minute");
  assert.equal(sleepsFor(now + 3 * 60 * min, now), "another 3 hours");
  assert.equal(sleepsFor(now + 50 * 60 * min, now), "another 2 days");
});

void test("words from a session that's over, or left for a newer one, are its last word", () => {
  assert.equal(lastWord(undefined), false);
  assert.equal(lastWord({ kind: "at-work" }), false);
  assert.equal(lastWord({ kind: "waiting", until: 1 }), false);
  assert.equal(lastWord({ kind: "back", at: 1 }), true);
  assert.equal(
    lastWord({ kind: "over", words: "stopped", at: 1, detail: undefined }),
    true,
  );
});
