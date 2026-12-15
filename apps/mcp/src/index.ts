// The mcp Worker (program design/mcp.md): githost's MCP endpoint on its own host. It exports what
// config/workers.ts says it defines (SessionDomain) and its WorkerEntrypoint as the default.
export { SessionDomain } from "./session/session-domain.ts";
export { McpService as default } from "./service.ts";
