// The auth Worker (system-design.md): the Account Domain, and its service scope. Requests under
// /service/ are the service scope's (service.ts); the apex routes (routes.ts PUBLIC_ROUTES: sign-in,
// OAuth, billing) come with their port, and until then answer 501.
import { AccountDomain } from "./account/account-domain.ts";
import type { ExportedHandler } from "@cloudflare/workers-types";
import type { Env } from "./cloudflare.ts";
import { fetchService } from "./service.ts";

const NOT_PORTED = "githost-auth's public routes aren't ported yet\n";

export { AccountDomain };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/service/"))
      return await fetchService(request, env);
    return new Response(NOT_PORTED, { status: 501 });
  },
} satisfies ExportedHandler<Env>;
