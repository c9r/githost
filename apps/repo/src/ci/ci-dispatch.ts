// The ci aspect's dispatches: what Repo asks the engine's Runner to do (design/repo.md, ci). The
// wire shape is the runner's own (crates/runner reads it unchanged, the gateway's `Dispatch`), so
// the runner's port to the engine needs no translation.
import type * as Repo from "../repo/repo.ts";

/** A pull request's part of a dispatch, as the runner reads it (GitHub's `pull_request` context). */
interface DispatchPull {
  readonly number: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headRef: string;
  readonly action?: string | undefined;
  readonly fork?: boolean | undefined;
  readonly author?: string | undefined;
  readonly headRepo?: string | undefined;
  readonly title?: string | undefined;
}

/** A dispatch as the runner reads it: the gateway's wire `Dispatch`, field for field. */
interface DispatchWire {
  readonly dispatchId: string;
  /** `owner/name`, as it stands when sent. */
  readonly repo: string;
  readonly event: string;
  readonly sha: string;
  readonly ref: string;
  readonly before?: string | undefined;
  /** The login the run is for (`github.actor`), read when sent. */
  readonly actor: string;
  readonly pr?: DispatchPull | undefined;
  readonly inputs?:
    | { readonly [key: string]: string | number | boolean }
    | undefined;
  readonly workflow?: string | undefined;
  readonly rerun?:
    | { readonly runId: number; readonly jobs?: readonly string[] | undefined }
    | undefined;
  readonly vars?: { readonly [name: string]: string } | undefined;
  readonly headTitle?: string | undefined;
  readonly mergeGroup?:
    | { readonly baseRef: string; readonly baseSha: string }
    | undefined;
}

/** What a dispatch stores: the wire body without what's read at send (its id, repo and actor). */
type DispatchBody = Omit<DispatchWire, "dispatchId" | "repo" | "actor">;

interface DispatchRef {
  readonly dispatchId: string;
}

interface DispatchDef extends DispatchRef {
  /** The event that made it (`e<seq>`), or null for a person's (workflow_dispatch, a re-run). */
  readonly eventId: string | null;
  readonly body: DispatchBody;
  /** Who the run is for: null for one made for no one, which is never sent. */
  readonly actorId: Repo.AccountId | null;
}

type DispatchState = "pending" | "sent" | "refused" | "failed" | "cancelled";

interface DispatchVal extends DispatchDef {
  readonly state: DispatchState;
  readonly tries: number;
  readonly nextAt: Repo.Millis | null;
  readonly sentAt: Repo.Millis | null;
  readonly error: string | null;
  readonly createdAt: Repo.Millis;
}

/** The ci_dispatches row as SQL holds it. */
type DispatchRow = {
  readonly dispatchId: string;
  readonly eventId: string | null;
  readonly body: string;
  readonly actorId: number | null;
  readonly state: DispatchState;
  readonly tries: number;
  readonly nextAt: number | null;
  readonly sentAt: number | null;
  readonly error: string | null;
  readonly createdAt: number;
};

/** What the Runner said to a send: taken (202, or 409: it has it already), or try again later. */
type DispatchSent =
  | { readonly kind: "taken" }
  | { readonly kind: "retry"; readonly error: string };

export type {
  DispatchPull as Pull,
  DispatchWire as Wire,
  DispatchBody as Body,
  DispatchRef as Ref,
  DispatchDef as Def,
  DispatchVal as Val,
  DispatchState as State,
  DispatchRow as Row,
  DispatchSent as Sent,
};
