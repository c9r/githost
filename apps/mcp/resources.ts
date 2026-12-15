// The mcp Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
import {
  NONE,
  SHED,
  VERIFY_VARS,
  type ResourcesOf,
} from "../../config/resources.ts";

export const resources: ResourcesOf = () => ({
  ...NONE,
  uses: [
    { owner: "repo", kind: "d1", binding: "directory" },
    { owner: "repo", kind: "d1", binding: "facts" },
  ],
  ratelimits: SHED,
  // IMAGE_PROXY_KEYS: api and mcp sign image-proxy URLs in what they render; web alone verifies
  // (design/secrets.md).
  secrets: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  vars: { ...VERIFY_VARS, PUBLIC_ORIGIN: "http://127.0.0.1:8787" },
});
