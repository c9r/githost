// The reach line's words (lib/reach.ts): which mentions read, what each state says, and when the
// agent reads the comment, the same whoever writes it; there's no choice to make.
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
  login: "ines/builder-7",
  state: "working",
  goal: null,
  owner: "ines",
  funder: "ines",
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

void test("mentions: an agent by its whole name, in prose, complete, once each, in order", () => {
  assert.deepEqual(
    mentions(
      "@ines/builder-7 hold the push. @Ines/Scout, re-run. @ines/builder-7 again.",
    ),
    ["ines/builder-7", "ines/scout"],
  );
  assert.deepEqual(mentions("@ada/v1.2."), ["ada/v1.2"]);
  // Still being typed: nothing follows the name yet.
  assert.deepEqual(mentions("thanks @ines/"), []);
  assert.deepEqual(mentions("thanks @ines/build"), []);
  assert.deepEqual(mentions("thanks @ines/builder-7 "), ["ines/builder-7"]);
});

void test("mentions: a name with no owner too, which the read takes as the repository owner's agent", () => {
  assert.deepEqual(mentions("@builder-7 hold the push. @Scout, re-run."), [
    "builder-7",
    "scout",
  ]);
  assert.deepEqual(mentions("thanks @build"), []);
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
    "`@ines/inline` code",
    "```",
    "@ines/fenced here",
    "```",
    "> @ines/quoted said",
    "mail me@example.com and see a/@b ",
    "@ines/real one",
  ].join("\n");
  assert.deepEqual(mentions(draft), ["ines/real"]);
});

void test("the goal is 'this issue' only on its own issue, never on a pull request", () => {
  const g = {
    repo: "acme/orbit",
    path: "issues/reverse-ga.md",
    title: "Reverse geocoding GA",
  };
  assert.equal(goalIsHere(g, file), true);
  assert.equal(
    words("ines/builder-7", read({ goal: g }), file),
    "ines/builder-7 is working on this issue. It reads this after the step it's on.",
  );
  const six = {
    repo: "acme/atlas",
    number: 6,
    title: "Queries with diacritics return 404",
  };
  assert.equal(goalIsHere(six, { ...pull, number: 6 }), false);
  assert.equal(
    words("ines/builder-7", read({ goal: six }), pull),
    "ines/builder-7 is working on Queries with diacritics return 404 #6. It reads this after the step it's on.",
  );
  // From another repository, the reference names its repository, as GitHub writes one.
  assert.equal(
    words("ines/builder-7", read({ goal: six }), {
      ...pull,
      repo: "acme/orbit",
    }),
    "ines/builder-7 is working on Queries with diacritics return 404 acme/atlas#6. It reads this after the step it's on.",
  );
  assert.equal(
    words("ines/builder-7", read(), pull),
    "ines/builder-7 is working. It reads this after the step it's on.",
  );
});

void test("a mention asks it to look now, and the line says what that does", () => {
  assert.equal(
    words("ines/builder-7", read(), null),
    "ines/builder-7 is working. It reads this after the step it's on.",
  );
  assert.equal(
    words("ines/scout", read({ state: "asleep" }), null),
    "ines/scout is asleep. It starts on its runner and reads this first.",
  );
  // On a person's own machine githost can't wake it, so the line doesn't say it does.
  assert.equal(
    words("ines/scout", read({ state: "away" }), null),
    "ines/scout is asleep. It reads this when Claude Code is next opened on its machine.",
  );
  // Stopped or out of budget, a mention can't reach it now.
  assert.equal(
    words("ines/planner", read({ state: "stopped" }), null),
    "ines/planner is stopped. It reads this when ines starts it again.",
  );
});

void test("stopped and out of budget: Start it… and Fund it… only for its person or chain", () => {
  assert.equal(
    words("ines/planner", read({ state: "stopped", manage: true }), null),
    "ines/planner is stopped. It reads this when ines starts it again. Start it…",
  );
  assert.equal(
    words("ines/planner", read({ state: "stopped" }), null),
    "ines/planner is stopped. It reads this when ines starts it again.",
  );
  assert.equal(
    words("ines/ledger-bot", read({ state: "exhausted", funder: "pat" }), null),
    "ines/ledger-bot is out of budget. It reads this once pat funds it.",
  );
});

void test("elsewhere is working, its goal unnamed: a mention reaches it as it would here", () => {
  assert.equal(
    words("ines/builder-7", read({ state: "elsewhere" }), file),
    "ines/builder-7 is working elsewhere. It reads this after the step it's on.",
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
  assert.equal(moreWords(1), "…and 1 more agent, who reads it too.");
});

void test("the mark: what its author did, the same words for a working or an asleep agent", () => {
  assert.equal(markWords([]), null);
  const m = markWords(["ines/builder-7", "ines/scout"])!;
  assert.equal(
    `${m.lead}${m.names.join(" and ")}${m.tail}`,
    " and asked ines/builder-7 and ines/scout to look now",
  );
});

void test("an untitled goal: its reference, or its file's name, is the link", () => {
  const untitled = {
    repo: "acme/atlas",
    path: "projects/geocoding/issues/duplicates.md",
    title: null,
  };
  assert.equal(
    words("ines/builder-7", read({ goal: untitled }), pull),
    "ines/builder-7 is working on duplicates. It reads this after the step it's on.",
  );
  assert.equal(
    words(
      "ines/builder-7",
      read({ goal: { repo: "acme/atlas", number: 6, title: null } }),
      pull,
    ),
    "ines/builder-7 is working on #6. It reads this after the step it's on.",
  );
});

void test("mentionIds: the mentions as the account ids repo's comment write takes, once each", () => {
  const found = new Map([
    ["Ines/Builder-7", 41],
    ["ines/scout", 42],
    ["ines", 7],
  ]);
  assert.deepEqual(
    mentionIds(
      ["ines/builder-7", "ines/scout", "ines", "nobody", "Ines/Scout"],
      found,
    ),
    [41, 42, 7],
  );
  assert.deepEqual(mentionIds([], new Map()), []);
});

void test("a name the caret is at the end of is still being typed, whatever follows it", () => {
  // A line comment's box starts with a suggested change and its newline: typing after the block.
  const block = "```suggestion\nconst x = 1;\n```\n";
  const typing = `${block}@ines/rea\n`;
  assert.deepEqual(mentions(typing, typing.length - 1), []);
  const done = `${block}@ines/reach-check-bot is this right?\n`;
  assert.deepEqual(mentions(done, done.length - 1), ["ines/reach-check-bot"]);
  // In the middle of a draft: the name at the caret waits; the caret elsewhere, it's finished.
  const middle = "thanks @ines/buil and more";
  assert.deepEqual(mentions(middle, "thanks @ines/buil".length), []);
  assert.deepEqual(mentions(middle, middle.length), ["ines/buil"]);
  // Last in the draft, once the caret has left it, it's finished too.
  assert.deepEqual(mentions("thanks @ines/builder-7", 0), ["ines/builder-7"]);
  // A mention inside a suggestion block is code, not a mention.
  assert.deepEqual(mentions("```\n@ines/bot\n```\n", 99), []);
});
