// Incremental fetches in the Worker (src/fetch/plan.ts): which stored packs a client can take
// whole, the cut a repack's output keeps, and deepen-not's refs resolved as git resolves them.
import { expect, it } from "vitest";
import { resolveDeepenNot } from "../src/fetch/deepen-not";
import {
  type CutRow,
  MAX_REDUNDANT_BYTES,
  mergedCut,
  planStream,
} from "../src/fetch/plan";
import { negotiation } from "../src/git";

const pack = (
  key: string,
  bottom: string[] | undefined,
  heads: string[],
  duplicates = 0,
): CutRow => ({
  key,
  objects: 1,
  bytes: 100,
  duplicates,
  cut: bottom === undefined ? undefined : { bottom, heads },
});

it("streams the fewest packs whose bottoms the haves cover", () => {
  const packs = [
    pack("p0", [], ["a"]),
    pack("p1", ["a"], ["b"]),
    pack("p2", ["b"], ["c"]),
  ];
  expect(planStream(packs, ["c"], ["b", "x"])).toEqual({
    packs: [{ key: "p2", objects: 1, bytes: 100, duplicates: 0 }],
    common: ["b"],
  });
  // Two pushes behind: the second pack's bottom is the first's head.
  expect(planStream(packs, ["c"], ["x", "a"])?.packs.map((p) => p.key)).toEqual(
    ["p1", "p2"],
  );
  // From a pack with no bottom (the first push), a client with no common history gets the lot.
  expect(planStream(packs, ["c"], ["x"])?.packs.length).toBe(3);
  // Packs the wants don't need are left out, cut or not (a merge on another branch).
  const side = [
    pack("p0", [], ["a"]),
    pack("m", undefined, ["s"]),
    pack("p1", ["a"], ["b"]),
  ];
  expect(planStream(side, ["b"], ["a", "s"])?.packs.map((p) => p.key)).toEqual([
    "p1",
  ]);
  // Haves the server holds as heads are acknowledged too.
  expect(planStream(side, ["b"], ["a", "s", "zz"])?.common).toEqual(["a"]);
  expect(planStream(packs, ["c"], ["a", "b"])?.common).toEqual(["a", "b"]);
});

it("leaves to the engine what it can't prove", () => {
  const packs = [
    pack("p0", [], ["a"]),
    pack("p1", ["a"], ["b"]),
    pack("p2", ["b"], ["c"]),
  ];
  // The haves don't reach a bottom.
  expect(
    planStream([pack("p", ["r"], ["q"]), ...packs.slice(1)], ["c"], ["x"]),
  ).toBeUndefined();
  // No haves: a clone, not this path.
  expect(planStream(packs, ["c"], [])).toBeUndefined();
  // A pack the wants need with no cut, or with duplicates.
  expect(
    planStream(
      [
        pack("p0", [], ["a"]),
        pack("p1", undefined, ["b"]),
        pack("p2", ["b"], ["c"]),
      ],
      ["c"],
      ["a"],
    ),
  ).toBeUndefined();
  expect(
    planStream(
      [
        pack("p0", [], ["a"]),
        pack("p1", ["a"], ["b"], 1),
        pack("p2", ["b"], ["c"]),
      ],
      ["c"],
      ["a"],
    ),
  ).toBeUndefined();
  // A want no pack names as a head.
  expect(planStream(packs, ["zz"], ["b"])).toBeUndefined();
  // Past MAX_STREAM_PACKS (8) the engine serves it.
  const long = Array.from({ length: 10 }, (_, i) =>
    pack(`p${i}`, i === 0 ? [] : [`h${i - 1}`], [`h${i}`]),
  );
  expect(planStream(long, ["h9"], ["h0"])).toBeUndefined();
  expect(planStream(long, ["h9"], ["h1"])?.packs.length).toBe(8);
  // A repack's output the client holds heads of: streamed while small, else the engine.
  const merged = (bytes: number): CutRow => ({
    ...pack("m", [], ["a", "b", "c"]),
    bytes,
  });
  expect(planStream([merged(1000)], ["c"], ["b"])?.packs.length).toBe(1);
  expect(
    planStream([merged(MAX_REDUNDANT_BYTES + 1)], ["c"], ["b"]),
  ).toBeUndefined();
});

