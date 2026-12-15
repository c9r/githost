// The hooks Worker's one binding (config/worker-config.ts): the Worker Loader. It holds nothing
// else, so hook code loaded beside it reaches nothing.
import type { WorkerLoader } from "@cloudflare/workers-types";

export interface HooksEnv {
  readonly HookLoader: WorkerLoader;
}
