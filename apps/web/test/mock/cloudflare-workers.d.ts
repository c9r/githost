// The pieces of the Workers runtime's "cloudflare:workers" module that web's modules use, declared
// for the Node tests' tsconfig (types: ["node"]), which compiles api.ts when a test imports its
// types; the build supplies the real module when it bundles api.ts.
declare module "cloudflare:workers" {
  export class WorkerEntrypoint<Env = unknown> {
    env: Env;
  }
  /** The Worker's bindings (api.ts reads them when it calls the gateway). */
  export const env: import("../../src/cloudflare.ts").Env;
}
