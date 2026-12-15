// How web reaches another Worker's Durable Objects: a namespace whose objects take a standard
// Request. Described in the standard Request types web's server half builds with (cloudflare.ts says
// why not workers-types' Fetcher).

/**
 * An answer as a client reads it: the runtime's Response, whose `json` takes the type the route's
 * contract names (workers-types declares it so), rather than lib.dom's `any`.
 */
export interface DomainResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Headers;
  json<T>(): Promise<T>;
  text(): Promise<string>;
}

/** One object's stub, as a client calls it. */
export interface DomainStub {
  fetch(input: string, init?: RequestInit): Promise<DomainResponse>;
}

/** A Durable Object namespace bound across scripts (config/workers.ts's edge classes). */
export interface DomainNamespace {
  getByName(name: string): DomainStub;
}
