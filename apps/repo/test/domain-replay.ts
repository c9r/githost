// The callee's half of a contract fixture: a Domain's answer to the fixture's request, checked
// against the fixture. The status must match; the `match` fields exactly; every other field of the
// answer by shape (same keys, same kind of JSON value), since times and generated ids are the
// Domain's own.
import { expect } from "vitest";
import type { Fixture } from "./fixtures/fixture.ts";

/** Same keys, and each value the same kind of JSON value (null matching null only). */
function sameShape(got: unknown, want: unknown): boolean {
  if (want === null || got === null) return want === got;
  if (Array.isArray(want)) return Array.isArray(got);
  if (typeof want !== "object") return typeof got === typeof want;
  if (typeof got !== "object" || Array.isArray(got)) return false;
  const g = Object.keys(got).toSorted();
  const w = Object.keys(want).toSorted();
  return JSON.stringify(g) === JSON.stringify(w);
}

/** Check a Domain's response to `f`'s request against `f`. */
async function expectFixtureAnswer(
  f: Fixture<unknown, unknown>,
  res: Response,
): Promise<void> {
  const text = await res.text();
  expect({ status: res.status, text }).toMatchObject({ status: f.status });
  const got: unknown = text === "" ? null : JSON.parse(text);
  if (f.answer === null) {
    expect(got).toBeNull();
    return;
  }
  expect(typeof got).toBe("object");
  if (got === null || typeof got !== "object" || typeof f.answer !== "object")
    return;
  for (const field of f.match)
    expect(Reflect.get(got, field), field).toEqual(
      Reflect.get(f.answer, field),
    );
  for (const [field, want] of Object.entries(f.answer))
    if (!f.match.includes(field))
      expect(sameShape(Reflect.get(got, field), want), field).toBe(true);
}

export { expectFixtureAnswer, sameShape };
