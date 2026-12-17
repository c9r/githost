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
          // githost's layer on Microsoft's devcontainer bases (the Dockerfile's `devcontainer` stage), for
          // a codespace whose devcontainer.json names one: built by CI's images.yml as each base moves,
          // and pinned from the registry at a deploy (config/resources.ts `base`).
          {
            name: "githost-agent",
            className: "ContainerDomain",
            key: "dc-base",
            dockerfile: "../../crates/githostd/Dockerfile",
            target: "devcontainer",
            base: "devcontainers/base",
            buildContext: "../..",
          },
          {
            name: "githost-agent",
            className: "ContainerDomain",
            key: "dc-typescript-node",
            dockerfile: "../../crates/githostd/Dockerfile",
            target: "devcontainer",
            base: "devcontainers/typescript-node",
            buildContext: "../..",
          },
          {
            name: "githost-agent",
            className: "ContainerDomain",
            key: "dc-python",
            dockerfile: "../../crates/githostd/Dockerfile",
            target: "devcontainer",
            base: "devcontainers/python",
            buildContext: "../..",
          },
          {
            name: "githost-agent",
            className: "ContainerDomain",
            key: "dc-rust",
            dockerfile: "../../crates/githostd/Dockerfile",
            target: "devcontainer",
            base: "devcontainers/rust",
            buildContext: "../..",
          },
          {
            name: "githost-agent",
            className: "ContainerDomain",
            key: "dc-go",
            dockerfile: "../../crates/githostd/Dockerfile",
            target: "devcontainer",
            base: "devcontainers/go",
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
        ]
      : [],
  crons: [
    {
      schedule: "17 * * * *",
      subrequests: 1,
      summary:
        "The instance's backup, a day apart (src/backup-domain.ts): hourly, one call to BackupDomain, which starts the backup Container when one is due (a day after a success, 3 h after a failure, at once after a deploy with none), so a new instance's first backup is within the hour.",
    },
  ],
  // RUNNER_SECRET: the runner's door, and its Container's environment (job-domain.ts).
  // CLAUDE_TOKEN: the operator's own Claude token, for CLAUDE_TOKEN_ACCOUNT's agents; optional.
  // CLAUDE_KEYS: what opens a Claude key someone gave, for one call at a time (agent-githost.ts).
  // CLAUDE_LOGIN: the owner's claude.ai sign-in (`.credentials.json`'s JSON), for CLAUDE_LOGIN_ACCOUNT's agents under
  // Remote Control (agent-login.ts); optional, and a new one re-seeds the kept sign-in.
  // KEYS_PRIVATE_KEYS: what opens a saved key, per request, and agents' stand-ins (agent-keys.ts); optional,
  // and without it no container gets a key.
  secrets: [
    "SERVICE_KEYS",
    "RUNNER_SECRET",
    "CLAUDE_KEYS",
    "CLAUDE_TOKEN",
    "CLAUDE_LOGIN",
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
    // The account whose opted-in agents may hold CLAUDE_LOGIN; auth's too.
    CLAUDE_LOGIN_ACCOUNT: "",
    // The half that seals a Claude key or sign-in, as auth's: the engine seals a sign-in before auth keeps it.
    CLAUDE_PUBLIC_KEYS: "",
    AGENT_MAX_MINUTES: "",
    CLAUDE_API: "https://api.anthropic.com",
  },
});
