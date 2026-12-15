// The repo Worker, before its port: a placeholder its port owner replaces (system-design.md,
// "Who"). It exports what config/workers.ts says it defines, so its config builds and the
// binding check can read it, and it answers 503 to everything.
import { DurableObject } from "cloudflare:workers";

const NOT_PORTED = "githost-repo isn't ported yet\n";

export class RepoDomain extends DurableObject {
  override fetch(): Response {
    return new Response(NOT_PORTED, { status: 503 });
  }
}

export class TenantDomain extends DurableObject {
  override fetch(): Response {
    return new Response(NOT_PORTED, { status: 503 });
  }
}

export class InboxDomain extends DurableObject {
  override fetch(): Response {
    return new Response(NOT_PORTED, { status: 503 });
  }
}

export class RunnerQueueDomain extends DurableObject {
  override fetch(): Response {
    return new Response(NOT_PORTED, { status: 503 });
  }
}

export default {
  fetch(): Response {
    return new Response(NOT_PORTED, { status: 503 });
  },
};
