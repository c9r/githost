// Constructing an interleaving inside a Durable Object's await (program
// projects/platform/notebooks/do-concurrency.md): a test replaces bindings of the live instance's
// env, inside runInDurableObject, so that the call another request would make at that moment runs
// on the same instance while the handler awaits the binding, as the runtime would deliver it once
// the input gate opens. The instance keeps the patched env until it is evicted, and each test uses
// its own object.
import type { Env } from "../src/env";

/** The instance's env, as its class's code reads it (`this.env`). */
export function envOf(inst: object): Env {
  const e: unknown = Reflect.get(inst, "env");
  if (typeof e !== "object" || e === null)
    throw new Error("no env on the instance");
  return e as Env;
}

/** Replace some of the instance's bindings (each a stand-in with the methods the code calls). */
export function patchEnv(
  inst: object,
  bindings: Partial<Record<keyof Env, unknown>>,
): void {
  Reflect.set(inst, "env", { ...envOf(inst), ...bindings });
}
