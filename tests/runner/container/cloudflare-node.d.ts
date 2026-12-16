// What stand-in-worker.ts uses of the Workers runtime: the root's types are Node's, without Cloudflare's.
declare module "cloudflare:node" {
  export function httpServerHandler(of: { readonly port: number }): object;
}
