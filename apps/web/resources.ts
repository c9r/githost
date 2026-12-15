// The web Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
import {
  anonLimiter,
  NONE,
  VERIFY_VARS,
  type ResourcesOf,
  LOCAL_ORIGIN,
} from "../../config/resources.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  kv: [
    {
      binding: "assets",
      name: "githost-assets",
      id: mode === "production" ? undefined : "local-assets",
    },
  ],
  uses: [
    { owner: "repo", kind: "d1", binding: "directory" },
    { owner: "repo", kind: "d1", binding: "facts" },
  ],
  ratelimits: [anonLimiter(mode)],
  secrets: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  vars: {
    ...VERIFY_VARS,
    PUBLIC_ORIGIN: LOCAL_ORIGIN,
    VAPID_PUBLIC_KEY: "",
  },
});
