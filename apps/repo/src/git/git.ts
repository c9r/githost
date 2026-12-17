// The git aspect: what RepoDomain answers git's calls with (packs.ts's contract), and the refusal
// git renders. Every route here takes S(git, fetch) or S(git, push) and nothing else.
import type * as Acts from "../acts/acts.ts";
import type { Accept, OpenedClaims } from "@githost/lib/claims";
import type * as Repo from "../repo/repo.ts";
import type * as Refs from "../refs/refs.ts";
import { HttpError } from "@githost/lib/http-error";
import type {
  ConcatRequest,
  FlightPlan,
  GrantScope,
  PathsOutside,
  ProtectCheck,
  ReceiveHead as EngineReceiveHead,
  TailRequest,
  TipInfo,
  TokensFound,
  UploadPackHead,
} from "@githost/engine/contract";
import type {
  Command,
  FetchLine,
  ReceiveLine,
  Refused,
} from "../packs/packs.ts";
import type { PathScope } from "../repo/path-gate.ts";
import type * as PushHooks from "../pushhooks/pushhooks.ts";

/** A fetch, a clone or an upload-pack advertisement. */
const GIT_FETCH: Accept = { iss: ["git"], purpose: "fetch" };
/** A push, or its advertisement. */
const GIT_PUSH: Accept = { iss: ["git"], purpose: "push" };

/** The capabilities repo decides for every repository: git adds its own. */
const RECEIVE_CAPABILITIES: readonly string[] = ["atomic", "push-options"];

/** The stream line of a fetch served from stored packs. */
type StreamLine = Extract<FetchLine, { stream: unknown }>;

/**
 * RepoDomain's answer to `POST /git/fetch` (RepoService's to carry out; bytes never pass through
 * the Domain): a refusal; git's own error (a deepen-not that names no ref); the stored packs to
 * stream, whose `concat` is null when this round only negotiates; or the engine's call.
 */
type FetchPlan =
  | Refused
  | { error: string }
  | (StreamLine & {
      concat: ConcatRequest | null;
      /** The concatenated pack's length (12 + Σ(size − 32) + 20), with `concat`. */
      bytes?: number;
      /**
       * A clone's tail beyond the cover `concat` streams (cover-ops.ts `tail`): fetched from the
       * engine first, its entries spliced after the cover's and `bytes` grown by them. `fallback`
       * when it can't be had (too large, the engine busy or failed): the engine's pack for the clone.
       */
      tail?: { request: TailRequest; fallback: EngineCall };
    })
  | EngineCall;

/** The engine's build of a fetch's pack. */
type EngineCall = {
  engine: UploadPackHead;
  /**
   * The flight's follow grant and its scope, where the build may go to R2 for a reader nothing
   * is judged for: the follow's opens use it, for FOLLOW_CAP_MS, where `engine`'s lasts 10 minutes.
   */
  follow?: { grant: string; scope: GrantScope };
  /**
   * Which reader builds it (git/readers.ts): the fork network's id when the repository is in
   * one, so a fork and its parent share a reader's cache, else its own storage key.
   */
  affinity: string;
};

/**
 * Where a waiting clone follows its cover as the engine writes it (program cover-flight.md): the
 * parts' prefix, `<repo>/cover-<ms>-<uuid>`, each part `<prefix>/<n>`, and the flight plan the
 * cover is written to. Followed as a clone's flight is (follow.ts), through EngineDomain.
 */
interface CoverFollow {
  readonly prefix: string;
  readonly plan: FlightPlan;
  /** The read grant the follow opens with: EngineDomain's /flight/follow checks it, as a plan's. */
  readonly head: UploadPackHead;
}

/**
 * A full clone that waits for its cover (packs/cover-ops.ts): only to a caller that takes lines
 * (git-routes.ts LINES). `stream` is its negotiation, sent before the wait; the job is the cover's.
 * `follow`: the cover is written as a flight, and the clone follows it rather than waiting for it
 * to be stored; absent, it waits, and is answered the stored cover's plan.
 */
type FetchWait = {
  wait: {
    jobId: string;
    stream: StreamLine["stream"];
    follow?: CoverFollow | undefined;
  };
};

/** The request's claims, as requireService takes them. */
function opened(access: Repo.ContextAccess): OpenedClaims | undefined {
  return access.iss === undefined || access.claims === undefined
    ? undefined
    : { iss: access.iss, claims: access.claims };
}

