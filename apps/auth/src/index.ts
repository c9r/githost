// The auth Worker (system-design.md): the Account Domain, and its service scope. Requests under
// /service/ are the service scope's (service.ts); the rest are the apex routes (public.ts, routes.ts
// PUBLIC_ROUTES: sign-in, OAuth, billing). Its cron runs the sweep of abandoned joins.
import { AccountDomain } from "./account/account-domain.ts";
import type { ExportedHandler } from "@cloudflare/workers-types";
import type { Env } from "./cloudflare.ts";
import { fetchPublic } from "./public.ts";
import { fetchService } from "./service.ts";
import { sweepJoins } from "./signin/signin-sweep.ts";

export { AccountDomain };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/service/"))
      return await fetchService(request, env);
    return await fetchPublic(request, env);
  },
  // resources.ts `crons`: the sweep of abandoned joins.
  async scheduled(_controller, env): Promise<void> {
    const freed = await sweepJoins(env, Date.now());
    if (freed.length > 0)
      console.log("sweep: freed " + String(freed.length) + " abandoned joins");
  },
} satisfies ExportedHandler<Env>;
