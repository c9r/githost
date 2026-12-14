// The Inbox Domain's types (backend-types): its entity, Context and access shapes.
// program projects/platform/notebooks/inbox-domain.md.
import type {
  DurableObjectNamespace,
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import type { Env } from "../env";
import type { Claims } from "./inbox-auth";

/** The address of an Inbox: the account (person or agent) whose notifications it holds. */
interface InboxRef {
  readonly accountId: number;
}

/** What defines an Inbox: its account's login, in lowercase (logins compare without case). */
interface InboxDef extends InboxRef {
  readonly login: string;
}

/** An Inbox as stored. */
interface InboxVal extends InboxDef {
  readonly createdAt: number;
}

/**
 * An Inbox row as DO SQL returns it: the same columns as Val. The index signature is what
 * `SqlStorage.exec`'s type asks for; no field differs, so no conversion.
 */
type InboxRow = InboxVal & Record<string, SqlStorageValue>;

/**
 * A constructed Inbox's loaded state (backend-types): cached on the object after its first load.
 * `entity` is the only field that changes.
 */
interface InboxContext {
  readonly env: Env;
  readonly state: DurableObjectState<{}>;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  entity: InboxVal;
  /** The running queue message's abort, while one runs (backend-actor preemption). */
  activeStream: AbortController | undefined;
}

/** For operations inside the Domain: its context, and who asked (undefined: anonymous). */
interface InboxContextAccess {
  readonly context: InboxContext;
  readonly claims: Claims | undefined;
}

/** For callers outside the Domain: the namespace, and the seal to send (backend-client). */
interface InboxDomainAccess {
  readonly InboxDomain: DurableObjectNamespace;
  readonly token: string | undefined;
}

/** The name an Inbox's object is addressed by (carrier.md: "i" and the account's id). */
function inboxObjectName(ref: InboxRef): string {
  return "i" + String(ref.accountId);
}

export type {
  InboxRef as Ref,
  InboxDef as Def,
  InboxVal as Val,
  InboxRow as Row,
  InboxContext as Context,
  InboxContextAccess as ContextAccess,
  InboxDomainAccess as DomainAccess,
};
export { inboxObjectName as objectName };
