// The code aspect: the surfaces' code reads (packs.ts's CodeClient), RepoService POST /code/:action
// forwarded to the repository's RepoDomain, which authorizes the claim's principal, resolves refs
// by name, fills in what is Repo state and calls the engine under a code grant. No tables of its
// own: it reads refs, packs and protection through their aspects.
//
// auth reads a session's files here too (its role's guide, its goal repository's config): S(auth,
// session) acting on the agent's own seal, so can() decides exactly as for the agent itself (its
// owner, chain, grant and grant version), and `blobs` only. Which repositories those are (the goal's
// and the role's program) is auth's record, which repo can't see: the agent's own reach is the
// scope repo holds it to.
import {
  type OpenedClaims,
  type Service as ServiceClaims,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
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
const SURFACE_READ = { iss: ["api", "mcp", "web"], purpose: "code" } as const;
/** auth's for a session's files: on the agent's own seal, `blobs` only (sessionRead). */
const SESSION_READ = { iss: ["auth"], purpose: "session" } as const;
/** The service claims a code read takes: the surfaces', and auth's for a session. */
const CODE_READ = [SURFACE_READ, SESSION_READ] as const;

/** The JSON actions /code serves (CodeActions less what only the Domain asks: merges). */
const READ_ACTIONS = [
  "tree",
  "log",
  "history",
  "commit",
  "compare",
  "blame",
  "highlight",
  "readme",
  "markdown",
  "branches",
  "tags",
  "blobs",
] as const satisfies readonly (keyof CodeActions)[];
type ReadAction = (typeof READ_ACTIONS)[number];

/** The streamed actions. */
const STREAM_ACTIONS = [
  "blob",
  "archive",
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
    }
  | CodeFailed
  | Refused;

/**
 * The claim of a code read of `action`, if CODE_READ takes it: a surface's for any action; auth's
 * `session` only on an agent's own seal and only for `blobs`, else 403 `service-refused`. Anything
 * else is requireService's refusal (401 without claims, 403 otherwise).
 */
function requireCodeRead(
  opened: OpenedClaims | undefined,
  action: string,
): ServiceClaims {
  if (opened?.iss !== "auth") return requireService(opened, SURFACE_READ);
  const claims = requireService(opened, SESSION_READ);
  if (
    action !== "blobs" ||
    claims.acting.kind !== "on" ||
    claims.acting.claims.kind !== "agent"
  )
    throw new HttpError({
      status: 403,
      type: "service-refused",
      message: "auth reads a session's files (blobs) on its agent's own seal",
    });
  return claims;
}

export type { CodeBody, CodeRead, ReadAction, StreamAction, StreamPlanned };
export {
  CODE_READ,
  requireCodeRead,
  READ_ACTIONS,
  STREAM_ACTIONS,
  isReadAction,
  isStreamAction,
};
