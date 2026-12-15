// The git Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
// githost.ai's router sheds credentials in front of it; it counts anonymous fetches per IP.
import {
  anonLimiter,
  NONE,
  VERIFY_VARS,
  type ResourcesOf,
  LOCAL_ORIGIN,
} from "../../config/resources.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  ratelimits: [anonLimiter(mode)],
  secrets: ["SERVICE_KEYS"],
  vars: { ...VERIFY_VARS, PUBLIC_ORIGIN: LOCAL_ORIGIN },
});
