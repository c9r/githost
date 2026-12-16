// web's Worker entry (program system-design.md, "No router Worker"): web receives the instance's
// host and its www. Before Astro runs, it redirects www to the apex, hands git's smart HTTP paths
// to the git Worker unchanged (request and body as they came, one service-binding call; git sheds
// its own callers, @githost/lib/shed), and answers /healthz and /healthz/version. Everything else is Astro's, through
// the adapter's own handler (@astrojs/cloudflare/handler, which its default entry only calls).
// Pages carry cookies, not credentials: web sheds strangers by address (AnonLimiter) as it reads
// them, so its entry sheds nothing.
//
// `Pages` is web's cache-enabled entrypoint (config/workers.ts `cached`; lib/stranger-pages.ts):
// Astro again, for the clean signed-out GETs of public repositories' pages the middleware forwards
// to it after charging. It marks what it renders with RENDER_HEADER, which the default strips from
// every request that arrives, so only a forward is ever rendered as keepable.
import { handle } from "@astrojs/cloudflare/handler";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import { RENDER_HEADER } from "../lib/stranger-pages.ts";
import { receive } from "./receive.ts";

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => {
    // An arriving request's headers are immutable: copied only to drop a claimed mark.
    let arrived = req;
    if (req.headers.has(RENDER_HEADER)) {
      arrived = new Request(req);
      arrived.headers.delete(RENDER_HEADER);
    }
    return receive(arrived, env, () => handle(arrived, env, ctx));
  },
};

// A forward is a GET of a URL and nothing else (lib/stranger-pages.ts): rebuilt so, and marked. An
// object with a fetch handler, as the default is: a named entrypoint either way.
export const Pages = {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => {
    const marked = new Request(req.url, {
      method: req.method,
      headers: { [RENDER_HEADER]: "1" },
    });
    return handle(marked, env, ctx);
  },
};
