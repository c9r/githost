// A wasm instance's exports, checked once at instantiation: `memory` is a Memory and every named
// function is a function. `fns` lists exactly T's function exports (the compiler holds it to T),
// so a module built without one fails here, by name, instead of at its first call.

export function wasmExports<T extends { memory: WebAssembly.Memory }>(
  instance: WebAssembly.Instance,
  fns: { [K in Exclude<keyof T, "memory">]: true },
  who: string,
): T {
  const names = Object.keys(fns);
  const has = (x: WebAssembly.Exports): x is WebAssembly.Exports & T =>
    x.memory instanceof WebAssembly.Memory &&
    names.every((n) => typeof x[n] === "function");
  const x = instance.exports;
  if (!has(x)) {
    const missing = ["memory", ...names].filter(
      (n) =>
        !(n === "memory"
          ? x.memory instanceof WebAssembly.Memory
          : typeof x[n] === "function"),
    );
    throw new Error(`${who}: wasm exports missing ${missing.join(", ")}`);
  }
  return x;
}
