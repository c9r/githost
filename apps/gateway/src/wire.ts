// Thin bindings to crates/wire (Rust compiled to wasm32-unknown-unknown, C ABI, no imports).
// Build: `cargo build --release --target wasm32-unknown-unknown -p githost-wire`, copied to build/.
import wasmModule from "../build/wire.wasm";

interface WireExports {
  memory: WebAssembly.Memory;
  wire_alloc(len: number): number;
  wire_free(ptr: number, cap: number): void;
  wire_receive_commands(ptr: number, len: number): bigint;
  wire_advertise(ptr: number, len: number): bigint;
  wire_report_status(ptr: number, len: number): bigint;
  wire_valid_ref_name(ptr: number, len: number): number;
}

const wasm = new WebAssembly.Instance(wasmModule, {}).exports as unknown as WireExports;
const enc = new TextEncoder();
const dec = new TextDecoder();

function call(fn: (ptr: number, len: number) => bigint, input: Uint8Array): Uint8Array {
  const ptr = wasm.wire_alloc(input.length);
  new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
  const ret = fn(ptr, input.length);
  wasm.wire_free(ptr, input.length);
  const outPtr = Number(ret >> 32n);
  const outLen = Number(ret & 0xffffffffn);
  const out = new Uint8Array(wasm.memory.buffer, outPtr, outLen).slice();
  wasm.wire_free(outPtr, outLen);
  return out;
}

export const ZERO_ID = "0".repeat(40);

export interface Command {
  old: string;
  new: string;
  ref: string;
}

export interface Commands {
  commands: Command[];
  capabilities: string[];
  consumed: number;
}

/** Parse the command list of a receive-pack request; `null` means more bytes are needed. */
export function receiveCommands(buf: Uint8Array): Commands | null {
  const res = JSON.parse(dec.decode(call(wasm.wire_receive_commands, buf))) as {
    ok?: Commands;
    error?: string;
  };
  if (res.ok) return res.ok;
  if (res.error === "incomplete") return null;
  throw new Error(res.error);
}

export interface AdvertisedRef {
  name: string;
  oid: string;
  peeled?: string | null;
}

export function advertise(a: {
  service: string;
  refs: AdvertisedRef[];
  head: string | null;
  capabilities: string[];
}): Uint8Array {
  return call(wasm.wire_advertise, enc.encode(JSON.stringify(a)));
}

export function reportStatus(r: {
  unpack_error: string | null;
  results: { ref: string; error: string | null }[];
  sideband: number;
}): Uint8Array {
  return call(wasm.wire_report_status, enc.encode(JSON.stringify(r)));
}

export function validRefName(name: string): boolean {
  const input = enc.encode(name);
  const ptr = wasm.wire_alloc(input.length);
  new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
  const ok = wasm.wire_valid_ref_name(ptr, input.length) === 1;
  wasm.wire_free(ptr, input.length);
  return ok;
}