it("keeps a repack's cut only when nothing is dropped and every merged pack has one", () => {
  const packs = [
    pack("p0", [], ["a"]),
    pack("p1", ["a"], ["b"]),
    pack("p2", ["b", "q"], ["c"]),
  ];
  expect(mergedCut(packs, new Set(["p1", "p2"]))).toEqual({
    bottom: ["a", "q"],
    heads: ["b", "c"],
  });
  expect(
    mergedCut(
      [...packs.slice(0, 2), pack("p2", undefined, [])],
      new Set(["p1", "p2"]),
    ),
  ).toBeUndefined();
  expect(
    mergedCut(
      [pack("p0", [], ["a"], 3), ...packs.slice(1)],
      new Set(["p1", "p2"]),
    ),
  ).toBeUndefined();
});

it("negotiates as the engine does", () => {
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  const detailed = new Set(["multi_ack_detailed", "side-band-64k"]);
  const r0 = negotiation(false, detailed, false, ["b"]);
  expect([text(r0.lines), r0.pack]).toEqual([
    "0011ACK b common\n0010ACK b ready\n0008NAK\n",
    false,
  ]);
  const r1 = negotiation(false, detailed, true, ["b"]);
  expect([text(r1.lines), r1.pack]).toEqual([
    "0011ACK b common\n000aACK b\n",
    true,
  ]);
  const r2 = negotiation(true, new Set(), false, ["b"]);
  expect([text(r2.lines), r2.pack]).toEqual([
    "0014acknowledgments\n000aACK b\n000aready\n0001000dpackfile\n",
    true,
  ]);
  expect(text(negotiation(true, new Set(), true, ["b"]).lines)).toBe(
    "000dpackfile\n",
  );
});

it("resolves deepen-not's refs as git's upload-pack does", () => {
  const refs = new Map([
    ["refs/heads/main", "m"],
    ["refs/tags/v1", "t"],
    ["refs/heads/both", "h"],
    ["refs/tags/both", "u"],
  ]);
  const look = (r: string) => refs.get(r);
  expect(resolveDeepenNot(["v1", "refs/heads/main", "main"], look)).toEqual({
    oids: ["t", "m", "m"],
  });
  expect(resolveDeepenNot(["both"], look)).toEqual({
    error: "git upload-pack: ambiguous deepen-not: deepen-not both",
  });
  expect(resolveDeepenNot(["nosuch"], look)).toEqual({
    error: "git upload-pack: deepen-not is not a ref: deepen-not nosuch",
  });
});

// The dogfood, 2026-12-15: after a repack merged everything into one pack, a client a few commits
// behind was sent the whole 1.1 GB repository, because none of its haves was one of that pack's
// recorded heads. A pack reaching back to the first commit streams to a client with haves only
// while it's small; past that the engine sends the difference.
it("sends a client a few commits behind a full repack no more than the bound", () => {
  const big = 1.1e9;
  const packs: CutRow[] = [
    { ...pack("all", [], ["a", "b", "c"]), bytes: big },
    { ...pack("new", ["c"], ["d"]), bytes: 50_000 },
  ];
  const bytes = (plan: ReturnType<typeof planStream>) =>
    plan?.packs.reduce((n, p) => n + p.bytes, 0);
  // Its have is a commit of its own history, not one of the pack's heads: the engine's job.
  expect(planStream(packs, ["d"], ["c2"])).toBeUndefined();
  // A have that's the new pack's bottom: just the new pack.
  expect(bytes(planStream(packs, ["d"], ["c"]))).toBe(50_000);
  // Whatever streams, the bytes a client with haves is sent from rootward packs stay bounded.
  for (const haves of [["c2"], ["x"], ["c"], ["a", "c2"]]) {
    const plan = planStream(packs, ["d"], haves);
    const rootward = (plan?.packs ?? [])
      .filter((p) => p.key === "all")
      .reduce((n, p) => n + p.bytes, 0);
    expect(rootward).toBeLessThanOrEqual(MAX_REDUNDANT_BYTES);
  }
  // A small first push still streams to a client with no common history.
  expect(planStream([pack("p0", [], ["a"])], ["a"], ["x"])?.packs.length).toBe(
    1,
  );
});
