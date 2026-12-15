// The router's resources (config/resources.ts): githost.ai's mixed host holds no secrets and no
// storage. It sheds in front of web and git with the shared limiters.
import { NONE, SHED, type ResourcesOf } from "../../config/resources.ts";

export const resources: ResourcesOf = () => ({
  ...NONE,
  ratelimits: SHED,
  vars: { PUBLIC_ORIGIN: "http://127.0.0.1:8787" },
});
