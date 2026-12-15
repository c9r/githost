// crates/wire's pack concatenation (Rust compiled to wasm32-unknown-unknown, C ABI, no imports),
// copied from the gateway's src/wire.ts: the engine Worker needs only PackConcat, for EngineService's
// streamed clone (service.ts). scripts/build.ts stages build/wire.wasm.
import wasmModule from "../build/wire.wasm";
import { wasmExports } from "./wasm-exports.ts";

interface WireExports {
  memory: WebAssembly.Memory;
  wire_alloc: (len: number) => number;
  wire_free: (ptr: number, cap: number) => void;
  wire_concat_new: (objects: number, out: number) => number;
  wire_concat_update: (h: number, ptr: number, len: number) => void;
  wire_concat_finish: (h: number, out: number) => void;
}

const wasm = wasmExports<WireExports>(
  new WebAssembly.Instance(wasmModule, {}),
  {
    wire_alloc: true,
    wire_free: true,
    wire_concat_new: true,
    wire_concat_update: true,
    wire_concat_finish: true,
  },
  "wire.wasm",
);

/** Stored packs streamed as one (crates/wire PackConcat): header first, segment bodies, then trailer. */
export class PackConcat {
  private h: number;
  readonly header: Uint8Array;

  constructor(objects: number) {
    const out = wasm.wire_alloc(12);
    this.h = wasm.wire_concat_new(objects, out);
    this.header = new Uint8Array(wasm.memory.buffer, out, 12).slice();
    wasm.wire_free(out, 12);
  }

  update(data: Uint8Array): void {
    const ptr = wasm.wire_alloc(data.length);
    new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data);
    wasm.wire_concat_update(this.h, ptr, data.length);
    wasm.wire_free(ptr, data.length);
  }

  finish(): Uint8Array {
    const out = wasm.wire_alloc(20);
    wasm.wire_concat_finish(this.h, out);
    const t = new Uint8Array(wasm.memory.buffer, out, 20).slice();
    wasm.wire_free(out, 20);
    return t;
  }
}
