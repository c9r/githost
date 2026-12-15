// lib's client types against Workers' own: a Durable Object namespace's stub, and a Service
// binding, are a DomainStub as they are, so a Worker hands `env.SomeDomain` to a client with no
// wrapper and no cast. Checked by the compiler (test/workerd/tsconfig.json); nothing runs.
import type {
  DurableObjectNamespace,
  Fetcher,
} from "@cloudflare/workers-types";
import type { DomainStub } from "../../src/domain-fetch.ts";

declare const namespace: DurableObjectNamespace;
declare const service: Fetcher;

const objectStub: DomainStub = namespace.getByName("a");
const serviceStub: DomainStub = service;

export { objectStub, serviceStub };
