// The hooks Worker's resources (config/resources.ts): none. It holds no secret and no storage, so
// a repository's hook code, loaded beside it, has nothing to reach. HookLoader is bound by
// config/worker-config.ts, by the instance's `hooks`.
import { NONE, type ResourcesOf } from "../../config/resources.ts";

export const resources: ResourcesOf = () => ({
  ...NONE,
  // One call into the loaded isolate per request (apps/hooks/src/index.ts).
  subrequests: 1,
});
