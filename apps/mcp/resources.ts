// The mcp Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
import {
  anonLimiter,
  credentialLimiter,
  NONE,
  VERIFY_VARS,
  type ResourcesOf,
  LOCAL_ORIGIN,
} from "../../config/resources.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  uses: [
    { owner: "repo", kind: "d1", binding: "directory" },
    { owner: "repo", kind: "d1", binding: "facts" },
  ],
  ratelimits: [anonLimiter(mode), credentialLimiter(mode)],
  // IMAGE_PROXY_KEYS: api and mcp sign image-proxy URLs in what they render; web alone verifies
  // (design/secrets.md).
  secrets: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  vars: { ...VERIFY_VARS, PUBLIC_ORIGIN: LOCAL_ORIGIN },
});
