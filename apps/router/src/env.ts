// The router's bindings (config/workers.ts: router → web, git; locally also api and mcp), named as
// config/worker-config.ts names them. api, mcp and auth are bound only in a local build, where
// acceptance:serve has one host and port.
import type { Fetcher, RateLimit } from "@cloudflare/workers-types";

export interface RouterEnv {
  readonly WebService: Fetcher;
  readonly GitService: Fetcher;
  readonly ApiService?: Fetcher | undefined;
  readonly McpService?: Fetcher | undefined;
  readonly AuthService?: Fetcher | undefined;
  readonly CredentialLimiter?: RateLimit | undefined;
}
