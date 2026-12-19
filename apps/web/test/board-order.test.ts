// A board's order as people steer it (lib/board-order.ts): ranks are fractional-index strings
// compared as strings, a move rewrites only the card that moved, and the page drawn straight after
// a move shows it where the commit put it.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountOf,
  assigneeNames,
  firstOf,
  inOrder,
  inRankOrder,
  lanesOf,
  markOf,
  place,
  placeAt,
  putFirst,
  rankBetween,
  reassigned,
  slot,
  unread,
  withWritten,
  writtenOf,
  writtenParams,
} from "../src/lib/board-order.ts";
// Cards and boards as lib/record.ts types them (that module reaches the app's worker types, which
// Node's tests don't load).
type Card = {
  path: string;
  project: string;
  title: string;
  column: string | null;
  rank: string | null;
  assignees: string[];
  labels: string[];
  updated: string;
  branch: string | null;
};
type Board = {
  project: string;
  column: string;
  order: string;
  pending: boolean;
  built_from: string | null;
  description: null;
  columns: { value: string | null; count: number; cards: Card[] }[];
  closed: string | null;
};

void test("a rank between two others is the shortest number between them, a whole one when it fits", () => {
  assert.equal(rankBetween(undefined, undefined), "1");
  assert.equal(rankBetween(1, 5), "3");
  assert.equal(rankBetween(3, 4), "3.5");
  assert.equal(rankBetween(3, 3.5), "3.3");
  assert.equal(rankBetween(undefined, 1), "0");
  assert.equal(rankBetween(undefined, 0.5), "0");
  assert.equal(rankBetween(undefined, 0), "-1");
  assert.equal(rankBetween(4, undefined), "5");
  assert.equal(rankBetween(4.5, undefined), "5");
  assert.equal(rankBetween(2, 2), undefined);
  assert.equal(rankBetween(3, 1), undefined);
});

void test("60 moves into one gap stay in order and short, spreading a few neighbors when it fills", () => {
  // Cards ranked 1..6; each time a new card goes between the second and third.
  let ranks = [1, 2, 3, 4, 5, 6];
  let touched = 0;
  for (let i = 0; i < 60; i++) {
    const r = slot(ranks, 2);
    assert.ok(r !== undefined, `move ${i}: room`);
    assert.ok(
      r.renumber.length <= 4,
      `move ${i}: at most four neighbors renumbered`,
    );
    touched = Math.max(touched, r.renumber.length);
    const next = [...ranks];
    for (const n of r.renumber) next[n.index] = Number(n.rank);
    next.splice(2, 0, Number(r.rank));
    for (const x of [r.rank, ...r.renumber.map((n) => n.rank)])
      assert.ok(
        x.length <= 16 && !/e/.test(x),
        `move ${i}: ${x} is written short`,
      );
    assert.ok(
      next.every((x, j) => j === 0 || (next[j - 1] ?? x) < x),
      `move ${i}: in order ${next.join(" ")}`,
    );
    ranks = next;
  }
  assert.ok(touched > 0, "the gap filled at least once, and was spread");
});

const card = (path: string, column: string, rank: string | null): Card => ({
  path,
  project: "",
  title: path,
  column,
  rank,
  assignees: [],
  labels: [],
  updated: "2026-12-01T00:00:00Z",
  branch: null,
});
const board = (cols: { [value: string]: Card[] }): Board => ({
  project: "",
  column: "state",
  order: "rank",
  pending: false,
  built_from: null,
  description: null,
  columns: Object.entries(cols).map(([value, cards]) => ({
    value,
    count: cards.length,
    cards,
  })),
  closed: "done",
});
// Ranks as people write them: whole numbers, one card without a rank, one with something else.
const b = board({
  todo: [
    card("a", "todo", "1"),
    card("b", "todo", "2"),
    card("c", "todo", "3"),
    card("u1", "todo", null),
    card("u2", "todo", "soon"),
  ],
  doing: [card("d", "doing", "7")],
  done: [],
});
const rankOf = (bd: Board, col: string) =>
  bd.columns.find((c) => c.value === col)!.cards.map((k) => k.path);
const moved = (
  column: string,
  rank: string,
  after: string | null,
  said: string,
) => ({ column, rank, renumber: [], after, said });

void test("a move puts the card between its new neighbors, and only it changes", () => {
  assert.deepEqual(
    place(b, "c", { to: "top" }),
    moved("todo", "0", null, "Moved to the top of the board"),
  );
  assert.deepEqual(
    place(b, "c", { to: "up" }),
    moved("todo", "1.5", "a", "Moved up"),
  );
  assert.deepEqual(
    place(b, "a", { to: "down" }),
    moved("todo", "2.5", "b", "Moved down"),
  );
  assert.deepEqual(
    place(b, "a", { to: "bottom" }),
    moved("todo", "5", "c", "Moved to the bottom of Todo"),
  );
  assert.deepEqual(
    place(b, "a", { column: "doing" }),
    moved("doing", "1", null, "Moved to Doing"),
  );
  assert.deepEqual(
    place(b, "a", { column: "done" }),
    moved("done", "1", null, "Moved to Done"),
  );
});

