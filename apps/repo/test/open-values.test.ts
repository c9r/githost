// open_values (projects migration 0017): each open item's column in each single-select and iteration
// field, kept by triggers and filled a page at a time, against the same thing derived afresh.
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectDomain } from "../src/projects/projects-domain.ts";
import * as ProjectsSql from "../src/projects/projects-sql.ts";
import { rowsOf } from "./rows-of.ts";

const CREATOR = { id: 1, login: "p1", type: "User" } as const;
const option = (id: string) => ({
  id,
  name: id,
  color: "GRAY" as const,
  description: "",
});
const iteration = (id: string, day: string) => ({
  id,
  title: id,
  startDate: day,
  duration: 7,
});

/** Run `act` on a Project object of its own, built with no route called, so no alarm is set. */
const inProject = <T>(name: string, act: (sql: SqlStorage) => T): Promise<T> =>
  runInDurableObject(
    env.ProjectDomain.getByName(name),
    (o: ProjectDomain, _state: DurableObjectState) => {
      if (!o.schema.built()) {
        o.schema.build();
        ProjectsSql.insertProject(
          o.sql,
          {
            id: 1,
            ownerId: 1,
            ownerLogin: "p1",
            ownerType: "User",
            number: 1,
            title: "Columns",
            creator: CREATOR,
            template: null,
          },
          1,
        );
      }
      return act(o.sql);
    },
  );

const select = (sql: SqlStorage, name: string, options: readonly string[]) =>
  ProjectsSql.insertField(
    sql,
    {
      name,
      dataType: "SINGLE_SELECT",
      options: options.map(option),
      iteration: null,
    },
    1,
  );

function draft(sql: SqlStorage, title: string): number {
  return ProjectsSql.insertItem(
    sql,
    ProjectsSql.takeItemId(sql),
    { type: "DraftIssue", draft: { title, body: "", assignees: [] } },
    CREATOR,
    1,
  );
}

type Row = {
  field_id: number;
  value: string;
  position: number;
  item_id: number;
};

/** What open_values should hold, from the items and values themselves. */
const derived = (sql: SqlStorage): Row[] =>
  sql
    .exec<Row>(
      "SELECT f.field_id, coalesce(v.text, '') AS value, i.position, i.item_id FROM fields f JOIN items i " +
        "LEFT JOIN item_values v ON v.item_id = i.item_id AND v.field_id = f.field_id " +
        "WHERE f.data_type IN ('SINGLE_SELECT', 'ITERATION') AND i.archived_at IS NULL " +
        "ORDER BY 1, 2, 3, 4",
    )
    .toArray();

const kept = (sql: SqlStorage): Row[] =>
  sql
    .exec<Row>(
      "SELECT field_id, value, position, item_id FROM open_values ORDER BY 1, 2, 3, 4",
    )
    .toArray();

const key = (r: Row): string =>
  [r.field_id, r.value, r.position, r.item_id].join("|");

/** Every row kept is right; with nothing left to fill, none is missing; the counts are the rows'. */
function agrees(sql: SqlStorage, when: string): void {
  const gone = new Set(
    sql
      .exec<{ field_id: number }>(
        "SELECT field_id FROM open_fields WHERE state = 'clearing'",
      )
      .toArray()
      .map((r) => r.field_id),
  );
  const rows = kept(sql);
  const live = rows.filter((r) => !gone.has(r.field_id)).map(key);
  const want = derived(sql).map(key);
  if (ProjectsSql.openValuesPending(sql)) {
    const right = new Set(want);
    expect(
      live.filter((r) => !right.has(r)),
      when,
    ).toEqual([]);
  } else expect(live, when).toEqual(want);
  const counted = new Map<string, number>();
  for (const r of rows) {
    const k = r.field_id + "|" + r.value;
    counted.set(k, (counted.get(k) ?? 0) + 1);
  }
  const counts = sql
    .exec<{ k: string; n: number }>(
      "SELECT field_id || '|' || value AS k, n FROM open_value_counts WHERE n != 0",
    )
    .toArray();
  expect(new Map(counts.map((c) => [c.k, c.n])), when).toEqual(counted);
}

function fillAll(sql: SqlStorage): number {
  let pages = 0;
  while (ProjectsSql.openValuesPending(sql)) {
    ProjectsSql.fillOpenValues(sql);
    if (++pages > 1000) throw new Error("the fill doesn't end");
  }
  return pages;
}

