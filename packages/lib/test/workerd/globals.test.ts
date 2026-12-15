// src/runtime.d.ts against workerd itself, at the Workers' compatibility date and flags
// (config/worker-config.ts), in vitest's Workers pool: every global it declares is one workerd
// has, and every global workerd has that @cloudflare/workers-types could type is declared or listed
// below as left out on purpose. A runtime upgrade that adds or drops a global fails here, and the
// declaration changes with it. vitest.config.ts reads both lists in Node and provides them.
import { describe, expect, inject, it } from "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    /** The value names src/runtime.d.ts declares global. */
    declaredGlobals: string[];
    /** The value names @cloudflare/workers-types' module form exports. */
    exportedValues: string[];
  }
}

/**
 * Globals workerd has, and workers-types exports a type for, that runtime.d.ts leaves out, with
 * why: githost's code never names them as globals, so declaring them would only widen what a
 * module can reach without an import.
 */
const LEFT_OUT: Readonly<Record<string, string>> = {
  // The service-worker syntax's global scope and handlers: githost's Workers are modules.
  WorkerGlobalScope: "service-worker syntax",
  addEventListener: "service-worker syntax",
  removeEventListener: "service-worker syntax",
  dispatchEvent: "service-worker syntax",
  self: "service-worker syntax",
  origin: "service-worker syntax",
  FetchEvent: "service-worker syntax",
  ScheduledEvent: "service-worker syntax",
  TailEvent: "service-worker syntax",
  ExtendableEvent: "service-worker syntax",
  // nodejs_compat's Node globals: Node's APIs are imported from node: modules, never reached bare.
  Buffer: "nodejs_compat",
  process: "nodejs_compat",
  setImmediate: "nodejs_compat",
  clearImmediate: "nodejs_compat",
  global: "nodejs_compat",
  // Classes reached only through an instance the runtime hands out (a stream's controller, an
  // event, a timing entry, a port), never constructed by name.
  Body: "reached through Request and Response",
  ReadableStreamBYOBRequest: "a stream's own",
  ReadableStreamDefaultController: "a stream's own",
  ReadableByteStreamController: "a stream's own",
  WritableStreamDefaultController: "a stream's own",
  TransformStreamDefaultController: "a stream's own",
  CustomEvent: "an event the runtime dispatches",
  ErrorEvent: "an event the runtime dispatches",
  MessageEvent: "an event the runtime dispatches",
  PromiseRejectionEvent: "an event the runtime dispatches",
  CloseEvent: "an event the runtime dispatches",
  MessagePort: "a MessageChannel's own",
  WebSocketRequestResponsePair:
    "a Durable Object's auto-response, set through its state",
  Navigator: "navigator's class; navigator itself is declared",
  Performance: "performance's class; performance itself is declared",
  PerformanceMark: "performance's entries",
  PerformanceMeasure: "performance's entries",
  PerformanceObserverEntryList: "performance's entries",
  PerformanceEntry: "performance's entries",
  PerformanceResourceTiming: "performance's entries",
  PerformanceObserver: "performance's entries",
  // Bindings and platform objects come from env and imports, not a global.
  Cloudflare: "the platform's compat object; bindings come from env",
};

describe("the runtime's globals", () => {
  const declared = inject("declaredGlobals");
  const exported = inject("exportedValues");
  const has = (name: string): boolean => name in globalThis;

  it("declares only globals workerd has", () => {
    expect(declared.length).toBeGreaterThan(50);
    expect(declared.filter((name) => !has(name))).toEqual([]);
  });

  it("declares every global workerd has and workers-types types, but those left out on purpose", () => {
    const undeclared = exported.filter(
      (name) => has(name) && !declared.includes(name),
    );
    expect(undeclared.filter((name) => !(name in LEFT_OUT))).toEqual([]);
    // The list stays honest: each entry is a global workerd has, typed and not declared.
    expect(
      Object.keys(LEFT_OUT).filter((name) => !undeclared.includes(name)),
    ).toEqual([]);
  });
});
