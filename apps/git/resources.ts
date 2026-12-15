// The git Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's list").
// It sheds nothing itself: githost.ai's router sheds in front of it.
import { NONE, VERIFY_VARS, type ResourcesOf } from "../../config/resources.ts";

export const resources: ResourcesOf = () => ({
  ...NONE,
  secrets: ["SERVICE_KEYS"],
  vars: { ...VERIFY_VARS, PUBLIC_ORIGIN: "http://127.0.0.1:8787" },
});
