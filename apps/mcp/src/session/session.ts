// The session aspect's contract (program design/mcp.md, "SessionDomain"): one Durable Object per MCP
// session, named by the random id initialize returns in Mcp-Session-Id. It replaces the gateway's
// AUTH_SECRET-sealed id. A session never authenticates anything: every request still presents its
// bearer, and the session answers only a request whose seal names the principal that opened it.
import type {
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { PrincipalKind } from "@githost/lib/claims";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { Env } from "../cloudflare.ts";

/** A session's address: its id, 32 random bytes as base64url. */
interface SessionRef {
  readonly sessionId: string;
}

/** What a client says at initialize: its name (cut to MAX_CLIENT_NAME) and whether it draws views. */
interface SessionOpen {
  readonly clientName: string;
  readonly drawsViews: boolean;
}

/** What defines a session: the principal is the opening seal's subject, never the body's word. */
interface SessionDef extends SessionRef, SessionOpen {
  readonly principalId: number;
  readonly kind: PrincipalKind;
}

interface SessionVal extends SessionDef {
  readonly createdAt: number;
  readonly lastSeen: number;
}

/** The SQL row: draws_views as 0 or 1. */
type SessionRow = {
  readonly sessionId: string;
  readonly principalId: number;
  readonly kind: PrincipalKind;
  readonly clientName: string;
  readonly drawsViews: number;
  readonly createdAt: number;
  readonly lastSeen: number;
};

function fromSessionRow(row: SessionRow): SessionVal {
  return { ...row, drawsViews: row.drawsViews !== 0 };
}

/** What a view's binding is for: deciding one decision, or marking a list seen. Open: a new use is added. */
type BindingUse = "view-decide" | "view-mark-seen";

interface BindingRef extends SessionRef {
  /** The binding's id, which the view is given: 1 to 64 of [A-Za-z0-9_-]. */
  readonly bindingId: string;
}

/** `PUT /bindings/:bindingId`'s body. */
interface BindingPut {
  readonly use: BindingUse;
  /** The binding's own JSON text (at most MAX_BINDING_PAYLOAD bytes): what the view may act on. */
  readonly payload: string;
  readonly expiresAt: number;
}

interface BindingVal extends BindingRef, BindingPut {
  readonly createdAt: number;
}

/** The Domain's loaded state (backend-types): its one session row, cached on the instance. */
interface SessionContext {
  readonly env: Env;
  readonly state: DurableObjectState;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  entity: SessionVal;
}

/** What a client needs to call a session (backend-client): the namespace, and mcp's service claim. */
interface SessionDomainAccess {
  readonly SessionDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
}

/** A session id's form: 32 random bytes as base64url. Anything else names no session. */
const SESSION_ID = /^[A-Za-z0-9_-]{43}$/;
const BINDING_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A client's name, cut to this many characters (as the gateway's sealed id did). */
const MAX_CLIENT_NAME = 100;
const MAX_BINDING_PAYLOAD = 4096;
/** How long a session lives unused: the connector's tokens last as long (design/mcp.md). */
const SESSION_IDLE_MS = 30 * 86_400_000;
/** lastSeen is written at most this often, so a burst of requests writes once. */
const SEEN_WRITE_MS = 60_000;
/** Expired bindings the alarm deletes in one turn; it comes back for the rest. */
const BINDING_SWEEP = 100;

function isSessionId(id: string): boolean {
  return SESSION_ID.test(id);
}

/** A new session id: 32 random bytes as base64url. */
function newSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export type {
  SessionRef as Ref,
  SessionOpen as Open,
  SessionDef as Def,
  SessionVal as Val,
  SessionRow as Row,
  SessionContext as Context,
  SessionDomainAccess as DomainAccess,
  BindingUse,
  BindingRef,
  BindingPut,
  BindingVal,
};
export {
  fromSessionRow as fromRow,
  isSessionId,
  newSessionId,
  BINDING_ID,
  BINDING_SWEEP,
  MAX_BINDING_PAYLOAD,
  MAX_CLIENT_NAME,
  SEEN_WRITE_MS,
  SESSION_IDLE_MS,
};
