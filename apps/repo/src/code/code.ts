// The code aspect: the surfaces' code reads (packs.ts's CodeClient), RepoService POST /code/:action
// forwarded to the repository's RepoDomain, which authorizes the claim's principal, resolves refs
// by name, fills in what is Repo state and calls the engine under a code grant. No tables of its
// own: it reads refs, packs and protection through their aspects.
import type { CacheScope } from "./code-cache.ts";
import type {
  CodeActions,
  CodeRequest,
  CodeStreams,
} from "@githost/engine/contract";
import type {
  CodeAnswered,
  CodeFailed,
  Refused,
  RepoName,
} from "../packs/packs.ts";

/** The surfaces' service claim for a code read: web, api or mcp, for whom it serves. */
const CODE_READ = { iss: ["api", "mcp", "web"], purpose: "code" } as const;

/** The JSON actions /code serves (CodeActions less what only the Domain asks: merges). */
const READ_ACTIONS = [
  "blobs",
  "contents",
  "gitTree",
  "gitTag",
  "tree",
  "treeCommits",
  "log",
  "history",
  "commit",
  "compare",
  "diff",
  "blame",
  "highlight",
  "readme",
  "markdown",
  "branches",
  "tags",
  "search",
  "searchCommits",
  "searchIndex",
] as const satisfies readonly (keyof CodeActions)[];
type ReadAction = (typeof READ_ACTIONS)[number];

/** The streamed actions. */
const STREAM_ACTIONS = [
  "blob",
  "archive",
  "rawdiff",
] as const satisfies readonly (keyof CodeStreams)[];
type StreamAction = (typeof STREAM_ACTIONS)[number];

const isReadAction = (a: string): a is ReadAction =>
  (READ_ACTIONS as readonly string[]).includes(a);
const isStreamAction = (a: string): a is StreamAction =>
  (STREAM_ACTIONS as readonly string[]).includes(a);

/** The body of POST /code/:action, to RepoService and from it to RepoDomain alike. */
interface CodeBody {
  readonly repo: RepoName;
  /** The action's params (CodeActions' or CodeStreams'), checked by the Repo DO. */
  readonly params: Readonly<Record<string, unknown>>;
  /** The pull request the read is for: its head may be a fork's, whose packs the grant borrows. */
  readonly pull?: number | undefined;
  /** A compare's `head` is a branch of this repository, in the same fork network. */
  readonly headRepo?: RepoName | undefined;
  /** RepoService's to RepoDomain: `headRepo`'s id, null when no repository has the name. */
  readonly headRepoId?: number | null | undefined;
}

/** A JSON action's answer, from RepoDomain through RepoService unchanged. */
type CodeRead = CodeAnswered<unknown> | CodeFailed | Refused;

/**
 * RepoDomain's answer to a streamed action: the engine's call for RepoService to make (so the bytes
 * never pass through the Domain), with the ref it resolved; or why not.
 */
type StreamPlanned =
  | {
      readonly ok: true;
      readonly plan: CodeRequest;
      readonly ref: string | null;
      /**
       * Where RepoService may keep the bytes (code-cache.ts): a blob's repository and pack epoch.
       * Null for an archive, which the engine stores itself.
       */
      readonly cache: CacheScope | null;
    }
  | CodeFailed
  | Refused;

export type { CodeBody, CodeRead, ReadAction, StreamAction, StreamPlanned };
export {
  CODE_READ,
  READ_ACTIONS,
  STREAM_ACTIONS,
  isReadAction,
  isStreamAction,
};
