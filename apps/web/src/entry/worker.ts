// web's Worker entry (program system-design.md, "No router Worker"): web receives the instance's
// host and its www. Before Astro runs, it redirects www to the apex, hands git's smart HTTP paths
// to the git Worker unchanged (request and body as they came, one service-binding call; git sheds
// its own callers, @githost/lib/shed), and answers /healthz. Everything else is Astro's, through
// the adapter's own handler (@astrojs/cloudflare/handler, which its default entry only calls).
// Pages carry cookies, not credentials: web sheds strangers by address (AnonLimiter) as it reads
// them, so its entry sheds nothing.
import { handle } from "@astrojs/cloudflare/handler";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import { receive } from "./receive.ts";

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) =>
    receive(req, env, () => handle(req, env, ctx)),
};
