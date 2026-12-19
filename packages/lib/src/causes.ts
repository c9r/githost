// Why an agent can't act, or why its session isn't working: one table of causes. Each cause is a row,
// and what it implies is a property of that row, so no reader keeps a list of its own: auth's endings
// (apps/auth/src/session/ending.ts), the pages, REST and MCP read the cause by its name, and the audit
// log's `AuditWhy` takes the rows marked audited.
//
// The names are githost's, never a vendor's: a runner maps its harness's own signals at its edge. A
// cause names what happened, not who made the software it happened in.

/** GitHub's run conclusion a cause ends a run with; null while it only waits (a status, not an end). */
type CauseConclusion = "cancelled" | "failure" | null;

/** The one act a person sees beside the reason. */
type CauseNext = "restart" | "fund" | "wait" | "none";

interface CauseRow {
  /** Someone asked for it (a stop, a retire, a renewal): it's never folded with others, and has no fix. */
  readonly asked: boolean;
  /** The act beside it when githost isn't waking it itself; "wait" is the waking case's, set by the reader. */
  readonly next: Exclude<CauseNext, "wait">;
  /** The conclusion of a run it ends. */
  readonly conclusion: CauseConclusion;
  /** It's a reason the audit log records an authority change for (`AuditWhy`). */
  readonly audited: boolean;
}

const asked: CauseRow = {
  asked: true,
  next: "none",
  conclusion: "cancelled",
  audited: false,
};
const failed: CauseRow = {
  asked: false,
  next: "restart",
  conclusion: "failure",
  audited: false,
};
const waits: CauseRow = {
  asked: false,
  next: "restart",
  conclusion: null,
  audited: false,
};

/** The causes, each with its properties. A new cause is a row here, and nowhere else. */
const CAUSE_TABLE = {
  /** Stopped by someone: its session, or the agent and so its session. */
  stopped: asked,
  /** Stopped, but its machine never confirmed the stop. */
  "stop-unconfirmed": asked,
  /** The agent was retired. */
  retired: { ...asked, audited: true },
  /** Its access was revoked. */
  revoked: asked,
  /** Its person closed it on their own machine: nothing went wrong, and nobody stopped the agent. */
  closed: asked,
  /** Ended for a fresh session in its place. */
  renewed: asked,
  /** The budget it draws on is spent: it waits for funds, and funding it goes on where it stopped. */
  budget: { ...waits, next: "fund", audited: true },
  /** Its provider's usage or rate limit: asleep until it resets (`until`). */
  limit: waits,
  /** Its machine stopped answering, or lost its session (a replaced machine). */
  "machine-lost": failed,
  /**
   * Its machine stopped in the middle of its turn; its session is kept, asleep, and githost wakes it to
   * carry on, until it's stopped three times in a row.
   */
  "machine-stopped": waits,
  /** It couldn't fetch a repository it works from. */
  "fetch-failed": failed,
  /** Its role's guide couldn't be read. */
  "role-unread": failed,
  /** No machine was free to run it. */
  "no-machine": failed,
  /** Its owner's machine minutes are used up. */
  "machine-minutes": failed,
  /** No machine ever took its start. */
  "never-taken": failed,
  /** Its machine has no working credential for its model provider. */
  credential: failed,
  /** Its machine's disk is full. */
  "disk-full": failed,
  /** Its saved memory couldn't be restored or saved. */
  "memory-failed": failed,
  /** Its provider refused its last turn for good. */
  "turn-refused": waits,
  /** Its provider failed, its own retries included: nobody's doing here, and its next message wakes it. */
  "provider-away": waits,
  /** The program that runs it stopped without being asked to; its session is kept, asleep. */
  "harness-failed": waits,
  /** Its machine refused to wake it, for a reason none of the above names. */
  "wake-refused": failed,
  /** Its start failed, for a reason none of the above names. */
  "start-failed": failed,
  /** It ended on its machine, unasked, for a reason none of the above names. */
  ended: failed,
} as const satisfies Record<string, CauseRow>;

type Cause = keyof typeof CAUSE_TABLE;

/** The causes the audit log records an authority change for: `AuditWhy`'s share of this table. */
type AuditedCause = {
  [C in Cause]: (typeof CAUSE_TABLE)[C]["audited"] extends true ? C : never;
}[Cause];

const CAUSES = Object.keys(CAUSE_TABLE) as readonly Cause[];

const isCause = (v: unknown): v is Cause =>
  typeof v === "string" && Object.hasOwn(CAUSE_TABLE, v);

/** A cause's row. */
const causeRow = (cause: Cause): CauseRow => CAUSE_TABLE[cause];

export type { AuditedCause, Cause, CauseConclusion, CauseNext, CauseRow };
export { CAUSES, causeRow, isCause };
