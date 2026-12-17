// The api Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
import {
  anonLimiter,
  credentialLimiter,
  verifyLimiter,
  NONE,
  VERIFY_VARS,
  type ResourcesOf,
  LOCAL_ORIGIN,
} from "../../config/resources.ts";
import { apiMaxSubrequests } from "./src/routes.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  uses: [
    { owner: "repo", kind: "d1", binding: "directory" },
    { owner: "repo", kind: "d1", binding: "facts" },
  ],
  ratelimits: [anonLimiter(mode), credentialLimiter(mode), verifyLimiter(mode)],
  // IMAGE_PROXY_KEYS: api signs image-proxy URLs in what it renders; web alone verifies
  // (design/secrets.md).
  secrets: ["SERVICE_KEYS", "ACCEPTANCE_TOKEN", "IMAGE_PROXY_KEYS"],
  required: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  // Its route table's largest bound (src/routes.ts).
  subrequests: apiMaxSubrequests(),
  // VAPID_PUBLIC_KEY: the key browsers subscribe to Web Push with (GET /user/push), the public half
  // of repo's VAPID_KEYS, as web's; "" is unset, and push is off.
  // MCP_ORIGIN: where a runner's sessions find MCP, mcp's host in an instance (config/worker-config.ts).
  // DEPLOYMENTS_REPO: `owner/name`, the repository this instance's deploys are recorded in as
  // deployments to the environment named for its host (`pnpm selfhost` records them; GET
  // /api/admin/instance reads the newest); "" for none (docs/selfhost/deploy.md).
  vars: {
    ...VERIFY_VARS,
    PUBLIC_ORIGIN: LOCAL_ORIGIN,
    MCP_ORIGIN: LOCAL_ORIGIN,
    VAPID_PUBLIC_KEY: "",
    DEPLOYMENTS_REPO: "",
  },
});
