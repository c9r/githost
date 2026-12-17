// The auth Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's
// list"). It consumes what repo tells Account by queue (system-design.md): wakes, and the
// RunnerQueue's session moves.
import {
  anonLimiter,
  credentialLimiter,
  DEAD,
  NONE,
  VERIFY_VARS,
  consumer,
  type ResourcesOf,
  LOCAL_ORIGIN,
  type SecretChoice,
} from "../../config/resources.ts";
import { PROVIDERS, PROVIDER_SECRETS } from "./src/signin/providers.ts";
import { CONSUMERS, maxSubrequests } from "./src/routes.ts";

/**
 * Sign-in's providers, each on when its client id and secret, both secrets, are set (lead,
 * 2026-12-14): the pairs auth reads them from (providers.ts). A deploy needs at least one, and
 * never half of one.
 */
const SIGN_IN: SecretChoice = {
  purpose: "sign-in",
  sets: PROVIDERS.map((name) => ({
    name,
    secrets: [PROVIDER_SECRETS[name].id, PROVIDER_SECRETS[name].secret],
  })),
};

/** A consumer as auth's route table bounds it: its batch, and each message's subrequests. */
const table = (
  queue: string,
): {
  readonly maxBatchSize: number;
  readonly subrequestsPerMessage: number;
} => {
  const c = CONSUMERS.find((q) => q.queue === queue);
  if (c === undefined) throw new Error("auth consumes no queue " + queue);
  return c;
};
const batch = (queue: string): number => table(queue).maxBatchSize;
const perMessage = (queue: string): number =>
  table(queue).subrequestsPerMessage;

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  crons: [
    {
      schedule: "* * * * *",
      subrequests: 3,
      summary:
        "The sweep of abandoned joins (src/signin/signin-sweep.ts): frees logins claimed by joins that never finished, a day on, a batch a minute; and a page of expired device grants (src/device/device-d1.ts, 1).",
    },
  ],
  d1: [
    {
      binding: "signin",
      name: "githost-signin",
      id: mode === "production" ? undefined : "local-signin",
      migrationsDir: "migrations/d1-signin",
    },
  ],
  r2: [{ binding: "transcripts", name: "githost-transcripts" }],
  uses: [{ owner: "repo", kind: "d1", binding: "directory" }],
  queues: {
    producers: [],
    consumers: [
      // A failed wake is retried after 2, 10, then 30 s (src/session/session-queue.ts), then
      // dead-lettered to githost-dead, which logs it; notify's producer re-wakes while nothing takes.
      consumer(
        mode,
        "githost-wake",
        batch("githost-wake"),
        batch("githost-wake"),
        3,
        DEAD,
        perMessage("githost-wake"),
      ),
      consumer(
        mode,
        "githost-session-moved",
        batch("githost-session-moved"),
        batch("githost-session-moved"),
        10,
        DEAD,
        perMessage("githost-session-moved"),
      ),
      // A member's leaving: retried as the others are; a lost one would leave their tokens live.
      consumer(
        mode,
        "githost-member-left",
        batch("githost-member-left"),
        batch("githost-member-left"),
        10,
        DEAD,
        perMessage("githost-member-left"),
      ),
      // A mod's start: retried as the others are, since its answer is kept by key; a lost one is a
      // hook run that never hears, and dead-lettered past the limit.
      consumer(
        mode,
        "githost-mod-start",
        batch("githost-mod-start"),
        batch("githost-mod-start"),
        10,
        DEAD,
        perMessage("githost-mod-start"),
      ),
      // githost tokens a refused push held: retried as the others are, and dead-lettered past the
      // limit, where githost-dead logs it for an operator; a lost one is a live token someone handled.
      consumer(
        mode,
        "githost-credential-leaked",
        batch("githost-credential-leaked"),
        batch("githost-credential-leaked"),
        10,
        DEAD,
        perMessage("githost-credential-leaked"),
      ),
      // A payer's plan limit crossed: retried as the others are; a lost one is a warning never given.
      consumer(
        mode,
        "githost-usage-notice",
        batch("githost-usage-notice"),
        batch("githost-usage-notice"),
        10,
        DEAD,
        perMessage("githost-usage-notice"),
      ),
    ],
  },
  // Its apex paths are public (config/workers.ts), so it sheds for itself, as every public Worker
  // does: each presented credential, and every unverified one by IP.
  ratelimits: [anonLimiter(mode), credentialLimiter(mode)],
  // An OAuth client is all secret, its id included, kept per environment (lead, 2026-12-14).
  secrets: [
    "PRINCIPAL_KEYS",
    "SERVICE_KEYS",
    "AUTH_SEAL_KEYS",
    ...SIGN_IN.sets.flatMap((set) => set.secrets),
    "ADMIN_CLAIM",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
  ],
  required: ["PRINCIPAL_KEYS", "SERVICE_KEYS", "AUTH_SEAL_KEYS"],
  choices: [SIGN_IN],
  // Its route and consumer table's largest bound (src/routes.ts).
  subrequests: maxSubrequests(),
  // A generic OIDC provider's issuer and the name its button says, and GitHub Enterprise Server's
  // (or the local mock's) origins: settings, not credentials. "" is unset.
  vars: {
    ...VERIFY_VARS,
    PUBLIC_ORIGIN: LOCAL_ORIGIN,
    // What a person's Claude key is sealed to, the engine's public half (config/keys.ts).
    CLAUDE_PUBLIC_KEYS: "",
    // "on" runs agents in githost's containers (claude.ts): on unless the operator turns it off.
    AGENT_CONTAINERS: "on",
    // Where a key is checked as it's given; a test instance's stand-in takes only made-up keys.
    CLAUDE_API: "https://api.anthropic.com",
    // The operator's own account, when its agents run on the engine's CLAUDE_TOKEN; the engine's too.
    CLAUDE_TOKEN_ACCOUNT: "",
    // The account whose opted-in agents may hold the engine's CLAUDE_LOGIN under Remote Control; the engine's too.
    CLAUDE_LOGIN_ACCOUNT: "",
    // The person whose claude.ai login CLAUDE_LOGIN is: the only one who may turn an agent's Remote Control on.
    // mcp's origin: connector tokens are for exactly `<MCP_ORIGIN>/mcp`, the resource mcp serves.
    // In an instance it is mcp's host, set for auth and mcp alike (config/worker-config.ts).
    MCP_ORIGIN: LOCAL_ORIGIN,
    AUTH_GITHUB_URL: "",
    AUTH_GITHUB_API_URL: "",
    AUTH_OIDC_ISSUER: "",
    AUTH_OIDC_NAME: "",
    // The operator's plans (src/plan/plan-config.ts): off unless set.
    PLANS: "",
    // Stripe's API origin ("" is api.stripe.com) and a portal configuration ("" the default).
    STRIPE_API_BASE: "",
    STRIPE_PORTAL_CONFIGURATION: "",
  },
});
