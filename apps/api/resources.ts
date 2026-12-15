// The api Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
import {
  NONE,
  SHED,
  VERIFY_VARS,
  type ResourcesOf,
} from "../../config/resources.ts";

export const resources: ResourcesOf = () => ({
  ...NONE,
  uses: [
    { owner: "repo", kind: "d1", binding: "directory" },
    { owner: "repo", kind: "d1", binding: "facts" },
  ],
  ratelimits: SHED,
  secrets: ["SERVICE_KEYS", "ACCEPTANCE_TOKEN"],
  vars: { ...VERIFY_VARS, PUBLIC_ORIGIN: "http://127.0.0.1:8787" },
});
