// The one piece of the Workers runtime's "cloudflare:workers" module that api.ts uses, declared
// for the root tsconfig (types: ["node"]); wrangler supplies the real module when it bundles api.ts.
declare module "cloudflare:workers" {
  export class WorkerEntrypoint<Env = unknown> {
    env: Env;
  }
}
