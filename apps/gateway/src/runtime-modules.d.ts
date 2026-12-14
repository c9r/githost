// The Workers runtime's built-in modules that githost imports (`cloudflare:workers`: DurableObject,
// WorkerEntrypoint, env). The runtime provides them by name, and @cloudflare/workers-types declares
// them only ambiently, so each is declared here from the package's module exports. This file has no
// top-level import, which is what makes these declarations of modules rather than augmentations.
declare module "cloudflare:workers" {
  import { CloudflareWorkersModule } from "@cloudflare/workers-types";
  export = CloudflareWorkersModule;
}
