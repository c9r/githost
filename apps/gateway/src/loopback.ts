// ctx.exports' loopback bindings, read with a check. Without GlobalProps, workers-types types
// ctx.exports as {}; this is its typed boundary, run once when a container starts.
import type { Fetcher } from "@cloudflare/workers-types";

function isFetcher(v: unknown): v is Fetcher {
  return (
    (typeof v === "object" || typeof v === "function") &&
    v !== null &&
    typeof Reflect.get(v, "fetch") === "function"
  );
}

/**
 * The loopback Fetcher for the entrypoint exported as `name`: called with empty props when the
 * runtime gives a function, used as is otherwise. Throws (`<who>: no <name> in ctx.exports`)
 * when it isn't there.
 */
export function loopbackFetcher(
  exports: object,
  name: string,
  who: string,
): Fetcher {
  const v: unknown = Reflect.get(exports, name);
  const f: unknown =
    typeof v === "function" ? Reflect.apply(v, undefined, [{ props: {} }]) : v;
  if (!isFetcher(f)) throw new Error(`${who}: no ${name} in ctx.exports`);
  return f;
}
