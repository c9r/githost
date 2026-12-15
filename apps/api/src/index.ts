// The api Worker (program design/api.md): githost's public API on its own host. It defines no
// Durable Object (config/workers.ts), so its one export is its WorkerEntrypoint, as the default.
export { ApiService as default } from "./service.ts";
