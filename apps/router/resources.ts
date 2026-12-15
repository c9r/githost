// The router's resources (config/resources.ts): githost.ai's mixed host holds no secrets and no
// storage. It sheds each presented credential in front of web and git.
import {
  credentialLimiter,
  NONE,
  type ResourcesOf,
} from "../../config/resources.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  ratelimits: [credentialLimiter(mode)],
});
