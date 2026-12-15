// The web Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
import {
  ANON_LIMITER,
  NONE,
  VERIFY_VARS,
  type ResourcesOf,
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
  ratelimits: [ANON_LIMITER],
  secrets: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  vars: {
    ...VERIFY_VARS,
    PUBLIC_ORIGIN: "http://127.0.0.1:8787",
    VAPID_PUBLIC_KEY: "",
  },
});