/** Whether git's claim acts for no one: a signed-out clone. */
function anonymous(access: Repo.ContextAccess): boolean {
  const c = access.claims;
  return c?.kind === "service" && c.acting.kind === "anonymous";
}

/** A push's report: unpack's result and each ref's (git encodes it as report-status). */
type Report = Extract<ReceiveLine, { report: unknown }>["report"];
type RefReport = Report["refs"][number];

/** RepoService → RepoDomain `POST /git/receive/start`: the push's commands, before any byte of its pack. */
interface ReceiveStart {
  readonly commands: readonly Command[];
  readonly atomic: boolean;
  /** The client's Content-Length, or null for a chunked body: what's reserved, and the window. */
  readonly declared: number | null;
  /** The push's last `-o githost.hooks=`, null without one: start refuses any but an admin's skip. */
  readonly hooksOption: string | null;
  /**
   * Asked only by a RepoService from before the stage route (ed6b3454e, live while the next deploy
   * changes over): start makes the pack's upload, as then, and answers its id. A RepoService since
   * asks for it once it has read past MAX_DIRECT (stage). Remove once no deploy brings that one.
   */
  readonly staged: boolean;
}

/**
 * A push's pack outgrew what RepoService holds (push-via-r2.md): the receive's upload, asked for
 * once RepoService has seen that, whatever git declared. Answered `{uploadId}`.
 */
interface ReceiveStage {
  readonly id: string;
}

/**
 * Start's answer: a refusal of the whole push; a report when nothing is left to send the engine
 * (every command refused, or an atomic push with one refused); or the receive, open until `exp`.
 */
type ReceiveStarted =
  | Refused
  | { readonly report: Report }
  | {
      readonly started: {
        readonly id: string;
        /** The payer is past 80% of its plan's storage: said with the push's report. */
        readonly notice?: string | undefined;
        /** The upload start made for an older RepoService that asked (`staged`); null otherwise. */
        readonly uploadId: string | null;
        /** The engine's call: the commands can() allowed, the grant, the sizing. */
        readonly engine: EngineReceiveHead;
        /** The commands can() refused, reported as they are. */
        readonly refused: readonly RefReport[];
        /** The refs whose pull request requirement can() let this push bypass (logged so). */
        readonly bypass: readonly string[];
        /** A path-limited writer's scopes, which commit checks the engine's answer against. */
        readonly scopes: readonly PathScope[];
        /** The writer is an admin: past a rule that doesn't enforce admins, it may force-push. */
        readonly admin: boolean;
        /** The writer may choose an empty repository's default branch (RefsOps.mayChoose). */
        readonly choosesDefault: boolean;
        /** The push, as can() answered its writer: what the commit records. */
        readonly act: Acts.Def;
        /** What RepoService judges the push's updates by (pushhooks.ts). */
        readonly hooks: PushHooks.Start;
      };
    };

/**
 * What commit reads of the engine's answer (engine.ts ReceiveAnswer, narrowed by RepoService): a push
 * the engine's class can't hold, or what it checked and stored.
 */
type ReceiveOutcome =
  | { readonly kind: "too-large"; readonly error: string }
  /** The engine call made no progress for ENGINE_STALL_MS and was abandoned (git-service.ts). */
  | { readonly kind: "stalled"; readonly error: string }
  | {
      readonly kind: "received";
      readonly error: string | null;
      readonly stored: boolean;
      readonly objects: number;
      readonly bytes: number;
      readonly duplicates: number;
      readonly tips: readonly TipInfo[];
      readonly used: readonly string[];
      readonly cut: {
        readonly bottom: string[];
        readonly heads: string[];
      } | null;
      readonly protect: readonly ProtectCheck[];
      readonly outside: readonly PathsOutside[];
      readonly forgotten: readonly string[];
      /** Per pushed branch, what it changes (the engine's overlap.rs paths, capped): Refs.Command.changed. */
      readonly changed: readonly PushChanged[];
      /** Every commit in the pack (provenance's: the push brought them in). */
      readonly commits: readonly string[];
      /**
       * Parallel to `commits`: the index in the push's commands of the update that carried each
       * (the engine's carry.rs walk over the pack's own commits), -1 for none. Null: not answered.
       */
      readonly carriedBy: readonly number[] | null;
      /** The pack's distinct Agent-Session trailer URLs, at most 20 (the engine's), for pulls' provenance. */
      readonly sessions: readonly string[];
      /** The pack had more distinct valid sessions than `sessions` lists. */
      readonly sessionsTruncated: boolean;
      /** Agent-Session trailers in the pack that aren't valid session URLs, so link nothing. */
      readonly sessionsIgnored: number;
      /** The default branch, when the push changes its `.githost/` (the engine's hooks.githost); else null. */
      readonly githost: string | null;
      /** githost's own tokens the refused push held (leaked.rs Found, never a token); [] for none. */
      readonly tokens: readonly TokensFound[];
      /** There were more tokens than `tokens` names. */
      readonly tokensMore: boolean;
    };

