// Which requests a stopped agent may still make of repo, beside a GET: the routes its tables mark
// `whileStopped`. What opens claims for one passes this to lib's getAuthClaims, which refuses the rest.
import { whileStoppedOf } from "@githost/lib/route-table";
import { OBJECT_ROUTES, SERVICE_ROUTES } from "./routes.ts";

const whileStopped = whileStoppedOf([
  ...SERVICE_ROUTES,
  ...Object.values(OBJECT_ROUTES).flat(),
]);

export { whileStopped };
