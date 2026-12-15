// The git aspect: what RepoDomain answers git's calls with (packs.ts's contract), and the refusal
// git renders. Every route here takes S(git, fetch) or S(git, push) and nothing else.
import type { Accept } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { ConcatRequest, UploadPackHead } from "@githost/engine/contract";
import type { FetchLine, Refused } from "../packs/packs.ts";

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
  | (StreamLine & { concat: ConcatRequest | null })
  | { engine: UploadPackHead };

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

export type { FetchPlan, StreamLine };
export { GIT_FETCH, GIT_PUSH, RECEIVE_CAPABILITIES, refusalOf };
