// The places aspect's ops over real DO SQL (as usage.test.ts): how many jobs and sessions one payer
// runs at once, and who gets the next free place.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as PlacesOps from "../src/tenant/places/places-ops.ts";
import * as PlacesSql from "../src/tenant/places/places-sql.ts";
import type * as Places from "../src/tenant/places/places.ts";

const T0 = Date.UTC(2026, 11, 15, 12);
const MIN = 60_000;

let next = 0;

async function withPlaces(fn: (sql: SqlStorage) => void): Promise<void> {
  next += 1;
  const stub = env.RepoDomain.getByName(
    "places-" + String(next),
  ) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(
    stub,
    (_instance: RepoDomain, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, PlacesSql.migrations);
      fn(state.storage.sql);
    },
  );
}

/** `n` names: `a1` to `a<n>`. */
const names = (prefix: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => prefix + String(i + 1));

/** Repository `holder` asks at `at`: what it's granted, and who's told. */
const ask = (
  sql: SqlStorage,
  holder: string,
  holds: readonly string[],
  wants: readonly string[],
  at: number,
  kind: Places.Kind = "job",
) => {
  const r = PlacesOps.ask(sql, { kind, holder, holds, wants }, at);
  return { granted: r.answer.granted, taken: r.answer.taken, tell: r.tell };
};

