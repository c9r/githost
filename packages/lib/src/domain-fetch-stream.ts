// The server side of a call whose body isn't a string: a pack streamed in, a log or an artifact's
// bytes, a fetch streamed back. Server-only, typed with Workers' own Request and Response, because
// those bodies are ReadableStreams and ArrayBuffers that the structural DomainStub (domain-fetch.ts)
// leaves out so a client compiles under the DOM lib. A client module never imports this
// (test/client-types.test.ts checks that).
import type {
  RequestInit,
  Response as WorkersResponse,
} from "@cloudflare/workers-types";
import { arrivalFailure } from "./domain-fetch.ts";

/** A Domain's stub (or a Service binding), as Workers types it: any body, the whole Response. */
interface DomainStreamStub {
  fetch(input: string, init?: RequestInit): Promise<WorkersResponse>;
}

/**
 * `stub.fetch` with a streamed or binary body, failing as fetchDomain does: a call that fails to
 * arrive is HttpError 503 `unavailable`, and a subrequest budget overrun propagates as itself.
 */
async function fetchDomainStream(
  stub: DomainStreamStub,
  input: string,
  init: RequestInit,
): Promise<WorkersResponse> {
  try {
    return await stub.fetch(input, init);
  } catch (error) {
    throw arrivalFailure(init.method, input, error);
  }
}

export type { DomainStreamStub };
export { fetchDomainStream };
