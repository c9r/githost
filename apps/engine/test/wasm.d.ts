// WebAssembly as plan-route.ts uses it. Node has it, and @types/node leaves it to the DOM's types,
// which this project doesn't load.
declare namespace WebAssembly {
  class Memory {
    readonly buffer: ArrayBuffer;
  }
  class Instance {
    constructor(module: Module, imports: object);
    readonly exports: object;
  }
  class RuntimeError extends Error {}
  function compile(bytes: Uint8Array): Promise<Module>;
}
