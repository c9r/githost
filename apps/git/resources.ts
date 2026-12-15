// The git Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
// It sheds as api and mcp do (@githost/lib/shed): what hasn't verified by address, a verified
// credential by its own key. web hands it git's paths on githost.ai's host, unshed.
import {
  anonLimiter,
  credentialLimiter,
  gitLimiter,
  gitStartLimiter,
  NONE,
  VERIFY_VARS,
  type ResourcesOf,
  LOCAL_ORIGIN,
} from "../../config/resources.ts";
import { maxSubrequests } from "./src/routes.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  ratelimits: [
    anonLimiter(mode),
    credentialLimiter(mode),
    gitLimiter(mode),
    gitStartLimiter(mode),
  ],
  secrets: ["SERVICE_KEYS"],
  // Its route table's largest bound (src/routes.ts).
  subrequests: maxSubrequests(),
  vars: { ...VERIFY_VARS, PUBLIC_ORIGIN: LOCAL_ORIGIN },
});
