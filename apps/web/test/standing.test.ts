// How the work stands (lib/standing/standing.ts): who is counted, in which group, and what the first
// line says. The page is acted on without checking, so each case here is one it must not get wrong.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inRankOrder } from "../src/lib/board-order.ts";
import {
  awayGroups,
  countWords,
  orderWords,
  HERE_FOR,
  putFirst,
  standingOf,
  type AgentNow,
  type BoardCard,
  type Count,
  type NamedIssue,
  isOld,
  OLD_MS,
} from "../src/lib/standing/standing.ts";
import type { Sessions } from "../src/lib/standing/run.ts";

/** What a status read through a repository knows of its sessions: nothing. */
const NO_SESSIONS: Sessions = {
  session: null,
  sessionNow: null,
  agentNow: null,
};

const HERE = 1;
const ELSEWHERE = 2;
const NOW = 1_800_000_000_000;
const MIN = 60_000;

const card = (path: string, rest: Partial<BoardCard> = {}): BoardCard => ({
  path,
  project: "",
  number: null,
  title: path,
  column: "todo",
  rank: null,
  assignees: [],
  parent: null,
  ...rest,
});
const at = (path: string, repoId = HERE): NamedIssue => ({
  repoId,
  repo: repoId === HERE ? "ada/maps" : "ada/site",
  path,
});
const agent = (
  agentId: number,
  said: {
    issue?: NamedIssue;
    ago?: number;
    sessions?: Sessions;
  } | null,
  actedAt: number | null = NOW - MIN,
): AgentNow => ({
  agentId,
  ownerId: 9,
  actedAt,
  status:
    said === null
      ? null
      : {
          id: agentId,
          at: NOW - (said.ago ?? MIN),
          text: `agent ${agentId}`,
          issue: said.issue ?? null,
          ...(said.sessions ?? NO_SESSIONS),
        },
});
const stand = (
  open: BoardCard[],
  agents: AgentNow[],
  firstAt: number | null = null,
  revoked: readonly number[] = [],
) =>
  standingOf({
    repoId: HERE,
    open,
    agents,
    firstAt,
    isAgent: (name, id) => name === `a${id}`,
    isRevoked: (id) => revoked.includes(id),
    now: NOW,
  });

const move = card("move", { rank: "1", column: "doing" });
const docs = card("docs", { rank: "2" });
const loose = card("loose");

void test("one order across the columns: by number, then path; a card without a number isn't in it", () => {
  const cards = [
    card("c", { rank: "10" }),
    loose,
    card("b", { rank: "2", column: "doing" }),
    card("a", { rank: "2" }),
    card("top", { rank: "-1" }),
  ];
  assert.deepEqual(
    inRankOrder(cards).map((c) => c.path),
    ["top", "a", "b", "c"],
  );
});

void test("the groups add up, and only an agent that names other work is counted on it", () => {
  const { count } = stand(
    [move, docs, loose],
    [
      agent(1, { issue: at("move") }),
      agent(2, { issue: at("docs") }),
      agent(3, {}),
      agent(4, null),
      agent(5, { issue: at("loose") }),
    ],
  );
  assert.deepEqual(count, {
    total: 5,
    onFirst: 1,
    other: 2,
    otherOnBoard: true,
    unnamed: 1,
    silent: 1,
    notNow: [],
  });
});

