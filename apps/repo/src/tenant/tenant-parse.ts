// Reading request bodies and queries into the contract's types, without casts: each guard narrows
// `unknown` by checking it, and a body that doesn't fit is a 400 `contract`.
import { HttpError } from "@githost/lib/http-error";

type Json = Readonly<Record<string, unknown>>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isIntOrNull = (v: unknown): v is number | null => v === null || isInt(v);
const isIds = (v: unknown): v is readonly number[] =>
  Array.isArray(v) && v.every(isInt);
const isStrs = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every(isStr);

function contract(message: string): never {
  throw new HttpError({ status: 400, type: "contract", message });
}

/** The request's JSON body as an object, or 400. */
async function readObject(request: Request): Promise<Json> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return contract("Body is not JSON");
  }
  return isObject(body) ? body : contract("Body is not an object");
}

/** readObject's, where a request may send no body at all: an empty one reads as `{}`. */
async function readOptionalObject(request: Request): Promise<Json> {
  const text = await request.text();
  if (text.trim() === "") return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return contract("Body is not JSON");
  }
  return isObject(body) ? body : contract("Body is not an object");
}

/** A query parameter as an integer (its default when absent), or 400. */
function intParam(url: URL, name: string, fallback: number): number {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return fallback;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : contract(name + " must be an integer");
}

/** A required integer query parameter, or 400. */
function requiredIntParam(url: URL, name: string): number {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return contract(name + " is required");
  return intParam(url, name, 0);
}

/** A page's limit: 1–max, defaulting to max. Larger is refused, never cut. */
function limitParam(url: URL, max: number): number {
  const n = intParam(url, "limit", max);
  return n >= 1 && n <= max ? n : contract("limit must be 1–" + String(max));
}

/** A path segment as an id, or 404 (a malformed id names nothing). */
function idSegment(segment: string): number {
  const n = Number(segment);
  if (!Number.isSafeInteger(n) || n <= 0 || String(n) !== segment)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return n;
}

export type { Json };
export {
  contract,
  idSegment,
  intParam,
  isIds,
  isInt,
  isIntOrNull,
  isObject,
  isStr,
  isStrs,
  limitParam,
  readObject,
  readOptionalObject,
  requiredIntParam,
};
