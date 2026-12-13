// Where a connector token is a credential: only inside a /mcp request (mcp/mcp.ts sets this scope
// around its work, naming the resource the request reached). Everywhere else, the API and git
// included, a `ghu_` token verifies as nothing, because the scope isn't set. The scope is an
// in-process marker, never a header, so no caller can claim it.

import { AsyncLocalStorage } from "node:async_hooks";

export interface ConnectorScope {
  /** /mcp's canonical URL: a token is accepted only for exactly this resource. */
  resource: string;
  /**
   * The connected app's name, from its own metadata document: set here when the request's token
   * verifies (auth/authorize.ts), for the `Via-Client:` trailer of what it commits (mcp/tools.ts).
   */
  client?: string | undefined;
  /** The connection's grant id, set with `client`: what a view's binding is bound to. */
  grant?: string | undefined;
}

const als = new AsyncLocalStorage<ConnectorScope>();

export const inConnectorScope = <T>(s: ConnectorScope, fn: () => T): T =>
  als.run(s, fn);

/** The scope this request runs in, if /mcp set one. */
export const connectorScope = (): ConnectorScope | undefined => als.getStore();
