// One Worker's `cf build`, as check.ts and the system serve (scripts/system.ts) both run it.
//
// web's build is Astro's: cf delegates to `astro build`, through Vite, which refuses `local` as a
// mode name (it's the .env files' `.local` postfix). web's config decides local or deploy by
// whether an instance is named (apps/web/cloudflare.config.ts), so its local build asks for
// `development`. And Astro's telemetry would write outside the checkout.
import { execFileSync } from "node:child_process";
import type { Mode, Role } from "./workers.ts";

export function cfBuild(
  role: Role,
  dir: string,
  mode: Mode,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const astro = role === "web";
  execFileSync(
    "npx",
    [
      "cf",
      "build",
      "--quiet",
      "--mode",
      astro && mode === "local" ? "development" : mode,
    ],
    {
      cwd: dir,
      env: astro ? { ...env, ASTRO_TELEMETRY_DISABLED: "1" } : env,
      stdio: "pipe",
    },
  );
}
