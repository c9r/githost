// The Workers runtime's globals that the library's modules use, as the Workers that import them
// have them (apps/gateway/src/runtime.d.ts declares the whole set): values the runtime puts on
// globalThis, which no module exports, each with its instance type from @cloudflare/workers-types'
// module exports. Only lib's own typecheck reads this file; a Worker compiling lib's modules reads
// its own. Everything Workers-specific (SqlStorage, DurableObjectStorage) is a type each module
// imports from @cloudflare/workers-types.
import type * as Workers from "@cloudflare/workers-types";

declare global {
  var AbortController: typeof Workers.AbortController;
  type AbortController = Workers.AbortController;
  var Headers: typeof Workers.Headers;
  type Headers = Workers.Headers;
  var Request: typeof Workers.Request;
  type Request<
    CfHostMetadata = unknown,
    Cf = Workers.CfProperties<CfHostMetadata>,
  > = Workers.Request<CfHostMetadata, Cf>;
  var Response: typeof Workers.Response;
  type Response = Workers.Response;
  var TextDecoder: typeof Workers.TextDecoder;
  type TextDecoder = Workers.TextDecoder;
  var TextEncoder: typeof Workers.TextEncoder;
  type TextEncoder = Workers.TextEncoder;
  var URL: typeof Workers.URL;
  type URL = Workers.URL;
  var atob: typeof Workers.atob;
  var btoa: typeof Workers.btoa;
  var console: typeof Workers.console;
  var crypto: typeof Workers.crypto;
  type RequestInit<Cf = Workers.CfProperties> = Workers.RequestInit<Cf>;
  type HeadersInit = Workers.HeadersInit;
  type BodyInit = Workers.BodyInit;
  type ResponseInit = Workers.ResponseInit;
  type JsonWebKey = Workers.JsonWebKey;
}
