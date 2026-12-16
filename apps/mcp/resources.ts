// The mcp Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
import {
  anonLimiter,
  credentialLimiter,
  verifyLimiter,
  NONE,
  VERIFY_VARS,
  type ResourcesOf,
  LOCAL_ORIGIN,
} from "../../config/resources.ts";
import { mcpMaxSubrequests } from "./src/routes.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  uses: [
    { owner: "repo", kind: "d1", binding: "directory" },
    { owner: "repo", kind: "d1", binding: "facts" },
  ],
  ratelimits: [anonLimiter(mode), credentialLimiter(mode), verifyLimiter(mode)],
  // IMAGE_PROXY_KEYS: api and mcp sign image-proxy URLs in what they render; web alone verifies
  // (design/secrets.md).
  secrets: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  required: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  // Its route table's largest bound (src/routes.ts): POST /mcp's fixed calls and a tool's bound.
  subrequests: mcpMaxSubrequests(),
  // PUBLIC_ORIGIN is the apex: people's pages and auth's authorization server. MCP_ORIGIN is mcp's
  // own host, the protected resource's (its own hostname in production, which the instance sets;
  // locally the one serve's, which the router forwards /mcp from).
  vars: {
    ...VERIFY_VARS,
    PUBLIC_ORIGIN: LOCAL_ORIGIN,
    MCP_ORIGIN: LOCAL_ORIGIN,
  },
});