// One order across the open columns: t1(1) d1(2) t2(3) d2(4), and a done card nobody's order holds.
const one = board({
  todo: [card("t1", "todo", "1"), card("t2", "todo", "3")],
  doing: [card("d1", "doing", "2"), card("d2", "doing", "4")],
  done: [card("z", "done", "-5")],
});
/** The open cards' paths in order, after `path` went where `r` says. */
const orderAfter = (
  bd: Board,
  path: string,
  r: ReturnType<typeof placeAt> | ReturnType<typeof place>,
) => {
  assert.ok(r !== undefined && !("refused" in r), JSON.stringify(r));
  return inRankOrder(
    withWritten(bd, [{ path, column: r.column, rank: r.rank }])
      .columns.filter((c) => c.value !== bd.closed)
      .flatMap((c) => c.cards),
  ).map((k) => k.path);
};

void test("a drop changes the order across columns as little as it can", () => {
  // To the top of Doing: just above its first card, and still below Todo's first.
  assert.deepEqual(orderAfter(one, "d2", placeAt(one, "d2", "doing", null)), [
    "t1",
    "d2",
    "d1",
    "t2",
  ]);
  assert.deepEqual(orderAfter(one, "t2", placeAt(one, "t2", "doing", null)), [
    "t1",
    "t2",
    "d1",
    "d2",
  ]);
  // Going down, just below the card it was dropped after, passing nothing in another column.
  assert.deepEqual(orderAfter(one, "t1", placeAt(one, "t1", "doing", "d1")), [
    "d1",
    "t1",
    "t2",
    "d2",
  ]);
  // Where its own rank already fits, it keeps it.
  const fits = placeAt(one, "t2", "doing", "d1");
  assert.ok(!("refused" in fits));
  assert.equal(fits.rank, "3");
  // Above the card that was first of everything, it's first of everything.
  assert.deepEqual(orderAfter(one, "d2", placeAt(one, "d2", "todo", null)), [
    "d2",
    "t1",
    "d1",
    "t2",
  ]);
});

void test("Move to top isn't offered to a card alone on the board, ranked or not", () => {
  const alone = board({
    todo: [card("x", "todo", null)],
    done: [card("z", "done", null)],
  });
  assert.equal(place(alone, "x", { to: "top" }), undefined);
  // A card done is counted with its own column: alone there too.
  assert.equal(place(alone, "z", { to: "top" }), undefined);
  // Beside one with no rank, in another open column, it has a top to go to.
  const two = board({
    todo: [card("x", "todo", null)],
    doing: [card("y", "doing", null)],
  });
  assert.equal(place(two, "x", { to: "top" })?.rank, "1");
});

void test("Move to top goes above every open card, and another column keeps the rank", () => {
  assert.equal(place(one, "d1", { to: "top" })?.rank, "0");
  assert.equal(place(one, "t1", { to: "top" }), undefined);
  // First in its column isn't first on the board, so there's still a top to go to.
  assert.deepEqual(orderAfter(one, "d1", place(one, "d1", { to: "top" })), [
    "d1",
    "t1",
    "t2",
    "d2",
  ]);
  const across = place(one, "t2", { column: "doing" });
  assert.deepEqual([across?.rank, across?.after], ["3", "d1"]);
  // A card nobody ranked stays unranked.
  assert.equal(place(b, "u1", { column: "doing" })?.rank, null);
});

void test("nobody is first in a tie, and a drop over a tied card goes above the number they share", () => {
  const p = (path: string, project: string, rank: string | null) => ({
    ...card(path, "todo", rank),
    project,
  });
  assert.equal(firstOf(one)?.path, "t1");
  assert.equal(
    firstOf(board({ todo: [p("x/a", "x", "1"), p("zz", "", "1")] }))?.path,
    "zz",
  );
  assert.equal(firstOf(board({ todo: [p("u", "", null)] })), undefined);
  const tied = board({
    todo: [p("x/a", "x", "1")],
    doing: [p("y/a", "y", "1")],
  });
  assert.equal(firstOf(tied), undefined);
  // Above one of them is above the number they share: no card in another column is rewritten.
  const r = placeAt(
    board({
      todo: [p("x/a", "x", "1"), p("x/b", "x", "2")],
      doing: [p("y/a", "y", "1")],
    }),
    "x/b",
    "doing",
    null,
  );
  assert.ok(!("refused" in r));
  assert.deepEqual([r.rank, r.renumber], ["0", []]);
});