/** One pushed branch's changed paths as the commit step reads them; `changed` null: unknown. */
interface PushChanged {
  readonly ref: string;
  readonly changed: Refs.Changed | null;
}

/** RepoService → RepoDomain `POST /git/receive/commit`: what the engine answered, for the receive `id`. */
interface ReceiveCommit {
  readonly id: string;
  readonly atomic: boolean;
  /** The commands the engine checked (start's `engine.commands`). */
  readonly commands: readonly Command[];
  readonly refused: readonly RefReport[];
  /** The refs whose pull request requirement can() let this push bypass. */
  readonly bypass: readonly string[];
  readonly scopes: readonly PathScope[];
  /** The writer is an admin (start's `admin`). */
  readonly admin: boolean;
  /** Start's `choosesDefault`. */
  readonly choosesDefault: boolean;
  /** Start's `act`. */
  readonly act: Acts.Def;
  readonly outcome: ReceiveOutcome;
  /** The push hooks' verdict, RepoService's; null: nothing judged (an import, or no answer). */
  readonly hooks: PushHooks.Verdict | null;
  /** The push's `-o session=`, validated and normalized by RepoService; null without one. */
  readonly session: string | null;
  /** The push's `-o title=`, `-o description=` and `-o topic=`, for its refs/for refs. */
  readonly propose: ProposeOptions;
  /**
   * The pack was written to R2 at the receive's key before the engine saw it (push-via-r2.md): it's
   * there whatever the engine answered, so it's garbage unless this commit lists it.
   */
  readonly staged: boolean;
  /**
   * The new tips were stored already, pointed at with no pack (objects-ops point). The engine's check
   * trusts a listed pack to hold what its objects name, and a made object's pack can name what only a
   * hidden one holds, so the write doesn't say it's built on visible packs alone (Refs.Write.visibleOnly).
   */
  readonly stored?: true | undefined;
}

/**
 * What a push's options say of the pull requests its refs/for refs open or update (main's): each
 * the last one given, null without. An empty title is none (the commit's subject names the pull).
 */
interface ProposeOptions {
  readonly title: string | null;
  readonly description: string | null;
  readonly topic: string | null;
}

/**
 * The refusal an HttpError from can() means to git, or undefined for one that isn't a refusal (it
 * stays an error). `anonymous`: a signed-out caller, whom every refusal asks for credentials (git's
 * challenge), since a private repository reads as missing and a push needs someone until then.
 */
function refusalOf(error: unknown, anonymous: boolean): Refused | undefined {
  if (!(error instanceof HttpError)) return undefined;
  switch (error.type) {
    case "grant-stale":
      return { refused: "grant-stale", message: error.message };
    case "grant-pending":
      return {
        refused: "grant-pending",
        message: error.message,
        retryAfter: error.retryAfter,
      };
  }
  if (anonymous && [401, 403, 404].includes(error.status))
    return { refused: "auth", message: "authentication required" };
  switch (error.status) {
    case 401:
      return { refused: "auth", message: "authentication required" };
    case 403:
      return { refused: "forbidden", message: error.message };
    case 404:
      return { refused: "not-found", message: "repository not found" };
  }
  return undefined;
}

export type {
  CoverFollow,
  EngineCall,
  FetchPlan,
  FetchWait,
  ReceiveCommit,
  ReceiveOutcome,
  PushChanged,
  ProposeOptions,
  ReceiveStage,
  ReceiveStart,
  ReceiveStarted,
  RefReport,
  Report,
  StreamLine,
};
export {
  anonymous,
  opened,
  GIT_FETCH,
  GIT_PUSH,
  RECEIVE_CAPABILITIES,
  refusalOf,
};
