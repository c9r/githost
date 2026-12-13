// The Durable Objects' and entrypoints' subrequest audit (charter: every invocation makes a
// small, fixed number of subrequests). Each invocation of a Durable Object or a container's
// egress runs under its own budget (apps/gateway/src/budget.ts budgetEntryPoints), and serve,
// run with GITHOST_AUDIT=1, logs `audit do <Class>.<method> <n>` as each one ends. This check
// reads those lines from serve's log, prints the most seen per entry point, and holds each to
// its class's ceiling (apps/gateway/src/ceilings.ts). Serve enforces the budget, so an
// invocation past it has thrown; its line still comes, and this check is where an alarm's
// failure, which would otherwise only be retried, is seen.

import { CEILINGS } from "../../apps/gateway/src/ceilings.ts";
import type { Helpers } from "./types.ts";

/** Entry point (`Class.method`) -> the most subrequests one invocation made. */
export function doCosts(log: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const [, entry, n] of log.matchAll(/audit do (\S+) (\d+)/g)) {
    if (entry === undefined || n === undefined) continue;
    out.set(entry, Math.max(out.get(entry) ?? 0, Number(n)));
  }
  return out;
}

function ceilingOf(entry: string): number | undefined {
  const cls = entry.slice(0, entry.indexOf("."));
  return Object.entries(CEILINGS).find(([k]) => k === cls)?.[1];
}

export function doAuditCheck(
  t: Pick<Helpers, "check" | "expect">,
  log: string,
) {
  return t.check(
    "durable objects: subrequests per invocation, each entry point within its class's ceiling",
    () => {
      const table = [...doCosts(log)].sort(([a], [b]) => a.localeCompare(b));
      console.log(
        `durable object subrequests (most seen per entry point):\n${table.map(([k, n]) => `  ${String(n).padStart(3)}  ${k}`).join("\n")}`,
      );
      t.expect(
        table.length > 0,
        "no durable object invocations in serve's log (serve without GITHOST_AUDIT=1?)",
      );
      const over = table
        .filter(([k, n]) => n > (ceilingOf(k) ?? -1))
        .map(([k, n]) => `${k}: ${n}, ceiling ${ceilingOf(k) ?? "none"}`);
      t.expect(over.length === 0, over.join("; "));
      return Promise.resolve();
    },
  );
}
