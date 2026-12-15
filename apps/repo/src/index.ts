// The repo Worker, before its port: a placeholder its port owner replaces (system-design.md,
// "Who"). It exports what config/workers.ts says it defines, so its config builds and the
// binding check can read it, and it answers 503 to everything.
const NOT_PORTED = "githost-repo isn't ported yet\n";

export { RepoDomain } from "./repo/repo-domain.ts";
export { TenantDomain } from "./tenant/tenant-domain.ts";
export { RunnerQueueDomain } from "./runner-queue/runner-queue-domain.ts";
export { InboxDomain } from "./inbox/inbox-domain.ts";

export default {
  fetch(): Response {
    return new Response(NOT_PORTED, { status: 503 });
  },
};
