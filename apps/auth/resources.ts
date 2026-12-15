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
} from "../../config/resources.ts";
import { CONSUMERS } from "./src/routes.ts";

/** The OAuth clients, id and secret alike, all required: a deploy without one is refused. */
const PROVIDERS: readonly string[] = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
];

/** A consumer's batch, as auth's route table bounds it (its subrequests are per message). */
const batch = (queue: string): number => {
  const c = CONSUMERS.find((q) => q.queue === queue);
  if (c === undefined) throw new Error("auth consumes no queue " + queue);
  return c.maxBatchSize;
};

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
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
      // Wakes are worth nothing late: no dead letters.
      consumer(
        mode,
        "githost-wake",
        batch("githost-wake"),
        batch("githost-wake"),
        3,
        undefined,
      ),
      consumer(
        mode,
        "githost-session-moved",
        batch("githost-session-moved"),
        batch("githost-session-moved"),
        10,
        DEAD,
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
    ...PROVIDERS,
    "ADMIN_CLAIM",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
  ],
  required: PROVIDERS,
  // A generic OIDC provider's issuer and the name its button says, and GitHub Enterprise Server's
  // (or the local mock's) origins: settings, not credentials. "" is unset.
  vars: {
    ...VERIFY_VARS,
    PUBLIC_ORIGIN: LOCAL_ORIGIN,
    AUTH_GITHUB_URL: "",
    AUTH_GITHUB_API_URL: "",
    AUTH_OIDC_ISSUER: "",
    AUTH_OIDC_NAME: "",
  },
});