describe("places", () => {
  it("gives the first 20, keeps the rest waiting, and counts sessions apart", async () => {
    await withPlaces((sql) => {
      const first = ask(sql, "1", [], names("j", 25), T0);
      expect(first.granted).toEqual(names("j", 20));
      expect(first.taken).toBe(PlacesOps.DEFAULT_PLACES);
      expect(ask(sql, "2", [], ["x"], T0 + 1).granted).toEqual([]);
      expect(ask(sql, "s", [], ["s"], T0 + 2, "session").granted).toEqual([
        "s",
      ]);
      expect(PlacesOps.state(sql, T0 + 3)).toEqual({
        job: { places: 20, taken: 20, waiting: 6 },
        session: { places: 20, taken: 1, waiting: 0 },
      });
    });
  });

  it("answers the same ask the same, so an answer that was lost costs nothing", async () => {
    await withPlaces((sql) => {
      const wants = names("j", 25);
      const given = ask(sql, "1", [], wants, T0).granted;
      expect(ask(sql, "1", [], wants, T0 + MIN)).toEqual({
        granted: given,
        taken: 20,
        tell: [],
      });
    });
  });

  it("takes back what its holder no longer names, and what nobody renewed", async () => {
    await withPlaces((sql) => {
      ask(sql, "1", [], names("j", 20), T0);
      // Half of them are over.
      expect(ask(sql, "1", names("j", 10), [], T0 + MIN).taken).toBe(10);
      // Renewed at a minute, so still held when the first lease would have run out.
      const other = ask(sql, "2", [], names("k", 20), T0 + PlacesOps.LEASE_MS);
      expect(other.granted).toHaveLength(10);
      // Never heard from again: its ten go, and the second's are its own to renew.
      const later = T0 + MIN + PlacesOps.LEASE_MS;
      expect(
        ask(sql, "2", names("k", 10), names("k", 20).slice(10), later).granted,
      ).toHaveLength(10);
    });
  });

  it("takes turns, oldest first, so one big matrix doesn't keep the others out", async () => {
    await withPlaces((sql) => {
      const all = names("j", 60);
      ask(sql, "1", [], all, T0);
      expect(ask(sql, "2", [], ["x"], T0 + 1)).toMatchObject({ granted: [] });
      expect(ask(sql, "3", [], ["y"], T0 + 2)).toMatchObject({ granted: [] });
      // One of its jobs ends. It waited longest, so the place is its own; then it's last in line.
      expect(ask(sql, "1", all.slice(1, 20), all.slice(20), T0 + 3)).toEqual({
        granted: ["j21"],
        taken: 20,
        tell: [],
      });
      // Another ends: that place is for the next in line, who is told.
      expect(ask(sql, "1", all.slice(2, 21), all.slice(21), T0 + 4)).toEqual({
        granted: [],
        taken: 19,
        tell: ["2", "3"],
      });
      // The third asks first, and still isn't given the second's place.
      expect(ask(sql, "3", [], ["y"], T0 + 5).granted).toEqual([]);
      expect(ask(sql, "2", [], ["x"], T0 + 6).granted).toEqual(["x"]);
    });
  });

  it("passes over one that was told and doesn't ask", async () => {
    await withPlaces((sql) => {
      const all = names("j", 40);
      ask(sql, "1", [], all, T0);
      ask(sql, "1", all.slice(0, 20), all.slice(20), T0 + 1);
      ask(sql, "2", [], ["x"], T0 + 2);
      ask(sql, "3", [], ["y"], T0 + 3);
      // Everything of the first's ends, and it wants nothing more.
      expect(ask(sql, "1", all.slice(1, 20), [], T0 + 4).tell).toEqual([
        "2",
        "3",
      ]);
      expect(ask(sql, "3", [], ["y"], T0 + 5).granted).toEqual([]);
      const later = T0 + 4 + PlacesOps.ANSWER_MS + 1;
      expect(ask(sql, "3", [], ["y"], later).granted).toEqual(["y"]);
    });
  });

  it("reaches everyone in a long line a few at a time", async () => {
    await withPlaces((sql) => {
      const full = names("j", 20);
      ask(sql, "1", [], full, T0);
      const waiting = names("", 9).map((n) => "10" + n);
      waiting.forEach((h, i) => ask(sql, h, [], ["x"], T0 + 1 + i));
      let told = [...ask(sql, "1", [], [], T0 + 100).tell];
      expect(told).toHaveLength(PlacesOps.TELL);
      const served: string[] = [];
      for (let at = T0 + 101; told.length > 0; at++) {
        const holder = told.shift() ?? "";
        const r = ask(sql, holder, [], ["x"], at);
        expect(r.granted).toEqual(["x"]);
        served.push(holder);
        told = [...told, ...r.tell];
      }
      expect(served).toEqual(waiting);
    });
  });

  it("keeps the operator's number: a higher one tells who waits, a lower one stops nothing", async () => {
    await withPlaces((sql) => {
      const all = names("j", 30);
      ask(sql, "1", [], all, T0);
      expect(PlacesOps.set(sql, { kind: "job", places: 25 }, T0 + 1)).toEqual([
        "1",
      ]);
      expect(
        ask(sql, "1", all.slice(0, 20), all.slice(20), T0 + 2).granted,
      ).toEqual(all.slice(20, 25));
      expect(PlacesOps.set(sql, { kind: "job", places: 5 }, T0 + 3)).toEqual(
        [],
      );
      expect(ask(sql, "1", all.slice(0, 25), all.slice(25), T0 + 4)).toEqual({
        granted: [],
        taken: 25,
        tell: [],
      });
      PlacesOps.set(sql, { kind: "job", places: null }, T0 + 5);
      expect(PlacesOps.state(sql, T0 + 5).job.places).toBe(20);
    });
  });

  it("holds a hundred sessions of one account, each asking for itself", async () => {
    await withPlaces((sql) => {
      PlacesOps.set(sql, { kind: "session", places: 100 }, T0);
      const ids = names("s", 120);
      const round = (at: number) =>
        ids.filter(
          (id, i) =>
            ask(sql, id, [], [id], at + i, "session").granted.length === 1,
        );
      expect(round(T0)).toEqual(ids.slice(0, 100));
      // A minute on, the same hundred, and the rest still wait.
      expect(round(T0 + MIN)).toEqual(ids.slice(0, 100));
      // Ten stop: the ten that waited longest have their places at their next ask.
      for (const id of ids.slice(0, 10))
        ask(sql, id, [], [], T0 + 2 * MIN, "session");
      expect(
        ids
          .slice(100)
          .filter(
            (id, i) =>
              ask(sql, id, [], [id], T0 + 2 * MIN + i + 1, "session").granted
                .length === 1,
          ),
      ).toEqual(ids.slice(100, 110));
      const asked = sql.exec(
        "SELECT COUNT(*) AS n FROM places WHERE kind = 'session' AND holder IS NOT 's50'",
      );
      asked.one();
      // What an ask costs grows with what runs, never faster.
      expect(asked.rowsRead).toBeLessThanOrEqual(210);
    });
  });
});
