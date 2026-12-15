// The hooks Worker's one binding (config/worker-config.ts): the Worker Loader, present unless the
// instance has hooks off. It holds nothing else, so hook code loaded beside it reaches nothing.
import type { WorkerLoader } from "@cloudflare/workers-types";

export interface HooksEnv {
  readonly HookLoader?: WorkerLoader | undefined;
}
