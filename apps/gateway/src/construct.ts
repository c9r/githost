// Explicit construction (the owner's backend-domain): a Durable Object addressed by name exists for
// any name, so one that made its schema on first touch let anyone allocate storage by guessing
// names (an anonymous `git ls-remote` of a made-up repository, a forged token naming a made-up
// login), once per guess. So a guarded class (Repo, Account, RunnerQueue) applies its migrations
// only when it has been constructed before (a table of its own is there: a read of sqlite_master,
// which writes nothing) or in one of its creating calls. Any other call on a DO
// nothing has constructed answers as absent and writes nothing: budgetEntryPoints (src/budget.ts)
// holds every entry point to that, from the class's `Construction`.
//
// Tests construct a DO through test/construct.ts's `constructed`, the only way they do, so no test
// can lean on construction by touch.

import type { DurableObjectStorage } from "@cloudflare/workers-types";

/** A guarded class's creating calls, and what any other call answers on a DO not yet constructed. */
export interface Construction {
  /** Methods that may run before construction: each constructs the DO (`build`) before it writes. */
  readonly constructs: readonly string[];
  /** The answer of `method` on an unconstructed DO, written nothing; undefined: a crossed 404. */
  readonly absent?: (method: string) => unknown;
}

/** Thrown by a call on a DO nothing constructed: crosses RPC as `NotFound` with status 404. */
export class NotFound extends Error {
  readonly status = 404;
  constructor(what: string) {
    super(`${what}: not found`);
    this.name = "NotFound";
  }
}

const unbuilt = new WeakSet<object>();

/**
 * Has this storage been constructed? Any table of its own says so: its migrations' record, or the
 * tables of a DO from before versions, which the constructor then upgrades (src/migrate.ts).
 * Cloudflare's own (_cf_*) and SQLite's (sqlite_*) don't count. Reads only.
 */
export function isConstructed(storage: DurableObjectStorage): boolean {
  return (
    storage.sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' " +
          "AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' " +
          "AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' LIMIT 1",
      )
      .toArray().length > 0
  );
}

/**
 * At construction of a guarded instance: true when its storage was constructed before (the class
 * then migrates as ever); false, and the instance held as unbuilt, when it wasn't.
 */
export function startGuarded(
  obj: object,
  storage: DurableObjectStorage,
): boolean {
  if (isConstructed(storage)) return true;
  unbuilt.add(obj);
  return false;
}

/** Is this instance's storage still unconstructed? */
export function isUnbuilt(obj: object): boolean {
  return unbuilt.has(obj);
}

/** The instance is constructed from now on (its class's `build` just ran its migrations). */
export function markBuilt(obj: object): void {
  unbuilt.delete(obj);
}

/** What an entry point answers on an unconstructed DO when its class says nothing more specific. */
export function absentAnswer(cls: string, method: string): unknown {
  if (method === "fetch") return new Response("not found", { status: 404 });
  // An unconstructed DO has set no alarm; a stray one has nothing to do.
  if (method === "alarm") return undefined;
  throw new NotFound(`${cls}.${method}`);
}
