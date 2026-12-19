import type { DurableObjectId } from "@cloudflare/workers-types";

/** What makes an object's id from its name: the namespace it's in. */
interface Names {
  idFromName(name: string): { toString(): string };
}

/**
 * Whether the object with `id` is the one `name` reaches in `names`, its namespace.
 *
 * The runtime may start an object without telling it its name (`ctx.id.name` is undefined), and every
 * request until it next sleeps then finds it so. Its id is always there, and is made from its name, so
 * it's the id that's compared. An object that needs its own name takes it from its row, never from
 * `ctx.id.name` alone.
 */
function isNamed(names: Names, id: DurableObjectId, name: string): boolean {
  return id.name === undefined
    ? names.idFromName(name).toString() === id.toString()
    : id.name === name;
}

/**
 * Log that an object started without its name, from its constructor: once each time it wakes, under
 * the request or alarm that woke it.
 */
function noteUnnamed(what: string, id: DurableObjectId): void {
  if (id.name === undefined)
    console.warn(what + " " + id.toString() + ": started without its name");
}

export { isNamed, noteUnnamed };
