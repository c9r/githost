// Thin bindings to crates/wire (Rust compiled to wasm32-unknown-unknown, C ABI, no imports).
// Build: `cargo build --release --target wasm32-unknown-unknown -p githost-wire`, copied to build/.
import wasmModule from "../build/wire.wasm";
import { wasmExports } from "./wasm-exports";

interface WireExports {
  memory: WebAssembly.Memory;
  wire_alloc: (len: number) => number;
  wire_free: (ptr: number, cap: number) => void;
  wire_receive_commands: (ptr: number, len: number) => bigint;
  wire_advertise: (ptr: number, len: number) => bigint;
  wire_advertise_page: (ptr: number, len: number) => bigint;
  wire_ls_refs_page: (ptr: number, len: number) => bigint;
  wire_report_status: (ptr: number, len: number) => bigint;
  wire_valid_ref_name: (ptr: number, len: number) => number;
  wire_upload_request: (ptr: number, len: number) => bigint;
  wire_upload_request_v2: (ptr: number, len: number) => bigint;
  wire_v2_request: (ptr: number, len: number) => bigint;
  wire_ls_refs: (ptr: number, len: number) => bigint;
  wire_advertise_v2: (ptr: number, len: number) => bigint;
  wire_concat_new: (objects: number, out: number) => number;
  wire_concat_update: (h: number, ptr: number, len: number) => void;
  wire_concat_finish: (h: number, out: number) => void;
}

const wasm = wasmExports<WireExports>(
  new WebAssembly.Instance(wasmModule, {}),
  {
    wire_alloc: true,
    wire_free: true,
    wire_receive_commands: true,
    wire_advertise: true,
    wire_advertise_page: true,
    wire_ls_refs_page: true,
    wire_report_status: true,
    wire_valid_ref_name: true,
    wire_upload_request: true,
    wire_upload_request_v2: true,
    wire_v2_request: true,
    wire_ls_refs: true,
    wire_advertise_v2: true,
    wire_concat_new: true,
    wire_concat_update: true,
    wire_concat_finish: true,
  },
  "wire.wasm",
);
const enc = new TextEncoder();
const dec = new TextDecoder();

function call(
  fn: (ptr: number, len: number) => bigint,
  input: Uint8Array,
): Uint8Array {
  const ptr = wasm.wire_alloc(input.length);
  new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
  const ret = fn(ptr, input.length);
  wasm.wire_free(ptr, input.length);
  const outPtr = Number(ret >> 32n);
  const outLen = Number(ret & 0xffffffffn);
  // An empty result is an empty Vec, whose pointer was never allocated: nothing to free.
  if (outLen === 0) return new Uint8Array(0);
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
  /** Push options (`git push -o`); empty without any. */
  options: string[];
  consumed: number;
}

/** What crates/wire's parsers return: `{ok}` or `{error}`. */
type WireResult<T> = { ok: T } | { error: string };

/** Parse the command list of a receive-pack request; `null` means more bytes are needed. */
export function receiveCommands(buf: Uint8Array): Commands | null {
  const res = JSON.parse(
    dec.decode(call(wasm.wire_receive_commands, buf)),
  ) as WireResult<Commands>;
  if ("ok" in res) return res.ok;
  if (res.error === "incomplete") return null;
  throw new Error(res.error);
}

export interface AdvertisedRef {
  name: string;
  oid: string;
  peeled?: string | null | undefined;
}

export function advertise(a: {
  service: string;
  refs: AdvertisedRef[];
  head: string | null;
  capabilities: string[];
}): Uint8Array {
  return call(wasm.wire_advertise, enc.encode(JSON.stringify(a)));
}

/**
 * One page of a v0 advertisement (crates/wire `advertise_page`): `first` adds the service header
 * and the capabilities (and HEAD, `head` being its target ref), `last` the closing flush.
 */
export function advertisePage(a: {
  service: string;
  capabilities: string[];
  head: AdvertisedRef | null;
  refs: AdvertisedRef[];
  first: boolean;
  last: boolean;
}): Uint8Array {
  return call(wasm.wire_advertise_page, enc.encode(JSON.stringify(a)));
}

/** One page of an `ls-refs` response (crates/wire `ls_refs_page`): HEAD first, flush last. */
export function lsRefsPage(r: {
  args: string[];
  head: AdvertisedRef | null;
  refs: AdvertisedRef[];
  first: boolean;
  last: boolean;
}): Uint8Array {
  return call(wasm.wire_ls_refs_page, enc.encode(JSON.stringify(r)));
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

export interface UploadRequest {
  wants: string[];
  haves: string[];
  capabilities: string[];
  done: boolean;
  shallow: string[];
  deepen: string | null;
  /** The refs of `deepen-not` lines (`--shallow-exclude`), as sent. */
  deepen_not: string[];
  filter: string | null;
}

/** Parse an upload-pack request: v0/v1, or the arguments of a v2 `fetch`. */
export function uploadRequest(buf: Uint8Array, v2 = false): UploadRequest {
  const fn = v2 ? wasm.wire_upload_request_v2 : wasm.wire_upload_request;
  const res = JSON.parse(
    dec.decode(call(fn, buf)),
  ) as WireResult<UploadRequest>;
  if (!("ok" in res)) throw new Error(res.error);
  return res.ok;
}

export interface V2Request {
  command: string;
  capabilities: string[];
  args: string[];
}

export function v2Request(buf: Uint8Array): V2Request {
  const res = JSON.parse(
    dec.decode(call(wasm.wire_v2_request, buf)),
  ) as WireResult<V2Request>;
  if (!("ok" in res)) throw new Error(res.error);
  return res.ok;
}

export function lsRefs(r: {
  refs: AdvertisedRef[];
  head: string | null;
  args: string[];
}): Uint8Array {
  return call(wasm.wire_ls_refs, enc.encode(JSON.stringify(r)));
}

export function advertiseV2(agent: string): Uint8Array {
  return call(wasm.wire_advertise_v2, enc.encode(agent));
}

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

/** One pkt-line. */
export function pkt(text: string): Uint8Array {
  const body = enc.encode(text);
  const out = new Uint8Array(body.length + 4);
  out.set(enc.encode((body.length + 4).toString(16).padStart(4, "0")));
  out.set(body, 4);
  return out;
}

/** Frame data as side-band packets on band 1 (`max` 0: no framing). */
export function sideband(data: Uint8Array, max: number): Uint8Array {
  if (max === 0) return data;
  const n = Math.ceil(data.length / max);
  const out = new Uint8Array(data.length + n * 5);
  let o = 0;
  for (let i = 0; i < data.length; i += max) {
    const chunk = data.subarray(i, i + max);
    out.set(enc.encode((chunk.length + 5).toString(16).padStart(4, "0")), o);
    out[o + 4] = 1;
    out.set(chunk, o + 5);
    o += chunk.length + 5;
  }
  return out;
}