void test("words from a session that's over, or one the agent has left for another, are no word yet", () => {
  const moment = (
    m: "started" | "ended" | "failed",
    why: string | null,
    ago: number,
  ) => ({
    moment: m,
    why,
    until: null,
    detail: null,
    at: NOW - ago,
  });
  const { count, rows } = stand(
    [move, docs],
    [
      // Still at work in the session it spoke in.
      agent(1, {
        issue: at("move"),
        sessions: {
          session: "s1",
          sessionNow: moment("started", null, 2 * MIN),
          agentNow: { ...moment("started", null, 2 * MIN), session: "s1" },
        },
      }),
      // Its runner was lost after it said so.
      agent(2, {
        issue: at("move"),
        sessions: {
          session: "s2",
          sessionNow: moment("ended", "runner-lost", 0),
          agentNow: { ...moment("ended", "runner-lost", 0), session: "s2" },
        },
      }),
      // Started again since, and hasn't said what on.
      agent(3, {
        issue: at("docs"),
        sessions: {
          session: "s3",
          sessionNow: moment("ended", "stopped", 5 * MIN),
          agentNow: { ...moment("started", null, 0), session: "s4" },
        },
      }),
      // Renewed: the fresh session carries on from the record, so its words stand.
      agent(4, {
        issue: at("docs"),
        sessions: {
          session: "s5",
          sessionNow: moment("ended", "renewed", 5 * MIN),
          agentNow: { ...moment("started", null, 0), session: "s6" },
        },
      }),
    ],
  );
  assert.deepEqual(count, {
    total: 4,
    onFirst: 1,
    other: 1,
    otherOnBoard: true,
    unnamed: 0,
    // They said something: what happened to them is said, not "no word yet".
    silent: 0,
    notNow: [
      {
        agentId: 2,
        run: {
          kind: "over",
          words: "lost contact with its machine",
          cause: "machine-lost",
          next: "restart",
          at: NOW,
          detail: undefined,
        },
      },
      { agentId: 3, run: { kind: "back", at: NOW } },
    ],
  });
  // The page still shows what each said, beside why it stopped.
  assert.deepEqual(
    rows.map((r) => r.on.map((o) => o.agentId)),
    [
      [1, 2],
      [3, 4],
    ],
  );
});

void test("a status from before the first card was put first says nothing about it, unless it names it", () => {
  const { count } = stand(
    [move, docs],
    [
      agent(1, { issue: at("move"), ago: 90 * MIN }),
      agent(2, { issue: at("docs"), ago: 90 * MIN }),
      agent(3, { ago: 90 * MIN }),
      agent(4, { issue: at("docs"), ago: MIN }),
    ],
    NOW - 60 * MIN,
  );
  assert.equal(count?.onFirst, 1);
  assert.equal(count.silent, 2);
  assert.equal(count.other, 1);
  assert.equal(count.unnamed, 0);
});

void test("work on a piece of the first card is work on it, even when pieces name each other", () => {
  const piece = card("piece", { parent: { path: "move" } });
  const deep = card("deep", { parent: { path: "piece" } });
  const x = card("x", { parent: { path: "y" } });
  const y = card("y", { parent: { path: "x" } });
  const s = stand(
    [move, piece, deep, x, y],
    [agent(1, { issue: at("deep") }), agent(2, { issue: at("x") })],
  );
  assert.equal(s.count?.onFirst, 1);
  assert.deepEqual(
    s.rows[0]?.on.map((o) => o.agentId),
    [1],
  );
  assert.deepEqual(
    s.also.map((o) => o.agentId),
    [2],
  );
});

void test("who is counted here: a status here, a card here, or something done here lately", () => {
  const mine = card("mine", { rank: "3", assignees: ["a3"] });
  const s = stand(
    [move, mine],
    [
      agent(1, { issue: at("move") }, null),
      // On another repository's work, with no card here: not this repository's to count.
      agent(2, { issue: at("other", ELSEWHERE) }),
      // The same, with a card here: shown, since it may be this card's code or may have wandered.
      agent(3, { issue: at("other", ELSEWHERE) }),
      agent(4, null, NOW - HERE_FOR - 1),
      agent(5, null, NOW - HERE_FOR),
      agent(6, {}, null),
    ],
  );
  assert.equal(s.count?.total, 3);
  assert.deepEqual(
    s.also.map((o) => o.agentId),
    [3],
  );
  assert.equal(s.count.otherOnBoard, false);
  assert.deepEqual(
    s.quiet.map((a) => a.agentId),
    [5],
  );
  // Assigned by the file, and its own status names something else: said as the file's word.
  assert.deepEqual(s.rows[1]?.assigned, ["a3"]);
});

void test("a revoked agent isn't counted or heard, and the open cards it still holds are named", () => {
  const held = card("held", { rank: "3", assignees: ["a1"] });
  const s = stand(
    [move, held],
    [
      agent(1, { issue: at("move") }),
      agent(2, { issue: at("move") }),
      agent(3, null, NOW),
    ],
    null,
    [1, 3],
  );
  assert.equal(s.count?.total, 1);
  assert.deepEqual(
    s.rows[0]?.on.map((o) => o.agentId),
    [2],
  );
  assert.equal(s.quiet.length, 0);
  // a3 holds nothing, so there's nothing to say about it.
  assert.deepEqual(
    s.revoked.map((r) => [r.agentId, r.cards.map((c) => c.path)]),
    [[1, ["held"]]],
  );
});

