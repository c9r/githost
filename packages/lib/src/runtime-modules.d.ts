// The Workers runtime's built-in modules that githost imports, the one copy every Worker compiles
// with: `cloudflare:workers` (DurableObject, WorkerEntrypoint, env and the rest). The runtime
// provides it by name, and @cloudflare/workers-types declares it only in its ambient form, so it is
// declared here from the package's module exports, as runtime.d.ts does the globals. Only the
// modules githost imports are here (apps/gateway's copy declared this one alone): a new one is
// added when code first imports it, typed the same way. `cloudflare:test` is the vitest plugin's
// own (vitest-globals.d.ts).
//
// This file has no top-level import, which is what makes these declarations of modules rather than
// augmentations. A Worker adopts it with `"types": ["@githost/lib/runtime",
// "@githost/lib/runtime-modules"]`, in place of including apps/gateway's runtime-modules.d.ts.
declare module "cloudflare:workers" {
  import { CloudflareWorkersModule } from "@cloudflare/workers-types";
  export = CloudflareWorkersModule;
}
// Node's AsyncLocalStorage, as workerd provides it under nodejs_compat: what the row meter carries an
// invocation's count in (row-meter-part.ts). Only what githost uses.
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    getStore(): T | undefined;
    run<R>(store: T, callback: () => R): R;
  }
}
