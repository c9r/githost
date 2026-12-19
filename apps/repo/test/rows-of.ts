// What a use reads and writes in Durable Object SQL, counted from each statement's cursor as Cloudflare
// bills it (row-meter's count, without a counting serve). The tests' Domains share one isolate, so a
// use that calls another Domain counts that one's statements too: a count to hold under a route's
// declared `rows`, which it can only overstate.
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { runInDurableObject } from "cloudflare:test";

/** What `act` cost in rows, read and written, on any Domain in the isolate. */
interface RowsUsed {
  readonly read: number;
  readonly written: number;
}

interface Cursor {
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/** Run `act`, which uses `stub` (any of its class), and count the rows its statements read and wrote. */
export async function rowsOf(
  stub: DurableObjectStub,
  act: () => Promise<unknown>,
): Promise<RowsUsed> {
  const proto = await runInDurableObject(
    stub,
    (_i: unknown, state: DurableObjectState): object =>
      Object.getPrototypeOf(state.storage.sql) as object,
  );
  const exec: unknown = Reflect.get(proto, "exec");
  if (typeof exec !== "function") throw new Error("no SqlStorage.exec");
  const cursors: Cursor[] = [];
  Reflect.set(proto, "exec", function (this: object, ...args: unknown[]) {
    const cursor = Reflect.apply(exec, this, args) as Cursor;
    cursors.push(cursor);
    return cursor;
  });
  try {
    await act();
  } finally {
    Reflect.set(proto, "exec", exec);
  }
  // Each cursor's counts grow as it's read, so they're summed once the use is done.
  return {
    read: cursors.reduce((s, c) => s + c.rowsRead, 0),
    written: cursors.reduce((s, c) => s + c.rowsWritten, 0),
  };
}

/** The rows `path` (as its table spells it) declares under `method` in `routes`. */
export function declared(
  routes: readonly {
    method: string;
    path: string;
    rows?: { read: number; written: number } | undefined;
  }[],
  method: string,
  path: string,
): RowsUsed {
  const rows = routes.find((r) => r.method === method && r.path === path)?.rows;
  if (rows === undefined) throw new Error(`${method} ${path} declares no rows`);
  return rows;
}
