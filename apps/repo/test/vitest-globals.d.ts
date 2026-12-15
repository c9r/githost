// The names @cloudflare/vitest-plugin's `cloudflare:test` declarations use as globals
// (types/cloudflare-test.d.ts has no imports: it assumes @cloudflare/workers-types is ambient).
// githost's Workers types aren't ambient (the owner, 2026-12-14), so these, and only these, are made
// global for that file, from the package's module exports. Test code itself imports what it uses.
// The runtime's own globals (Request, Response, Headers) come from src/runtime.d.ts.
import * as Workers from "@cloudflare/workers-types";

declare global {
  type Body = Workers.Body;
  type BodyInit = Workers.BodyInit;
  type D1Database = Workers.D1Database;
  type DurableObject = Workers.DurableObject;
  type DurableObjectId = Workers.DurableObjectId;
  type DurableObjectNamespace<
    T extends Workers.Rpc.DurableObjectBranded | undefined = undefined,
  > = Workers.DurableObjectNamespace<T>;
  type DurableObjectState<Props = unknown> = Workers.DurableObjectState<Props>;
  type DurableObjectStub<
    T extends Workers.Rpc.DurableObjectBranded | undefined = undefined,
  > = Workers.DurableObjectStub<T>;
  type EventContext<Env, P extends string, Data> = Workers.EventContext<
    Env,
    P,
    Data
  >;
  type ExecutionContext<Props = unknown> = Workers.ExecutionContext<Props>;
  type Fetcher<
    T extends Workers.Rpc.EntrypointBranded | undefined = undefined,
    Reserved extends string = never,
  > = Workers.Fetcher<T, Reserved>;
  type IncomingRequestCfProperties<HostMetadata = unknown> =
    Workers.IncomingRequestCfProperties<HostMetadata>;
  type InstanceStatus = Workers.InstanceStatus;
  type MessageBatch<Body = unknown> = Workers.MessageBatch<Body>;
  type PagesFunction<
    Env = unknown,
    Params extends string = string,
    Data extends Record<string, unknown> = Record<string, unknown>,
  > = Workers.PagesFunction<Env, Params, Data>;
  type Params<P extends string = string> = Workers.Params<P>;
  type ScheduledController = Workers.ScheduledController;
  type Service<
    T extends
      | (new (...args: never[]) => Workers.Rpc.WorkerEntrypointBranded)
      | Workers.Rpc.WorkerEntrypointBranded
      | Workers.ExportedHandler<never, never, never>
      | undefined = undefined,
  > = Workers.Service<T>;
  type Workflow<PARAMS = unknown> = Workers.Workflow<PARAMS>;
  export import Cloudflare = Workers.Cloudflare;
  export import Rpc = Workers.Rpc;
}