void test("a move that goes nowhere, or a card not on the board, writes nothing", () => {
  assert.equal(place(b, "a", { to: "top" }), undefined);
  assert.equal(place(b, "a", { to: "up" }), undefined);
  assert.equal(place(b, "c", { to: "down" }), undefined);
  assert.equal(place(b, "c", { to: "bottom" }), undefined);
  assert.equal(place(b, "a", { column: "todo" }), undefined);
  assert.equal(place(b, "nope", { to: "top" }), undefined);
});

void test("a card without a number joins the numbered ones going up, and can't go down", () => {
  // The first one goes up past the last numbered card; one further down, to just after them.
  assert.equal(place(b, "u1", { to: "up" })?.rank, "2.5");
  assert.equal(place(b, "u2", { to: "up" })?.rank, "5");
  assert.equal(place(b, "u2", { to: "top" })?.rank, "0");
  assert.equal(place(b, "u1", { to: "down" }), undefined);
  assert.equal(place(b, "u1", { to: "bottom" }), undefined);
});

void test("a crowded gap renumbers a few neighbors in the same move", () => {
  const tight = board({
    todo: [
      card("p", "todo", "1"),
      card("q", "todo", "1.000000000001"),
      card("r", "todo", "5"),
    ],
  });
  const r = place(tight, "r", { to: "up" });
  assert.ok(
    r !== undefined && r.renumber.length > 0 && r.after === "p",
    JSON.stringify(r),
  );
  const ranks = new Map([
    ["p", "1"],
    ["q", "1.000000000001"],
    ["r", r.rank],
    ...r.renumber.map((n) => [n.path, n.rank] as const),
  ]);
  assert.ok(
    Number(ranks.get("p")) < Number(ranks.get("r")) &&
      Number(ranks.get("r")) < Number(ranks.get("q")),
    JSON.stringify([...ranks]),
  );
});

void test("columns read in number order, not as strings, with cards without a number last", () => {
  const mixed = board({
    todo: [
      card("ten", "todo", "10"),
      card("x", "todo", null),
      card("nine", "todo", "9"),
      card("half", "todo", "0.5"),
    ],
  });
  assert.deepEqual(rankOf(inOrder(mixed), "todo"), [
    "half",
    "nine",
    "ten",
    "x",
  ]);
});

void test("the page drawn after a move shows the card where it went, in its new column", () => {
  const w = (path: string, column: string, rank: string) => ({
    path,
    column,
    rank,
  });
  assert.deepEqual(rankOf(withWritten(b, [w("c", "todo", "0")]), "todo"), [
    "c",
    "a",
    "b",
    "u1",
    "u2",
  ]);
  assert.deepEqual(rankOf(withWritten(b, [w("u2", "todo", "4")]), "todo"), [
    "a",
    "b",
    "c",
    "u2",
    "u1",
  ]);
  const across = withWritten(b, [w("a", "doing", "8")]);
  assert.deepEqual(rankOf(across, "todo"), ["b", "c", "u1", "u2"]);
  assert.deepEqual(rankOf(across, "doing"), ["d", "a"]);
  assert.deepEqual(
    across.columns.map((c) => c.count),
    [4, 2, 0],
  );
  assert.deepEqual(withWritten(b, [w("nope", "todo", "1")]).columns, b.columns);
});

void test("a second move before the index catches up starts from where the first put the card", () => {
  // The issue's case: down, then straight back up, while the board still has the old order.
  const stale = { ...b, pending: true };
  const down = place(stale, "a", { to: "down" });
  assert.ok(down !== undefined);
  const written = writtenOf(
    new URLSearchParams(
      writtenParams([{ path: "a", column: down.column, rank: down.rank }]),
    ),
  );
  const drawn = withWritten(stale, unread(stale, written));
  assert.deepEqual(rankOf(drawn, "todo"), ["b", "a", "c", "u1", "u2"]);
  const up = place(drawn, "a", { to: "up" });
  assert.ok(up !== undefined);
  assert.ok(Number(up.rank) < 2, `back above b: ${up.rank}`);
  // What the index already says, and everything once it has caught up, drops out.
  assert.deepEqual(
    unread(stale, [{ path: "a", column: "todo", rank: "1" }]),
    [],
  );
  assert.deepEqual(unread(b, written), []);
  // Moved and put straight back: the board, having read neither, looks right already. The page
  // keeps the last move, for when the board has read the first and not the second.
  const back = [{ path: "a", column: "todo", rank: "1" }];
  assert.deepEqual(unread(stale, back, true), back);
  assert.deepEqual(unread(b, back, true), []);
  // A column the board hasn't got, or a rank that isn't a number, never draws.
  assert.deepEqual(
    unread(stale, [{ path: "a", column: "nowhere", rank: "5" }]),
    [],
  );
  assert.deepEqual(
    writtenOf(new URLSearchParams("w=soon~todo~a&w=3~~b&w=~todo~c")),
    [
      { rank: "3", column: null, path: "b" },
      { rank: null, column: "todo", path: "c" },
    ],
  );
});

