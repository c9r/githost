// How the rows gate holds uses (rows.ts findCeilings, findGrowth): each kind of finding, with the
// numbers a pull request's rows check lays out. No serve: uses as the trace would give them.
import { deepStrictEqual, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import * as Engine from "../../apps/engine/src/routes.ts";
import {
  type ActionCost,
  type Part,
  actionsAboveDesign,
  actionsOver,
  type Use,
  findCeilings,
  findGrowth,
  formatFinding,
  formatSkipped,
  holdCeilings,
  planKeys,
  planProblems,
  wholeRows,
} from "./rows.ts";

/** receive-pack's declared ceiling: EngineDomain's request floor plus the route's own. */
const route = Engine.DOMAIN_ROUTES.find(
  (r) => r.path === "/receive-pack",
)?.rows;
const floor = Engine.OBJECT_ROWS.EngineDomain?.request;
ok(route !== undefined && floor !== undefined);
const CEILING = {
  read: floor.read + route.read,
  written: floor.written + route.written,
};

function use(over: Partial<Use> = {}): Use {
  return {
    class: "EngineDomain",
    kind: "fetch",
    object: "r1",
    method: "POST",
    path: "/receive-pack",
    read: 1,
    written: 1,
    statements: 2,
    parts: {},
    top: [],
    plans: [],
    start: 0,
    ...over,
  };
}

void describe("findCeilings", () => {
  void it("finds nothing in a use within its ceiling", () => {
    deepStrictEqual(findCeilings([use()]), []);
  });

  void it("finds a use over its ceiling, with the measured rows, the ceiling and its costliest statements", () => {
    const top = [
      { sql: "SELECT a", read: CEILING.read + 5, written: 0, statements: 1 },
      { sql: "kv.put", read: 0, written: 1, statements: 1 },
    ];
    deepStrictEqual(findCeilings([use({ read: CEILING.read + 5, top })]), [
      {
        key: "EngineDomain POST /receive-pack",
        kind: "over",
        read: CEILING.read + 5,
        written: 1,
        ceiling: CEILING,
        top: [top[1], top[0]],
      },
    ]);
  });

  void it("keeps one finding per key: its costliest use", () => {
    const f = findCeilings([
      use({ read: CEILING.read + 1 }),
      use({ read: CEILING.read + 9 }),
      use({ read: CEILING.read + 3 }),
    ]);
    deepStrictEqual(
      f.map((x) => x.read),
      [CEILING.read + 9],
    );
  });

  void it("finds a request in no route, and a class with no rows declared", () => {
    deepStrictEqual(
      findCeilings([
        use({ path: "/nowhere" }),
        use({ class: "NoSuchDomain" }),
      ]).map((f) => [f.kind, f.key]),
      [
        ["unrouted", "EngineDomain POST /nowhere (no route)"],
        ["undeclared", "NoSuchDomain POST /receive-pack (no route)"],
      ],
    );
  });

  void it("holds a queued message per run, and finds one whose policy declares no rows, with its rows", () => {
    const parts: Record<string, Part> = {
      "message held": {
        read: 30,
        written: 6,
        statements: 9,
        runs: 3,
        ceiling: { read: 10, written: 2 },
      },
      "message over": {
        read: 31,
        written: 0,
        statements: 9,
        runs: 3,
        ceiling: { read: 10, written: 2 },
      },
      "message none": {
        read: 7,
        written: 2,
        statements: 3,
        runs: 1,
        ceiling: undefined,
      },
    };
    const f = findCeilings([
      use({
        kind: "alarm",
        method: undefined,
        path: undefined,
        read: 0,
        written: 0,
        parts,
      }),
    ]);
    deepStrictEqual(f, [
      {
        key: "EngineDomain message over",
        kind: "over",
        read: 31,
        written: 0,
        runs: 3,
        ceiling: { read: 10, written: 2 },
        top: [],
      },
      {
        key: "EngineDomain message none",
        kind: "undeclared",
        read: 7,
        written: 2,
        runs: 1,
        top: [],
      },
    ]);
    deepStrictEqual(f.map(formatFinding), [
      "EngineDomain message over, 3 run(s): read 31 of 30, written 0 of 6",
      "EngineDomain message none, 1 run(s): no rows ceiling (read 7, written 2)",
    ]);
  });

  void it("says how much of a statement's writes are FTS5's own", () => {
    const [f] = findCeilings([
      use({
        written: CEILING.written + 9,
        top: [
          {
            sql: "INSERT INTO commits",
            read: 0,
            written: CEILING.written + 9,
            statements: 1,
            fts: 8,
          },
        ],
      }),
    ]);
    ok(f !== undefined);
    ok(
      formatFinding(f).endsWith(
        `\n    0 R ${String(CEILING.written + 9)} W (8 FTS5) INSERT INTO commits`,
      ),
      formatFinding(f),
    );
  });

  void it("is what holdCeilings prints", () => {
    const uses = [use({ written: CEILING.written + 1 })];
    deepStrictEqual(holdCeilings(uses), findCeilings(uses).map(formatFinding));
  });
});

void describe("findGrowth", () => {
  const at = (read: number, top: Use["top"] = []): Use => use({ read, top });

  void it("finds a use whose rows grow past GROWTH, with both sizes and what grew", () => {
    const fresh = [
      at(100, [{ sql: "SELECT log", read: 90, written: 0, statements: 1 }]),
    ];
    const grown = [
      at(400, [{ sql: "SELECT log", read: 390, written: 0, statements: 1 }]),
    ];
    deepStrictEqual(findGrowth(fresh, grown).grows, [
      {
        key: "EngineDomain POST /receive-pack",
        kind: "grows",
        read: 400,
        written: 1,
        was: { read: 100, written: 1 },
        top: [{ sql: "SELECT log", read: 300, written: 0, statements: 0 }],
      },
    ]);
  });

  void it("lets a few rows and a twentieth through, and skips known growth and pack upkeep", () => {
    deepStrictEqual(findGrowth([at(100)], [at(130)]).grows, []);
    deepStrictEqual(
      findGrowth([at(100)], [at(400)], {
        "EngineDomain POST /receive-pack": "known",
      }).grows,
      [],
    );
    const job = (read: number): Use => use({ path: "/jobs", read });
    deepStrictEqual(findGrowth([job(10)], [job(900)]).grows, []);
  });

  void it("lists the growth it skipped, with its numbers, and what no longer grows or wasn't measured", () => {
    const job = (read: number): Use => use({ path: "/jobs", read });
    const { skipped } = findGrowth([at(100), job(10)], [at(110), job(900)], {
      "EngineDomain POST /receive-pack": "a log read",
      "RepoDomain GET /gone": "fixed elsewhere",
    });
    deepStrictEqual(skipped.map(formatSkipped), [
      "EngineDomain POST /jobs: read 10 → 900, written 1 → 1 (pack upkeep: its jobs run when the packs call for one, not when the round says)",
      "EngineDomain POST /receive-pack: read 100 → 110, written 1 → 1, no longer grows: delete its rows.json entry (a log read)",
      "RepoDomain GET /gone: not measured this run (fixed elsewhere)",
    ]);
  });
});

void describe("an action held whole", () => {
  const cost = (over: Partial<ActionCost> = {}): ActionCost => ({
    name: "a secret's use",
    read: 58,
    written: 0,
    rows: { read: 70, written: 0 },
    ...over,
  });

  void it("sums every use it reached, on every object", () => {
    deepStrictEqual(
      wholeRows([
        use({ read: 40, written: 3 }),
        use({ class: "AccountDomain", read: 18, written: 1 }),
      ]),
      { read: 58, written: 4 },
    );
  });

  void it("passes one within its ceiling, and fails one over it, either way", () => {
    deepStrictEqual(actionsOver([cost()]), []);
    deepStrictEqual(actionsOver([cost({ read: 71 }), cost({ written: 1 })]), [
      "a secret's use: read 71 of 70, written 0 of 0",
      "a secret's use: read 58 of 70, written 1 of 0",
    ]);
  });

  void it("lists one held above the design's figure, without failing it", () => {
    const above = cost({
      name: "move an item",
      read: 229,
      written: 4,
      rows: { read: 260, written: 6 },
      design: { read: 10, written: 4 },
    });
    deepStrictEqual(actionsOver([above]), []);
    deepStrictEqual(actionsAboveDesign([cost(), above]), [
      "move an item: 229 R 4 W, where the design says 10 R 4 W",
    ]);
  });
});

void describe("statements whose plans sort or scan without an index", () => {
  const sorted = "SELECT id FROM t WHERE a = ? ORDER BY b";
  const scanned = "SELECT id FROM t WHERE b = ?";

  void it("keys each by class, kind and statement, once however often it ran", () => {
    deepStrictEqual(
      planKeys([
        use({ class: "RepoDomain", plans: [{ sql: sorted, kinds: ["sort"] }] }),
        use({ class: "RepoDomain", plans: [{ sql: sorted, kinds: ["sort"] }] }),
        use({
          class: "TenantDomain",
          plans: [{ sql: scanned, kinds: ["group", "scan"] }],
        }),
      ]),
      [
        `RepoDomain sort: ${sorted}`,
        `TenantDomain group: ${scanned}`,
        `TenantDomain scan: ${scanned}`,
      ],
    );
  });

  void it("fails a new one, and names a listed one the round didn't run", () => {
    const listed = [`RepoDomain sort: ${sorted}`, "RepoDomain scan: gone"];
    deepStrictEqual(
      planProblems(
        [`RepoDomain sort: ${sorted}`, "TenantDomain scan: new"],
        listed,
      ),
      { fresh: ["TenantDomain scan: new"], unseen: ["RepoDomain scan: gone"] },
    );
    deepStrictEqual(
      planProblems([`RepoDomain sort: ${sorted}`], [listed[0] ?? ""]),
      {
        fresh: [],
        unseen: [],
      },
    );
  });
});
