// GitHub request bodies as rest reads them: a JSON object whose fields are checked one by one, a
// wrong type refused 422 with the field's name, an absent or null field undefined.

import { HttpError } from "@githost/lib/http-error";

/** A GitHub request body: a JSON object, its fields unchecked. */
export type Body = Readonly<Record<string, unknown>>;

export const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

/** The fields of `b` that aren't in `fields`, in words; undefined when there are none. */
export function unknownFields(
  b: Body,
  fields: readonly string[],
): string | undefined {
  const unknown = Object.keys(b).filter((k) => !fields.includes(k));
  if (unknown.length === 0) return undefined;
  return (
    "unknown field " +
    unknown.map((k) => JSON.stringify(k.slice(0, 64))).join(", ") +
    ": this takes " +
    fields.join(", ")
  );
}

/**
 * 422 for a field not in `fields`. For every request that gives access: a limit its sender
 * misspelled, dropped without a word, would give more than they asked.
 */
export function onlyFields(b: Body, fields: readonly string[]): void {
  const why = unknownFields(b, fields);
  if (why !== undefined) throw invalid(why);
}

/** A string field. */
export function text(b: Body, key: string): string | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw invalid(key + " must be a string");
  return v;
}

/** A list of names: each a string, or (as GitHub takes labels) an object with a `name`. */
export function texts(b: Body, key: string): string[] | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw invalid(key + " must be a list");
  return v.map((x: unknown) => {
    if (typeof x === "string") return x;
    if (
      typeof x === "object" &&
      x !== null &&
      "name" in x &&
      typeof x.name === "string"
    )
      return x.name;
    throw invalid(key + " must be a list of names");
  });
}

/** A boolean field. */
export function flag(b: Body, key: string): boolean | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw invalid(key + " must be a boolean");
  return v;
}

/** A whole number field of at least `min` (1 by default). */
export function count(b: Body, key: string, min = 1): number | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min)
    throw invalid(key + " must be a whole number of at least " + String(min));
  return v;
}

/** One of `values`. */
export function oneOf<T extends string>(
  b: Body,
  key: string,
  values: readonly T[],
): T | undefined {
  const v = text(b, key);
  if (v === undefined) return undefined;
  const found = values.find((x) => x === v);
  if (found === undefined)
    throw invalid(key + " must be one of " + values.join(", "));
  return found;
}

/** An object field, as a Body. */
export function record(b: Body, key: string): Body | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v))
    throw invalid(key + " must be an object");
  return { ...v };
}

/** An ISO 8601 time field, as milliseconds. */
export function time(b: Body, key: string): number | undefined {
  const v = text(b, key);
  if (v === undefined) return undefined;
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw invalid(key + " must be an ISO 8601 time");
  return ms;
}
