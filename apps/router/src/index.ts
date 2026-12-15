// The router (program system-design.md): githost.ai serves pages and git on one host, with git's
// paths infix, so this Worker sends each request to web or git by path, after shedding a runaway
// credential. It holds no secret and no storage, and passes requests and bodies through as they
// are: one service-binding call per request.
//
// Locally, acceptance:serve has one host and port, so a local build also binds api and mcp and
// sends their paths to them (config/workers.ts). Those requests are shed there, not here: a
// request is shed once, by the Worker that would serve it in production.
import type { ExportedHandler, Fetcher } from "@cloudflare/workers-types";
import type { RouterEnv } from "./env";
import { destinationOf, type Destination } from "./paths";
import { shedResponse, underShed } from "./shed";

function bound(env: RouterEnv): Set<"api" | "mcp"> {
  const out = new Set<"api" | "mcp">();
  if (env.ApiService !== undefined) out.add("api");
  if (env.McpService !== undefined) out.add("mcp");
  return out;
}

function serviceFor(env: RouterEnv, d: Destination): Fetcher {
  switch (d) {
    case "git":
      return env.GitService;
    case "web":
      return env.WebService;
    case "api":
      if (env.ApiService === undefined) throw new Error("api isn't bound");
      return env.ApiService;
    case "mcp":
      if (env.McpService === undefined) throw new Error("mcp isn't bound");
      return env.McpService;
  }
}

export async function route(req: Request, env: RouterEnv): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/healthz") return new Response("ok\n");
  const d = destinationOf(req.method, url.pathname, bound(env));
  if (
    (d === "web" || d === "git") &&
    !(await underShed(env.CredentialLimiter, req.headers.get("authorization")))
  )
    return shedResponse(d === "git");
  return serviceFor(env, d).fetch(req);
}

export default {
  fetch: (req, env) => route(req, env),
} satisfies ExportedHandler<RouterEnv>;
