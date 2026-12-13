// JSON values as a type: what JSON.parse gives back, and what a payload is when it crosses a DO
// RPC boundary. A DO method whose return type holds `unknown` (Record<string, unknown>) isn't
// Serializable, so its stub types the answer `never`; one typed with Json is, and stays honest.

/** A JSON value. */
export type Json = string | number | boolean | null | JsonArray | JsonObject;
// Interfaces, not aliases: the checker expands them lazily (Serializable<T> walks a payload's
// type, and an alias's recursion is "excessively deep" to it).
export interface JsonArray extends Array<Json> {}

/**
 * A JSON object. A field may be undefined (an optional field, or a key that isn't there):
 * JSON.stringify leaves it out.
 */
export interface JsonObject {
  [k: string]: Json | undefined;
}

export function isJsonObject(v: Json | undefined): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `text` parsed: JSON.parse's answer is a Json value by definition. */
export function parseJson(text: string): Json {
  return JSON.parse(text) as Json;
}
