// The reach line's words (lib/reach.ts): which mentions read, what each state says, and when the
// agent reads the comment, which who writes it decides; there's no choice to make.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  markWords,
  goalIsHere,
  mentionIds,
  mentions,
  moreWords,
  nowWords,
  statePieces,
  type ReachHere,
  type ReachRead,
} from "../src/lib/reach.ts";

const read = (over: Partial<ReachRead> = {}): ReachRead => ({
  state: "working",
  goal: null,
  owner: "ines",
  funder: "ines",
  may_now: false,
  manage: false,
  ...over,
});
const words = (login: string, r: ReachRead, here: ReachHere | null) =>
  login +
  statePieces(login, r, here, "ines")
    .map((p) => p.text)
    .join("");
const file: ReachHere = {
  kind: "file",
  repo: "acme/orbit",
  path: "issues/reverse-ga.md",
};
const pull: ReachHere = { kind: "pull", repo: "acme/atlas", number: 11 };

void test("mentions: in prose, complete, once each, in order", () => {
  assert.deepEqual(
    mentions("@builder-7 hold the push. @Scout, re-run. @builder-7 again."),
    ["builder-7", "scout"],
  );
  // Still being typed: nothing follows the name yet.
  assert.deepEqual(mentions("thanks @build"), []);
  assert.deepEqual(mentions("thanks @builder-7 "), ["builder-7"]);
});

void test("mentions: an agent by its full login, a person's or an organization's", () => {
  assert.deepEqual(
    mentions(
      "@ines/builder-7 hold the push. @acme/scout.v2, re-run. Ask @Ines/Builder-7.",
    ),
    ["ines/builder-7", "acme/scout.v2"],
  );
  // Still being typed, after the owner or within the name: nothing yet.
  assert.deepEqual(mentions("thanks @ines/"), []);
  assert.deepEqual(mentions("thanks @ines/build"), []);
  assert.deepEqual(mentions("thanks @ines/builder-7 "), ["ines/builder-7"]);
});

void test("mentions: never in code, a fence or a quote, nor an email or a path", () => {
  const draft = [
    "`@inline` code",
    "```",
    "@fenced here",
    "```",
    "> @quoted said",
    "mail me@example.com and see a/@b ",
    "@real one",
  ].join("\n");
  assert.deepEqual(mentions(draft), ["real"]);
});

void test("the goal is 'this issue' only on its own issue, never on a pull request", () => {
  const g = {
    repo: "acme/orbit",
    path: "issues/reverse-ga.md",
    title: "Reverse geocoding GA",
  };
  assert.equal(goalIsHere(g, file), true);
  assert.equal(
    words("builder-7", read({ goal: g }), file),
    "builder-7 is working on this issue. It reads this at its next pause.",
  );
  const six = {
    repo: "acme/atlas",
    number: 6,
    title: "Queries with diacritics return 404",
  };
  assert.equal(goalIsHere(six, { ...pull, number: 6 }), false);
  assert.equal(
    words("builder-7", read({ goal: six }), pull),
    "builder-7 is working on Queries with diacritics return 404 atlas#6. It reads this at its next pause.",
  );
  assert.equal(
    words("builder-7", read(), pull),
    "builder-7 is working. It reads this at its next pause.",
  );
});

void test("without the role: the state and when it reads it", () => {
  assert.equal(
    words("scout", read({ state: "asleep" }), null),
    "scout is asleep. It reads this when it next wakes.",
  );
});

void test("with the role: the mention asks it to look now, and says what that does", () => {
  assert.equal(
    words("builder-7", read({ may_now: true }), null),
    "builder-7 is working. It reads this after the step it's on.",
  );
  assert.equal(
    words("scout", read({ state: "asleep", may_now: true }), null),
    "scout is asleep. It starts on its runner and reads this first.",
  );
  // Stopped or out of budget, a mention can't reach it now, whoever writes it.
  assert.equal(
    words("planner", read({ state: "stopped", may_now: true }), null),
    "planner is stopped. It reads this when ines starts it again.",
  );
});

void test("stopped and out of budget: Start it… and Fund it… only for its person or chain", () => {
  assert.equal(
    words("planner", read({ state: "stopped", manage: true }), null),
    "planner is stopped. It reads this when ines starts it again. Start it…",
  );
  assert.equal(
    words("planner", read({ state: "stopped" }), null),
    "planner is stopped. It reads this when ines starts it again.",
  );
  assert.equal(
    words("ledger-bot", read({ state: "exhausted", funder: "pat" }), null),
    "ledger-bot is out of budget. It reads this once pat funds it.",
  );
});

void test("elsewhere is working, its goal unnamed: a mention reaches it as it would here", () => {
  assert.equal(
    words("builder-7", read({ state: "elsewhere", may_now: true }), file),
    "builder-7 is working elsewhere. It reads this after the step it's on.",
  );
  assert.equal(
    words("builder-7", read({ state: "elsewhere" }), file),
    "builder-7 is working elsewhere. It reads this at its next pause.",
  );
});

void test("a goal in the same repository is 'this issue' whether named bare or in full", () => {
  const g = {
    repo: "acceptance/orbit",
    path: "issues/reverse-ga.md",
    title: "Reverse geocoding GA",
  };
  assert.equal(
    goalIsHere(g, {
      kind: "file",
      repo: "orbit",
      path: "issues/reverse-ga.md",
    }),
    true,
  );
});

void test("a wake says whose budget it spends", () => {
  assert.equal(
    nowWords({ state: "asleep", funder: "rhea" }, "ines"),
    "It wakes, on the budget rhea gave it, and reads this first.",
  );
  assert.equal(
    nowWords({ state: "asleep", funder: "ines" }, "ines"),
    "It starts on its runner and reads this first.",
  );
  assert.equal(
    nowWords({ state: "working", funder: "rhea" }, "ines"),
    "It reads this after the step it's on.",
  );
});

void test("past the rows, a count", () => {
  assert.equal(
    moreWords(1),
    "…and 1 more agent, who reads it at their next pause.",
  );
});

void test("the mark: what its author did, the same words for a working or an asleep agent", () => {
  assert.equal(markWords([]), null);
  const m = markWords(["builder-7", "scout"])!;
  assert.equal(
    `${m.lead}${m.names.join(" and ")}${m.tail}`,
    " and asked builder-7 and scout to look now",
  );
});

void test("an untitled goal: its reference, or its file's name, is the link", () => {
  const untitled = {
    repo: "acme/atlas",
    path: "projects/geocoding/issues/duplicates.md",
    title: null,
  };
  assert.equal(
    words("builder-7", read({ goal: untitled }), pull),
    "builder-7 is working on duplicates. It reads this at its next pause.",
  );
  assert.equal(
    words(
      "builder-7",
      read({ goal: { repo: "acme/atlas", number: 6, title: null } }),
      pull,
    ),
    "builder-7 is working on atlas#6. It reads this at its next pause.",
  );
});

void test("mentionIds: the mentions as the account ids repo's comment write takes, once each", () => {
  const found = new Map([
    ["Builder-7", 41],
    ["scout", 42],
    ["ines", 7],
  ]);
  assert.deepEqual(
    mentionIds(["builder-7", "scout", "ines", "nobody", "Scout"], found),
    [41, 42, 7],
  );
  assert.deepEqual(mentionIds([], new Map()), []);
});