void test("a number names a card here, and the same number elsewhere doesn't", () => {
  const n = card("n", { rank: "1", number: 7 });
  const s = stand(
    [n],
    [
      agent(1, { issue: { repoId: HERE, repo: "ada/maps", number: 7 } }),
      agent(2, { issue: { repoId: ELSEWHERE, repo: "ada/site", number: 7 } }),
    ],
  );
  assert.equal(s.count?.onFirst, 1);
  assert.equal(s.count.total, 1);
});

void test("with no ranked card nothing was put first, so nothing is counted against it", () => {
  const s = stand([loose], [agent(1, { issue: at("loose") })]);
  assert.equal(s.first, null);
  assert.equal(s.count, null);
  assert.equal(s.also[0]?.card?.path, "loose");
});

void test("the first line's words", () => {
  const c = (x: Partial<Count>): Count => ({
    total: 0,
    onFirst: 0,
    other: 0,
    otherOnBoard: true,
    unnamed: 0,
    silent: 0,
    notNow: [],
    ...x,
  });
  const say = (
    x: Partial<Count>,
    more = false,
    yours = false,
    assigned: readonly string[] = [],
  ) =>
    countWords(c(x), {
      more,
      yours,
      name: (id) => ["", "tiler", "indexer", "pricer", "docs-bot"][id] ?? "",
      assigned,
    });
  assert.equal(
    say({ total: 8, onFirst: 3, other: 2, unnamed: 1, silent: 2 }),
    "Three of eight agents are on it. Two are on other cards, one hasn't said which card it's on, and there's no word yet from two.",
  );
  assert.equal(
    say({ total: 3, onFirst: 1, silent: 2 }),
    "One of three agents is on it. There's no word yet from two.",
  );
  assert.equal(say({ total: 2, onFirst: 2 }), "Two of two agents are on it.");
  // Nobody has said so, which isn't the same as nobody being on it.
  assert.equal(
    say({ total: 12, other: 1, otherOnBoard: false, silent: 11 }, true),
    "Nobody has said they're on it yet. Of at least 12 agents, 1 is on other work and there's no word yet from 11.",
  );
  // Assigned, with no status naming it: whom it's assigned to, never "nobody" over a card in Doing
  // (design-head, on githost/program live).
  assert.equal(
    say({ total: 3, other: 2, silent: 1 }, false, false, [
      "lead",
      "selfhost-lead",
    ]),
    "It's assigned to lead and selfhost-lead; neither has said they're on it. Of three agents, two are on other cards and there's no word yet from one.",
  );
  assert.equal(
    say({ total: 2, other: 1, silent: 1 }, false, false, ["lead"]),
    "It's assigned to lead, who hasn't said they're on it. Of two agents, one is on another card and there's no word yet from one.",
  );
  assert.equal(
    say({ total: 3, onFirst: 2, silent: 1 }, false, true),
    "Two of your three agents are on it. There's no word yet from one.",
  );
  // Those whose sessions are over, or that have moved on, are named with what happened to them.
  const failed = {
    kind: "over",
    words: "its last turn failed",
    cause: "turn-failed",
    next: "restart",
    at: NOW,
    detail: "529",
  } as const;
  assert.equal(
    say(
      {
        total: 5,
        onFirst: 1,
        other: 1,
        notNow: [
          { agentId: 1, run: failed },
          {
            agentId: 2,
            run: {
              kind: "over",
              words: "stopped",
              cause: "stopped",
              next: "none",
              at: NOW,
              detail: undefined,
            },
          },
          { agentId: 3, run: { kind: "back", at: NOW } },
        ],
      },
      false,
      true,
    ),
    "One of your five agents is on it. One is on another card, tiler's last turn failed, indexer was stopped, and pricer is at work again without saying on what.",
  );
  // Past three, counted.
  assert.equal(
    say({
      total: 4,
      onFirst: 0,
      notNow: [1, 2, 3, 4].map((agentId) => ({ agentId, run: failed })),
    }),
    "Nobody has said they're on it yet. Of four agents, four aren't on what they said, their sessions over or moved on.",
  );
  // Nobody has said anything: nothing to count.
  assert.equal(say({ total: 4, silent: 4 }), null);
  assert.equal(say({}), null);
  // One that said so isn't the only one at work.
  assert.equal(
    say({ total: 1, onFirst: 1 }),
    "Only one agent here has said what it's on, and it's this.",
  );
  assert.equal(
    say({ total: 1, other: 1, otherOnBoard: true }, false, true),
    "Only one of your agents here has said what it's on, and it's another card.",
  );
});

