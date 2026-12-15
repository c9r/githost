// The reach line's words and parsing (lib/reach.ts): which mentions read, what each state says, what
// the button names, and what a submitted form carries.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buttonWords,
  markWords,
  goalIsHere,
  mentions,
  moreWords,
  nowWords,
  reachChoices,
  reachByIds,
  statePieces,
  type ReachHere,
  type ReachRead,
} from "../src/lib/reach.ts";

const read = (over: Partial<ReachRead> = {}): ReachRead => ({
  state: "working",
  goal: null,
  owner: "ines",
  funder: "ines",
  may_now: true,
  default: "now",
  manage: false,
  ...over,
});
const words = (login: string, r: ReachRead, here: ReachHere | null) =>
  login +
  statePieces(login, r, here)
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
  // An agent goes by its owner's name and its own, and the whole of it is the name.
  assert.deepEqual(mentions("@Ada/Builder-1, go. @ada/v1.2."), [
    "ada/builder-1",
    "ada/v1.2",
  ]);
  assert.deepEqual(mentions("thanks @ada/"), []);
  assert.deepEqual(mentions("thanks @ada/build"), []);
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
    "builder-7 is working on this issue.",
  );
  const six = {
    repo: "acme/atlas",
    number: 6,
    title: "Queries with diacritics return 404",
  };
  assert.equal(goalIsHere(six, { ...pull, number: 6 }), false);
  assert.equal(
    words("builder-7", read({ goal: six }), pull),
    "builder-7 is working on Queries with diacritics return 404 atlas#6.",
  );
  assert.equal(words("builder-7", read(), pull), "builder-7 is working.");
});

void test("without the role: the state and when it reads it", () => {
  assert.equal(
    words("builder-7", read({ may_now: false, default: "send" }), null),
    "builder-7 is working. It reads this at its next pause.",
  );
  assert.equal(
    words(
      "scout",
      read({ state: "asleep", may_now: false, default: "send" }),
      null,
    ),
    "scout is asleep. It reads this when it next wakes.",
  );
});

void test("stopped and out of budget: Start it… and Fund it… only for its person or chain", () => {
  assert.equal(
    words(
      "planner",
      read({ state: "stopped", may_now: false, manage: true }),
      null,
    ),
    "planner is stopped. It reads this when ines starts it again. Start it…",
  );
  assert.equal(
    words("planner", read({ state: "stopped", may_now: false }), null),
    "planner is stopped. It reads this when ines starts it again.",
  );
  assert.equal(
    words(
      "ledger-bot",
      read({ state: "exhausted", funder: "pat", may_now: false }),
      null,
    ),
    "ledger-bot is out of budget. It reads this once pat funds it.",
  );
});

void test("elsewhere is working, its goal unnamed: the same box, the same button", () => {
  assert.equal(
    words("builder-7", read({ state: "elsewhere" }), file),
    "builder-7 is working elsewhere.",
  );
  assert.equal(
    words(
      "builder-7",
      read({ state: "elsewhere", may_now: false, default: "send" }),
      file,
    ),
    "builder-7 is working elsewhere. It reads this at its next pause.",
  );
  assert.equal(
    buttonWords("Comment", [
      { login: "builder-7", state: "elsewhere", choice: "now" },
    ]),
    "Comment and interrupt builder-7",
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
    "Waking it spends the budget rhea gave it.",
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

void test("the button names the act", () => {
  assert.equal(buttonWords("Comment", []), "Comment");
  assert.equal(
    buttonWords("Comment", [
      { login: "scout", state: "asleep", choice: "send" },
    ]),
    "Comment",
  );
  assert.equal(
    buttonWords("Comment", [
      { login: "builder-7", state: "working", choice: "now" },
    ]),
    "Comment and interrupt builder-7",
  );
  assert.equal(
    buttonWords("Comment", [
      { login: "scout", state: "asleep", choice: "now" },
    ]),
    "Comment and wake scout",
  );
  assert.equal(
    buttonWords("Comment", [
      { login: "builder-7", state: "working", choice: "now" },
      { login: "scout", state: "asleep", choice: "now" },
    ]),
    "Comment and reach 2 agents now",
  );
  assert.equal(
    moreWords(1),
    "…and 1 more agent, who reads it at their next pause.",
  );
});

void test("a submitted form: a ticked box wins over its hidden send; nothing else counts", () => {
  const f = new FormData();
  f.append("body", "hi");
  f.append("reach[builder-7]", "send");
  f.append("reach[builder-7]", "now");
  f.append("reach[Scout]", "send");
  f.append("reach[x]", "loud");
  f.append("reach[Ada/builder-1]", "now");
  assert.deepEqual(reachChoices(f), {
    "builder-7": "now",
    scout: "send",
    "ada/builder-1": "now",
  });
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
    "builder-7 is working on duplicates.",
  );
  assert.equal(
    words(
      "builder-7",
      read({ goal: { repo: "acme/atlas", number: 6, title: null } }),
      pull,
    ),
    "builder-7 is working on atlas#6.",
  );
});

test("reachByIds: the mentions and the reach line's choices as the account ids repo's comment write takes", () => {
  const found = new Map([
    ["Builder-7", 41],
    ["scout", 42],
    ["ines", 7],
  ]);
  assert.deepEqual(
    reachByIds(
      ["builder-7", "scout", "ines", "nobody", "Scout"],
      { "builder-7": "now", scout: "send", ghost: "now" },
      found,
    ),
    { mentions: [41, 42, 7], reach: { "41": "now", "42": "send" } },
  );
  assert.deepEqual(reachByIds([], {}, new Map()), { mentions: [], reach: {} });
});
