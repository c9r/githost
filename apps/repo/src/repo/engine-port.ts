// What the Repo Domain needs of its engine, as one interface, so tests fake it with no namespace:
// one JSON code action against this repository's own packs, one DO subrequest to EngineDomain; and
// collection's list and delete, one EngineService subrequest each; a server-side pack's put; and a
// pack job's start, one EngineDomain subrequest; and a CI log's range, and expired CI logs' delete,
// one EngineService subrequest each.
// The caller mints the pack grant from the Domain's own packs (the code aspect's codeGrant), and the
// real port calls EngineDomainClient.code with it (ports.ts). merge/compute asks `mergeability`;
// the /code path every read action; MergePath `mergeability` and `merge`, under a push grant.
import type {
  AdoptRequest,
  AdoptResult,
  CodeAction,
  CodeGranted,
  Granted,
  JobAccepted,
  JobRequest,
  ListPage,
  ReceiveAnswer,
  ReceiveHead,
  LogRange,
  ReviveRequest,
  ReviveResult,
  SearchCodeRequest,
  SearchCodeResult,
} from "@githost/engine/contract";

/**
 * An action's answer, or the engine's refusal as a value (422 a merge base too far, 404 an oid).
 * The engine has two failure channels, and MergePath and merge/compute treat them alike: a refusal
 * is a value the caller records and shows; a transient failure (the engine unreachable, a 5xx) is a
 * throw, which the queue retries. A throw records nothing, so a pull's facts stay empty
 * ("checking…") rather than guessed. A refusal is a 4xx; a 5xx, or no answer, is the throw.
 */
type EngineAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly message: string;
      /** The engine's whole `{error, …}` (a timeout's cap and counts), which /code passes on. */
      readonly detail?: Readonly<Record<string, unknown>> | undefined;
    };

interface EnginePort {
  /**
   * One JSON action under `granted`, with the engine's own params (refs already resolved to oids)
   * and its own answer, `T` (as the gateway's codeJson read it: the engine's JSON, unchecked).
   */
  code<T>(
    granted: CodeGranted,
    action: CodeAction,
    params: EngineParams,
  ): Promise<EngineAnswer<T>>;
  /**
   * A push with no objects of its own, checked as git's is (EngineDomain receive-pack with an empty
   * pack): a ref moved to a commit stored already. One subrequest.
   */
  receiveNothing(head: ReceiveHead): Promise<ReceiveAnswer>;
  /**
   * One page of the packs stored under `repo` (its storage key), of its code search segments
   * (`area` "search", keys whole), or of its flights' parts (`area` "flights", keys whole), for
   * collection: EngineService list, under a job grant that writes only that prefix. One subrequest.
   */
  listPacks(
    repo: string,
    cursor: string | null,
    area?: "search" | "flights",
  ): Promise<ListPage>;
  /**
   * Delete `keys` (≤ 1,000, each a pack under `repo`'s prefix, or a segment under
   * `search/<repo>/`): EngineService delete. One subrequest.
   */
  deletePacks(repo: string, keys: readonly string[]): Promise<number>;
  /**
   * Store a pack the Domain built itself (a server-side commit's) at `key`, and its `index` beside
   * it, under a push grant (codeGrant(context, forId, "push")), which writes only this repository's
   * prefix: EngineService put, so R2 has one writer for packs. A key already stored is a 409
   * HttpError. One subrequest.
   */
  putPack(
    granted: Granted,
    key: string,
    pack: Uint8Array,
    index: Uint8Array,
  ): Promise<void>;
  /**
   * Store a reclaim job's roots at `key` (`<repo>/<id>.roots`, engine.ts Job), `bytes` long, under
   * the job's grant, streamed as `roots` produces them: EngineService put. One subrequest.
   */
  putRoots(
    granted: Granted,
    key: string,
    roots: ReadableStream<Uint8Array>,
    bytes: number,
  ): Promise<void>;
  /**
   * Start a Container job (a repack) under a job grant: EngineDomain POST /jobs, answered once the
   * engine accepts it (202); its end comes back as a PackJobReport on githost-pack-jobs. A refusal
   * or no answer is a throw. One subrequest.
   */
  startJob(req: JobRequest): Promise<JobAccepted>;
  /**
   * Lift the tombstones of packs put back (the update's guard): EngineDomain POST /revive, under a
   * job grant. → which keys the engine lifted; an engine from before it answers none (or 404, the
   * throw). One subrequest.
   */
  revive(req: ReviveRequest): Promise<ReviveResult>;
  /**
   * What `req.head` reaches in another repository of the network and this one's `have` doesn't,
   * stored as one pack at `req.key`, under a push grant whose scope reads the source's packs
   * (EngineDomain POST /adopt, forks.rs adopt). A refusal or no answer is a throw. One subrequest.
   */
  adopt(req: AdoptRequest): Promise<AdoptResult>;
  /**
   * A page of code search over this repository's own index segments, under a code grant:
   * EngineDomain /search/query. A query the engine can't read is an HttpError 422. One subrequest.
   */
  searchCode(req: SearchCodeRequest): Promise<SearchCodeResult>;
  /**
   * At most `length` bytes of the CI log at `key` from byte `from`, under a `log` grant naming that
   * key (ci-logs-ops.ts), and the log's whole size: EngineService /logs/range. A log not stored is
   * a 404 HttpError, a `from` past its end a 416. One subrequest.
   */
  logRange(
    granted: Granted,
    key: string,
    from: number,
    length: number,
  ): Promise<LogRange>;
  /**
   * A running job's live log parts at `keys` (1 to 6), under a `log` grant naming exactly them
   * (ci-logs-ops.ts liveLog): EngineService /logs/parts, one R2 get each inside the engine. Each
   * part's text in order, "" for one not stored. One subrequest.
   */
  logParts(granted: Granted, keys: readonly string[]): Promise<string[]>;
  /**
   * Delete expired CI logs, live log parts and logs ZIPs, `keys` (1 to 1000), under a `log` grant that writes this
   * repository and names exactly them (ci-retention-ops.ts): EngineService /logs/delete, one batched
   * R2 delete. A key already gone is no error. One subrequest.
   */
  deleteLogs(granted: Granted, keys: readonly string[]): Promise<number>;
}

/**
 * An action's parameters as the engine takes them (crates/engine/src/code.rs): commits by oid, and
 * what the Repo DO fills in (tips, the default branch). The surfaces' are CodeActions' params.
 */
type EngineParams = Readonly<Record<string, unknown>>;

export type {
  EngineAnswer as Answer,
  EngineParams as Params,
  EnginePort as Port,
};
