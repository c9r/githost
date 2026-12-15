// Every answer mcp reads from another Domain or Worker, capped (the gateway's MAX_INNER and
// boundedText, mcp.ts:516, program tests/parity/authority.ts A-677): an answer over 8 MiB is
// refused with 413 and never read whole, so no tool can hold more than that in memory, whatever a
// Domain's own page limits say. One wrapper over the bindings, made once per request, so every
// client every tool calls is held to it.
//
// A declared length over the cap is refused before any byte is read; an answer without one is read
// up to the cap and refused at the first byte past it.
import type { DomainResponse, DomainStub } from "@githost/lib/domain-fetch";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";
import { HttpError } from "@githost/lib/http-error";
import type { Bindings } from "../cloudflare.ts";

/** The most bytes one answer mcp reads: main's MAX_INNER. */
const MAX_INNER = 8 << 20;

function tooLarge(): HttpError {
  return new HttpError({
    status: 413,
    type: "too-large",
    message: `the answer is over ${String(MAX_INNER >> 20)} MiB: ask for less (a narrower path, a smaller page)`,
  });
}

/**
 * `res` read whole into a fresh Response with its status and headers, or HttpError 413 past `max`
 * (the rest is cancelled, not read).
 */
async function boundedResponse(res: Response, max: number): Promise<Response> {
  // A WebSocket upgrade (the Inbox's channel) has no body to cap, and a copy would lose its socket;
  // the runtime caps each of its messages.
  if (res.webSocket !== null) return res;
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (declared > max) {
    await res.body?.cancel();
    throw tooLarge();
  }
  if (res.body === null)
    return new Response(null, { status: res.status, headers: res.headers });
  let size = 0;
  const seen = { over: false };
  const count = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > max) {
        seen.over = true;
        controller.error(tooLarge());
      } else controller.enqueue(chunk);
    },
  });
  let bytes: ArrayBuffer;
  try {
    bytes = await new Response(res.body.pipeThrough(count)).arrayBuffer();
  } catch (error) {
    if (seen.over) throw tooLarge();
    throw error;
  }
  return new Response(bytes, { status: res.status, headers: res.headers });
}

/** A Domain's answer capped; an answer that isn't a Response (a test's plain fake) passes as is. */
async function capped(res: DomainResponse): Promise<DomainResponse> {
  return res instanceof Response ? await boundedResponse(res, MAX_INNER) : res;
}

function boundedStub(stub: DomainStub): DomainStub {
  return {
    fetch: async (input, init) => await capped(await stub.fetch(input, init)),
  };
}

function boundedNamespace(ns: { getByName(name: string): DomainStub }): {
  getByName(name: string): DomainStub;
} {
  return { getByName: (name) => boundedStub(ns.getByName(name)) };
}

function boundedStreamStub(stub: DomainStreamStub): DomainStreamStub {
  return {
    fetch: async (input, init) => {
      const res = await stub.fetch(input, init);
      return res instanceof Response
        ? await boundedResponse(res, MAX_INNER)
        : res;
    },
  };
}

/** `env` with every binding a tool reads through capped at MAX_INNER. Its own Session isn't. */
function boundedBindings(env: Bindings): Bindings {
  return {
    ...env,
    AuthService: boundedStreamStub(env.AuthService),
    AccountDomain: boundedNamespace(env.AccountDomain),
    RepoDomain: boundedNamespace(env.RepoDomain),
    InboxDomain: boundedNamespace(env.InboxDomain),
    RepoService: boundedStreamStub(env.RepoService),
  };
}

export { MAX_INNER, boundedBindings, boundedResponse };
