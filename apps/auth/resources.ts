// The auth Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's
// list"). It consumes what repo tells Account by queue (system-design.md): wakes, and the
// RunnerQueue's session moves.
import {
  DEAD,
  NONE,
  VERIFY_VARS,
  consumer,
  type ResourcesOf,
} from "../../config/resources.ts";
import { CONSUMERS } from "./src/routes.ts";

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
  secrets: [
    "PRINCIPAL_KEYS",
    "SERVICE_KEYS",
    "AUTH_SEAL_KEYS",
    "AUTH_GITHUB_CLIENT_SECRET",
    "AUTH_GOOGLE_CLIENT_SECRET",
    "AUTH_OIDC_CLIENT_SECRET",
    "ADMIN_CLAIM",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
  ],
  vars: { ...VERIFY_VARS, PUBLIC_ORIGIN: "http://127.0.0.1:8787" },
});