void test("lanes by assignee: each one's queue, doing before todo, a shared card in both, nobody's last", () => {
  const k = (
    path: string,
    column: string,
    rank: string,
    assignees: string[],
  ) => ({ ...card(path, column, rank), assignees });
  const bd = {
    closed: "done",
    columns: [
      {
        value: "todo",
        count: 3,
        cards: [
          k("t1", "todo", "1", ["ada"]),
          k("t2", "todo", "2", ["@Bo", "ada"]),
          k("t3", "todo", "3", []),
        ],
      },
      { value: "doing", count: 1, cards: [k("d1", "doing", "1", ["bo"])] },
      { value: "done", count: 1, cards: [k("x", "done", "1", ["ada"])] },
    ],
  };
  const lanes = lanesOf(bd);
  assert.deepEqual(
    lanes.map((l) => [l.who, l.cards.map((c) => c.path)]),
    [
      ["ada", ["t1", "t2"]],
      ["bo", ["d1", "t2"]],
      [null, ["t3"]],
    ],
  );
});

void test("reassigning swaps the lane's assignee for the new one and keeps the rest", () => {
  assert.deepEqual(reassigned(["ada", "bo"], "ada", "cy"), ["bo", "cy"]);
  assert.deepEqual(reassigned(["@ada"], "ADA", "bo"), ["bo"]);
  assert.deepEqual(reassigned([], null, "bo"), ["bo"]);
  assert.equal(reassigned(["ada", "bo"], "ada", "Bo"), undefined);
});

void test("an agent named bare and by its login is one account, called by its name", () => {
  const names = assigneeNames([
    "builder-7",
    "ines/builder-7",
    "@Ines/Builder-7",
    "ada",
    "pat",
  ]);
  assert.equal(names.name("ines/builder-7"), "builder-7");
  assert.equal(names.name("@builder-7"), "builder-7");
  assert.equal(names.name("ada"), "ada");
  assert.deepEqual(names.forms("builder-7"), ["builder-7", "ines/builder-7"]);
  // Only by its login: still called by its name.
  assert.equal(assigneeNames(["ines/scout"]).name("ines/scout"), "scout");
  // Two owners' agents of one name stay apart, each by its login; the bare one stays bare.
  const two = assigneeNames(["ines/bot", "rhea/bot", "bot"]);
  assert.equal(two.name("ines/bot"), "ines/bot");
  assert.equal(two.name("rhea/bot"), "rhea/bot");
  assert.equal(two.name("bot"), "bot");
});

void test("a mark is drawn from the whole login, however the board calls the account", () => {
  const names = assigneeNames([
    "builder-7",
    "ines/builder-7",
    "ines",
    "scout",
    "gone",
  ]);
  const named = (n: string) =>
    n === "ines"
      ? { login: "ines", kind: "user" as const }
      : n === "scout"
        ? { login: "ines/scout", kind: "agent" as const }
        : undefined;
  const mark = (n: string) => markOf(n, accountOf(n, names, named));
  assert.deepEqual(
    mark("builder-7"),
    { name: "ines/builder-7", kind: "agent" },
    "the login a card writes",
  );
  assert.deepEqual(mark("ines"), { name: "ines", kind: "user" });
  assert.deepEqual(
    mark("scout"),
    { name: "ines/scout", kind: "agent" },
    "the directory's, where no card says",
  );
  assert.deepEqual(
    mark("gone"),
    { name: "gone", kind: "unknown" },
    "nobody's: no creature",
  );
});

void test("reassigning from a lane takes the account as the file wrote it, and keeps the rest as written", () => {
  const names = assigneeNames(["builder-7", "ines/builder-7", "ada"]);
  assert.deepEqual(
    reassigned(["ines/builder-7", "ada"], "builder-7", "scout", names),
    ["ada", "scout"],
  );
  assert.equal(
    reassigned(["ines/builder-7"], null, "builder-7", names),
    undefined,
  );
});

void test("one order across the columns: by number, then path; a card without a number isn't in it", () => {
  const p = (path: string, rank: string | null) => ({
    path,
    project: "",
    rank,
  });
  const cards = [
    p("c", "10"),
    p("loose", null),
    p("b", "2"),
    p("a", "2"),
    p("top", "-1"),
  ];
  assert.deepEqual(
    inRankOrder(cards).map((c) => c.path),
    ["top", "a", "b", "c"],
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
