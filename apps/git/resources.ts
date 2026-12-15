// The git Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
// githost.ai's router sheds credentials in front of it; it counts anonymous fetches per IP.
import {
  ANON_LIMITER,
  NONE,
  VERIFY_VARS,
  type ResourcesOf,
} from "../../config/resources.ts";

export const resources: ResourcesOf = () => ({
  ...NONE,
  ratelimits: [ANON_LIMITER],
  secrets: ["SERVICE_KEYS"],
  vars: { ...VERIFY_VARS, PUBLIC_ORIGIN: "http://127.0.0.1:8787" },
});
