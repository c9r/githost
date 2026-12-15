// The engine Worker's resources (config/resources.ts; system-design.md): the Containers, their
// egress, and R2, which it declares (packs, archives, CI logs and artifacts). It holds nothing
// else, and calls nothing in the platform: its pack-job reports go to repo by queue.
import {
  NONE,
  STREAM_CPU_MS,
  VERIFY_VARS,
  type ResourcesOf,
} from "../../config/resources.ts";
import { engineMaxSubrequests } from "./src/routes.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  r2: [{ binding: "packs", name: "githost-packs" }],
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
            dockerfile: "../../crates/engine/Dockerfile",
            buildContext: "../..",
          },
          {
            name: "githost-runner",
            className: "RunnerDomain",
            key: "runner",
            dockerfile: "../../crates/runner/Dockerfile",
            buildContext: "../..",
          },
        ]
      : [],
  secrets: ["SERVICE_KEYS"],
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
  },
});