void test("who put a card first: the newest commit that set its rank, else who filed it, else nobody", () => {
  const by = (
    accountId: number,
    when: number,
    rank?: string,
    created = false,
  ) => ({
    at: when,
    author: { accountId },
    changed: rank === undefined ? {} : { rank: { new: rank } },
    created,
  });
  const filed = by(1, 10, undefined, true);
  assert.deepEqual(putFirst("1", [by(3, 30), by(2, 20, "1"), filed]), {
    at: 20,
    accountId: 2,
  });
  assert.deepEqual(putFirst("1", [by(3, 30), filed]), { at: 10, accountId: 1 });
  // Older changes fell past what's kept, or the history hasn't caught up with the board.
  assert.equal(putFirst("1", [by(3, 30)]), null);
  assert.equal(putFirst("1", [by(2, 20, "4"), filed]), null);
});

void test("two projects' own first cards are a tie, not somebody's choice; the root's order comes before both", () => {
  const maps = card("projects/maps/a", { rank: "1", project: "projects/maps" });
  const pay = card("projects/pay/b", { rank: "1", project: "projects/pay" });
  const root = card("z", { rank: "1" });
  const tie = stand([pay, maps], [agent(1, { issue: at(pay.path) })]);
  assert.equal(tie.first, null);
  assert.equal(tie.count, null);
  assert.deepEqual(
    tie.tied.map((c) => c.path),
    [maps.path, pay.path],
  );
  const s = stand([pay, maps, root], []);
  assert.equal(s.first?.path, "z");
  assert.deepEqual(s.tied, []);
});

void test("how much of the board is in order is said whenever an open card isn't", () => {
  assert.equal(
    orderWords(1, 132),
    "It's the only one of 132 open cards with a place in the order.",
  );
  assert.equal(
    orderWords(2, 3),
    "Two of three open cards have a place in the order.",
  );
  assert.equal(
    orderWords(5, 40),
    "5 of 40 open cards have a place in the order.",
  );
  assert.equal(orderWords(3, 3), null);
  assert.equal(orderWords(0, 3), null);
});

void test("every agent read and counted nowhere is away, by the repository it names; the revoked aren't", () => {
  const { away } = stand(
    [move],
    [
      agent(1, { issue: at("move") }),
      // Named no issue, and did nothing here: not counted, but not lost either.
      agent(2, {}, null),
      agent(3, { issue: at("x", ELSEWHERE) }, null),
      agent(4, null, null),
      agent(5, { issue: at("y", ELSEWHERE) }, null),
    ],
    null,
    [5],
  );
  assert.deepEqual(away, [
    { agentId: 2, repo: null },
    { agentId: 3, repo: "ada/site" },
    { agentId: 4, repo: null },
  ]);
  assert.deepEqual(
    awayGroups([
      { name: "tiler", repo: "geo/atlas" },
      { name: "mapper", repo: null },
      { name: "scout", repo: "geo/atlas" },
      { name: "planner", repo: "geo/orbit" },
    ]),
    [
      { repo: null, names: ["mapper"] },
      { repo: "geo/atlas", names: ["scout", "tiler"] },
      { repo: "geo/orbit", names: ["planner"] },
    ],
  );
});

void test("old words read as old", () => {
  const now = 10 * OLD_MS;
  assert.equal(isOld(now - 60_000, null, now), false);
  assert.equal(isOld(now - OLD_MS - 1, null, now), true);
  // Said before the card last changed: maybe no longer so, however recent.
  assert.equal(isOld(now - 60_000, now - 30_000, now), true);
  assert.equal(isOld(now - 30_000, now - 60_000, now), false);
});
