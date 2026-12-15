// What the Repo Domain needs of its engine, as one interface, so tests fake it with no namespace:
// one JSON code action against this repository's own packs, one DO subrequest to EngineDomain.
// The real port mints a pack grant scoped to the repository's own prefix (write only for `push`)
// and calls EngineDomainClient.code (ports.ts). merge/compute asks `mergeability`; MergePath will
// ask `merge`.
import type { CodeActions } from "@githost/engine/contract";

/**
 * An action's answer, or the engine's refusal as a value (422 a merge base too far, 404 an oid).
 * The engine has two failure channels, and MergePath and merge/compute treat them alike: a refusal
 * is a value the caller records and shows; a transient failure (the engine unreachable, a 5xx) is a
 * throw, which the queue retries. A throw records nothing, so a pull's facts stay empty
 * ("checking…") rather than guessed. Until EngineDomainClient lands, the Worker's port answers a 503
 * refusal (ports.ts), so no message holds the drain retrying a call that can't succeed.
 */
type EngineAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly message: string };

interface EnginePort {
  code<A extends keyof CodeActions>(
    action: A,
    params: CodeActions[A]["params"],
    purpose: "code" | "push",
  ): Promise<EngineAnswer<CodeActions[A]["answer"]>>;
}

export type { EngineAnswer as Answer, EnginePort as Port };
