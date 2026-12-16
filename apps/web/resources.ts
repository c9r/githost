// The web Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
import {
  anonLimiter,
  rawLimiter,
  NONE,
  VERIFY_VARS,
  type ResourcesOf,
  LOCAL_ORIGIN,
} from "../../config/resources.ts";
import { webMaxSubrequests } from "./src/routes.ts";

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
  ratelimits: [anonLimiter(mode), rawLimiter(mode)],
  secrets: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  required: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  // Its route table's largest bound (src/routes.ts): a page's Budget.
  subrequests: webMaxSubrequests(),
  vars: {
    ...VERIFY_VARS,
    PUBLIC_ORIGIN: LOCAL_ORIGIN,
    VAPID_PUBLIC_KEY: "",
    KEYS_PAGES: mode === "production" ? "" : "on",
  },
});
