// The router Worker, before its port: a placeholder its port owner replaces (system-design.md,
// "Who"). It exports what config/workers.ts says it defines, so its config builds and the
// binding check can read it, and it answers 503 to everything.

const NOT_PORTED = "githost-router isn't ported yet\n";

export default {
  fetch(): Response {
    return new Response(NOT_PORTED, { status: 503 });
  },
};
