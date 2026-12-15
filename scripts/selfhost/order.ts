// The order an instance's Workers deploy in, from what their builds bind: a Worker deploys after
// every Worker it binds (a service or a Durable Object class defined elsewhere), so each binding
// names a Worker that already exists. Nothing here or in config/workers.ts states the order: it's
// read from the Build Output each `cf build` writes, so a new Worker or edge reorders it by itself.
// A cycle can't deploy in any order without a staged first deploy, so it's refused, named.
//
// Node built-ins only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A Worker's Build Output config, as far as the order reads it. */
interface BuiltWorker {
  name?: string;
  env?: Record<string, { worker?: unknown } | undefined>;
}

/** Where `cf build` writes a Worker's config, under its package. */
export const BUILT = ".cloudflare/output/v1/workers/default/worker.config.json";

/** The deployed names a built Worker binds, other than its own. */
export function builtEdges(dir: string): { name: string; binds: string[] } {
  const f = join(dir, BUILT);
  if (!existsSync(f)) throw new Error(`${f}: not built`);
  const w = JSON.parse(readFileSync(f, "utf8")) as BuiltWorker;
  const name = w.name ?? "";
  const binds = new Set<string>();
  for (const b of Object.values(w.env ?? {}))
    if (typeof b?.worker === "string" && b.worker !== name) binds.add(b.worker);
  return { name, binds: [...binds] };
}

/**
 * `edges` (each node -> the nodes it binds) in deploy order, leaves first; nodes with no order
 * between them keep `edges`' order. Throws naming a cycle, or an edge to something not deployed.
 */
export function deployOrder<T extends string>(
  edges: ReadonlyMap<T, readonly T[]>,
): T[] {
  for (const [from, tos] of edges)
    for (const to of tos)
      if (!edges.has(to))
        throw new Error(
          `${from} binds ${to}, which this instance doesn't deploy`,
        );
  const order: T[] = [];
  const state = new Map<T, "visiting" | "done">();
  const visit = (n: T, path: T[]) => {
    if (state.get(n) === "done") return;
    if (state.get(n) === "visiting") {
      const cycle = [...path.slice(path.indexOf(n)), n];
      throw new Error(
        `the Workers' bindings form a cycle (${cycle.join(" → ")}), so no order deploys each after what it binds`,
      );
    }
    state.set(n, "visiting");
    for (const to of edges.get(n) ?? []) visit(to, [...path, n]);
    state.set(n, "done");
    order.push(n);
  };
  for (const n of edges.keys()) visit(n, []);
  return order;
}
