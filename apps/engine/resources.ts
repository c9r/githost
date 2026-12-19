// The engine Worker's resources (config/resources.ts; system-design.md): the Containers, their
// egress, and R2, which it declares (packs, archives, CI logs and artifacts). It holds nothing
// else, and calls nothing in the platform: its pack-job reports go to repo by queue.
import {
  LOCAL_ORIGIN,
  NONE,
  STREAM_CPU_MS,
  VERIFY_VARS,
  type ResourcesOf,
} from "../../config/resources.ts";
import { engineMaxSubrequests } from "./src/routes.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  r2: [
    { binding: "packs", name: "githost-packs" },
    { binding: "folders", name: "githost-folders" },
    // The instance's scheduled backups (src/backup-egress.ts): written only by the backup Container,
    // through BackupEgress; its layout is scripts/backup-upload.ts's, which a deploy's check reads.
    // The account's, not the instance's (scripts/selfhost/backup-check.ts BACKUP_BUCKET, which a deploy
    // reads): named as it is, and never removed with the instance.
    { binding: "backups", name: "githost-backups", account: true },
  ],
  queues: {
    producers: [{ binding: "PackJobQueue", queue: "githost-pack-jobs" }],
    consumers: [],
  },
  // Locally the native engine and runner stand in (ENGINE_URL, RUNNER_URL).
  containers:
    mode === "production"
      ? [
          {
            name: "githost-engine",
            className: "EngineDomain",
            key: "engine",
            logs: true,
            dockerfile: "../../crates/engine/Dockerfile",
            buildContext: "../..",
          },
          {
            // The readers (engine-reader.ts): the engine's image, a pool of `reader-<i>`, as many as
            // repo's ENGINE_READERS names.
            name: "githost-engine-reader",
            className: "EngineReader",
            key: "engine",
            logs: true,
            dockerfile: "../../crates/engine/Dockerfile",
            buildContext: "../..",
          },
          {
            // Retired (runner-domain.ts): kept, as it was, for the one release that ends it.
            name: "githost-runner",
            className: "RunnerDomain",
            key: "runner",
            dockerfile: "../../crates/runner/Dockerfile",
            buildContext: "../..",
          },
          {
            // One for each CI job (job-domain.ts).
            name: "githost-job",
            className: "JobDomain",
            key: "runner",
            dockerfile: "../../crates/runner/Dockerfile",
            buildContext: "../..",
          },
          {
            name: "githost-agent",
            className: "ContainerDomain",
            key: "agent",
            dockerfile: "../../crates/githostd/Dockerfile",
            buildContext: "../..",
          },
          {
            // An agent started with image "web" (lib's agent-image.ts): the same, and WebKit.
            name: "githost-agent",
            className: "ContainerDomain",
            key: "agent-web",
            dockerfile: "../../crates/githostd/Dockerfile",
            target: "web",
            buildContext: "../..",
          },
          {
            // The instance's scheduled backup (backup-domain.ts): node and the backup script.
            name: "githost-backup",
            className: "BackupDomain",
            key: "backup",
            dockerfile: "../../scripts/backup.Dockerfile",
            buildContext: "../..",
          },
          {
            // A site administrator's restore of the instance (restore-domain.ts): the backup's image,
            // started on scripts/restore-run.ts (restore-start.ts).
            name: "githost-restore",
            className: "RestoreDomain",
            key: "backup",
            dockerfile: "../../scripts/backup.Dockerfile",
            buildContext: "../..",
          },
        ]
      : [],
  crons: [
    {
      schedule: "17 * * * *",
      subrequests: 1,
      summary:
        "The instance's backup, 6 hours apart (src/backup-domain.ts): hourly, one call to BackupDomain, which starts the backup Container when one is due (6 h after a success, 2 h after a failure, at once after a deploy with none), so a new instance's first backup is within the hour.",
    },
  ],
  // RUNNER_SECRET: the runner's door, and its Container's environment (job-domain.ts).
  // CLAUDE_TOKEN: the operator's own Claude token, for CLAUDE_TOKEN_ACCOUNT's agents; optional.
  // CLAUDE_KEYS: what opens a Claude key someone gave, for one call at a time (agent-githost.ts).
  // KEYS_PRIVATE_KEYS: what opens a saved key, per request, and agents' stand-ins (agent-keys.ts), and a codespace
  // secret: the owner's Claude credential per call (agent-githost.ts) and a person's Remote Control login
  // (agent-login.ts); optional, and without it no container gets a key.
  secrets: [
    "SERVICE_KEYS",
    "RUNNER_SECRET",
    "CLAUDE_KEYS",
    "CLAUDE_TOKEN",
    "KEYS_PRIVATE_KEYS",
  ],
  required: ["SERVICE_KEYS", "RUNNER_SECRET", "CLAUDE_KEYS"],
  // Its route table's largest bound (src/routes.ts): EngineDomain's archive, by the Container's start.
  subrequests: engineMaxSubrequests(),
  // EngineService's concat hashes a streamed fetch's bytes as they pass.
  cpuMs: STREAM_CPU_MS,
  vars: {
    ...VERIFY_VARS,
    ENGINE_URL:
      mode === "production" ? "http://engine" : "http://127.0.0.1:8788",
    ENGINE_IDLE_MS: "",
    ENGINE_CLASS_OBJECTS: "",
    ENGINE_CLASS_BYTES: "",
    RUNNER_URL: "",
    // The origin serving /api/runner: an instance sets its own public origin, as api's PUBLIC_ORIGIN.
    RUNNER_GATEWAY: LOCAL_ORIGIN,
    CLAUDE_TOKEN_ACCOUNT: "",
    // KEYS_PRIVATE_KEYS's public half, as repo's: the engine seals a refreshed Remote Control login back into its
    // person's codespace secret (agent-login.ts).
    KEYS_PUBLIC_KEYS: "",
    AGENT_MAX_MINUTES: "",
    CLAUDE_API: "https://api.anthropic.com",
  },
});
