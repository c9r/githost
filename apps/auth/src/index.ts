// The auth Worker (system-design.md): the Account Domain, and its service scope. The service
// scope's routes (routes.ts SERVICE_ROUTES and PUBLIC_ROUTES) come with their port; until then
// they answer 501.
import { AccountDomain } from "./account/account-domain.ts";

const NOT_PORTED = "githost-auth's service scope isn't ported yet\n";

export { AccountDomain };

export default {
  fetch(): Response {
    return new Response(NOT_PORTED, { status: 501 });
  },
};
