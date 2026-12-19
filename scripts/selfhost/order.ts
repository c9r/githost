// The order a deploy uploads the Workers in, and what goes up first on a fresh instance.
//
// Cloudflare refuses a binding to a Worker that doesn't exist ([10143]), so each Worker goes up after every
// Worker it binds: the graph's edges, leaves first. One edge runs against that order (config/workers.ts
// Edge.against): engine binds api, which binds engine. Where both are live, the order leaves that edge out, and
// engine goes up before api as api's binding needs. On a fresh instance api doesn't exist yet, so engine goes
// up once without the edge first (`first`), and again with it after api (`afterFirst`).
import {
  orderedEdges,
  WORKERS,
  type Role,
  type WorkerSpec,
} from "../../config/workers.ts";

/** The environment variable that builds a Worker without its edges against the order (worker-config.ts). */
export const WITHOUT_AGAINST_ENV = "GITHOST_WITHOUT_AGAINST";

/** Every Worker, each after the Workers it binds but by an edge against the order. */
export function deployOrder(workers: readonly WorkerSpec[] = WORKERS): Role[] {
  const order: Role[] = [];
  const visit = (role: Role, path: readonly Role[]) => {
    if (order.includes(role)) return;
    if (path.includes(role))
      throw new Error(`binding cycle: ${[...path, role].join(" → ")}`);
    const spec = workers.find((w) => w.role === role);
    if (spec === undefined) throw new Error(`no Worker ${role}`);
    for (const e of orderedEdges(spec, "production"))
      visit(e.to, [...path, role]);
    order.push(role);
  };
  for (const w of workers) visit(w.role, []);
  return order;
}

/** `order` with each of `firsts` moved after the Worker its edge against the order binds: its upload with the edge. */
export function afterFirst(
  order: readonly Role[],
  firsts: readonly Role[],
  workers: readonly WorkerSpec[] = WORKERS,
): Role[] {
  const out = [...order];
  for (const { role, to } of against(workers)) {
    if (!firsts.includes(role)) continue;
    const at = out.indexOf(role);
    if (at < 0 || out.indexOf(to) < at) continue;
    out.splice(at, 1);
    out.splice(out.indexOf(to) + 1, 0, role);
  }
  return out;
}

/** The edges against the order: `role` binds `to`, which deploys after it on a fresh instance. */
export function against(
  workers: readonly WorkerSpec[] = WORKERS,
): { role: Role; to: Role }[] {
  return workers.flatMap((w) =>
    w.binds
      .filter(
        (e) =>
          e.against === true &&
          (e.mode === undefined || e.mode === "production"),
      )
      .map((e) => ({ role: w.role, to: e.to })),
  );
}

/**
 * The Workers to put up first without their edges against the order, because what they bind isn't live: in
 * `scope` (what this deploy uploads), and only when the target isn't live. `isLive` is by role.
 */
export function first(
  scope: readonly Role[],
  isLive: (role: Role) => boolean,
  workers: readonly WorkerSpec[] = WORKERS,
): Role[] {
  return against(workers)
    .filter(({ role, to }) => scope.includes(role) && !isLive(to))
    .map(({ role }) => role);
}