/** A small seeded generator (mulberry32): the same run every time. */
function random(seed: number): (n: number) => number {
  let a = seed;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

describe("open_values: each open item's column in each field", () => {
  it("holds what the items and values say through every kind of write, between the fill's pages too", async () => {
    await inProject("open-values-writes", (sql) => {
      const status = select(sql, "Phase", ["a", "b", "c"]);
      const sprint = ProjectsSql.insertField(
        sql,
        {
          name: "Sprint",
          dataType: "ITERATION",
          options: [],
          iteration: {
            startDay: 1,
            duration: 7,
            iterations: [
              iteration("s1", "2026-12-07"),
              iteration("s2", "2026-12-14"),
            ],
          },
        },
        1,
      );
      const items = Array.from({ length: 1200 }, (_, i) =>
        draft(sql, "Item " + String(i)),
      );
      // As an older Project comes to the migration: nothing filled.
      sql.exec("DELETE FROM open_values");
      sql.exec("DELETE FROM open_value_counts");
      sql.exec("UPDATE open_fields SET state = 'filling', after = 0");
      const next = random(7);
      const archived = new Set<number>();
      for (let step = 0; step < 600; step++) {
        const id = items[next(items.length)] ?? 0;
        const what = next(9);
        if (what === 0) items.push(draft(sql, "More " + String(step)));
        else if (what === 1) {
          ProjectsSql.deleteItem(sql, id);
          items.splice(items.indexOf(id), 1);
          archived.delete(id);
        } else if (what === 2) {
          const back = archived.has(id);
          ProjectsSql.setArchived(sql, id, back ? null : step + 2, step + 2);
          if (back) archived.delete(id);
          else archived.add(id);
        } else if (what === 3) {
          const after = items[next(items.length)];
          ProjectsSql.moveItem(sql, id, after === id ? undefined : after);
        } else if (what === 4)
          ProjectsSql.setValue(sql, id, status, undefined, step);
        else if (what < 7)
          ProjectsSql.setValue(
            sql,
            id,
            status,
            { kind: "option", text: ["a", "b", "c"][next(3)] ?? "a" },
            step,
          );
        else
          ProjectsSql.setValue(
            sql,
            id,
            sprint,
            { kind: "iteration", text: next(2) === 0 ? "s1" : "s2" },
            step,
          );
        if (step % 60 === 59) ProjectsSql.fillOpenValues(sql);
        if (step % 20 === 0) agrees(sql, "step " + String(step));
      }
      fillAll(sql);
      agrees(sql, "filled");

      const using = (value: string): number =>
        ProjectsSql.selectLiveItems(sql).filter((i) =>
          i.values.some((v) => v.kind === "option" && v.optionId === value),
        ).length;
      expect(using("b")).toBeGreaterThan(0);
      ProjectsSql.setOptions(sql, status, [option("a"), option("c")]);
      // Gone from every read at once, though its values go a page at a time.
      expect(using("b")).toBe(0);
      expect(ProjectsSql.fieldUse(sql, status).usedBy["b"]).toBeUndefined();
      ProjectsSql.fillOpenValues(sql);
      agrees(sql, "an option removed, not all cleared");
      fillAll(sql);
      expect(
        sql
          .exec(
            "SELECT 1 FROM item_values WHERE field_id = ? AND text = 'b'",
            status,
          )
          .toArray(),
      ).toEqual([]);
      agrees(sql, "an option removed");
      ProjectsSql.setIterations(sql, sprint, {
        startDay: 1,
        duration: 7,
        iterations: [iteration("s2", "2026-12-14")],
      });
      fillAll(sql);
      agrees(sql, "an iteration removed");
      const late = select(sql, "Late", ["x"]);
      const first = items[0] ?? 0;
      ProjectsSql.setValue(sql, first, late, { kind: "option", text: "x" }, 1);
      agrees(sql, "a new field, not filled");
      fillAll(sql);
      agrees(sql, "a new field, filled");
      ProjectsSql.deleteField(sql, status);
      draft(sql, "While clearing");
      agrees(sql, "a field deleted, not cleared");
      fillAll(sql);
      agrees(sql, "a field deleted, cleared");
      expect(
        sql
          .exec("SELECT 1 FROM item_values WHERE field_id = ?", status)
          .toArray(),
      ).toEqual([]);
    });
  });

  it("keeps the order through moves into one spot, spreading only what's near", async () => {
    await inProject("open-values-moves", (sql) => {
      select(sql, "Phase", ["a"]);
      const items = Array.from({ length: 600 }, (_, i) =>
        draft(sql, "Item " + String(i)),
      );
      fillAll(sql);
      const order = [...items];
      const anchor = items[299] ?? 0;
      const next = random(11);
      for (let n = 0; n < 1500; n++) {
        const id = order[next(order.length)] ?? 0;
        if (id === anchor) continue;
        ProjectsSql.moveItem(sql, id, anchor);
        order.splice(order.indexOf(id), 1);
        order.splice(order.indexOf(anchor) + 1, 0, id);
      }
      expect(
        sql
          .exec<{ item_id: number }>(
            "SELECT item_id FROM items ORDER BY position, item_id",
          )
          .toArray()
          .map((r) => r.item_id),
      ).toEqual(order);
      agrees(sql, "moved");
    });
  });

  it("writes a few rows for a change to one item", async () => {
    const name = "open-values-rows";
    let status = 0;
    let id = 0;
    await inProject(name, (sql) => {
      status = select(sql, "Phase", ["a", "b"]);
      for (let i = 0; i < 50; i++) id = draft(sql, "Item " + String(i));
      fillAll(sql);
      ProjectsSql.setValue(sql, id, status, { kind: "option", text: "a" }, 1);
    });
    const cost = async (act: (sql: SqlStorage) => void) =>
      rowsOf(env.ProjectDomain.getByName(name), () => inProject(name, act));
    const set = await cost((sql) =>
      ProjectsSql.setValue(sql, id, status, { kind: "option", text: "b" }, 2),
    );
    const move = await cost((sql) => ProjectsSql.moveItem(sql, id, undefined));
    const archive = await cost((sql) => ProjectsSql.setArchived(sql, id, 3, 3));
    const restore = await cost((sql) =>
      ProjectsSql.setArchived(sql, id, null, 4),
    );
    // The value's row, its place in the index, and the two columns' counts.
    expect(set.written).toBeLessThanOrEqual(4);
    expect(move.written).toBeLessThanOrEqual(4);
    expect(archive.written).toBeLessThanOrEqual(6);
    expect(restore.written).toBeLessThanOrEqual(5);
    expect(Math.max(set.read, move.read, archive.read)).toBeLessThanOrEqual(10);
  });
});
