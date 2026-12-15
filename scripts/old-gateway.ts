// The old gateway (apps/gateway) is still here only for the suites that haven't moved off it. Nothing
// deploys it: githost.ai and `pnpm selfhost` run the system that `pnpm serve:system` starts. So
// whatever starts it says so, and no one takes a pass on it for a pass on githost. This file goes
// with it.
import { join } from "node:path";

export const OLD_GATEWAY =
  "this runs the OLD gateway (apps/gateway), which nothing deploys: what passes here says nothing about githost.ai. `pnpm serve:system` starts what's deployed.";

/** Node's arguments to serve the old gateway, for a suite still on it; says so on stderr. */
export function oldGateway(): string[] {
  console.error(`warning: ${OLD_GATEWAY}`);
  return [join(import.meta.dirname, "serve.ts")];
}
