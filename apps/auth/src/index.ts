// The auth Worker (system-design.md): the Account Domain, and its service scope. Requests under
// /service/ are the service scope's (service.ts); the rest are the apex routes (public.ts, routes.ts
// PUBLIC_ROUTES: sign-in, OAuth, billing).
import { AccountDomain } from "./account/account-domain.ts";
import type { ExportedHandler } from "@cloudflare/workers-types";
import type { Env } from "./cloudflare.ts";
import { fetchPublic } from "./public.ts";
import { fetchService } from "./service.ts";

export { AccountDomain };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/service/"))
      return await fetchService(request, env);
    return await fetchPublic(request, env);
  },
} satisfies ExportedHandler<Env>;
