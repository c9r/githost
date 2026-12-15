// The git protocol's encoding and parsing: thin bindings to crates/wire (Rust compiled to
// wasm32-unknown-unknown, C ABI, no imports), copied from the gateway's src/wire.ts. git owns the
// protocol (program projects/platform/notebooks/git-port.md); repo sees structured data and pack
// bytes. What crates/wire answers as JSON is checked here, field by field, rather than cast.
import wasmModule from "../../build/wire.wasm";
import { wasmExports } from "./wasm-exports.ts";

interface WireExports {
  memory: WebAssembly.Memory;
  wire_alloc: (len: number) => number;
  wire_free: (ptr: number, cap: number) => void;
  wire_receive_commands: (ptr: number, len: number) => bigint;
  wire_advertise: (ptr: number, len: number) => bigint;
  wire_report_status: (ptr: number, len: number) => bigint;
  wire_valid_ref_name: (ptr: number, len: number) => number;
  wire_upload_request: (ptr: number, len: number) => bigint;
  wire_v2_request: (ptr: number, len: number) => bigint;
  wire_upload_request_v2: (ptr: number, len: number) => bigint;
  wire_ls_refs: (ptr: number, len: number) => bigint;
  wire_advertise_v2: (ptr: number, len: number) => bigint;
}

const wasm = wasmExports<WireExports>(
  new WebAssembly.Instance(wasmModule, {}),
  {
    wire_alloc: true,
    wire_free: true,
    wire_receive_commands: true,
    wire_advertise: true,
    wire_report_status: true,
    wire_valid_ref_name: true,
    wire_upload_request: true,
    wire_v2_request: true,
    wire_upload_request_v2: true,
    wire_ls_refs: true,
    wire_advertise_v2: true,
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

// ---- checking what crates/wire answers ----

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStrings(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function isNullableString(v: unknown): v is string | null {
  return v === null || typeof v === "string";
}

/** crates/wire's `{ok}` or `{error}`, with `ok` checked by `is`. */
function wireResult<T>(
  bytes: Uint8Array,
  is: (v: unknown) => v is T,
): { ok: T } | { error: string } {
  const v: unknown = JSON.parse(dec.decode(bytes));
  if (isRecord(v)) {
    if (typeof v.error === "string") return { error: v.error };
    if (is(v.ok)) return { ok: v.ok };
  }
  return { error: "crates/wire answered an unexpected shape" };
}

// ---- receive-pack: the command list ----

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
  /** A shallow clone's boundary commits; empty from a full clone. */
  shallow: string[];
  /** Bytes of the request the command list used, its flush included; the pack follows. */
  consumed: number;
}

function isCommand(v: unknown): v is Command {
  return (
    isRecord(v) &&
    typeof v.old === "string" &&
    typeof v.new === "string" &&
    typeof v.ref === "string"
  );
}

function isCommands(v: unknown): v is Commands {
  return (
    isRecord(v) &&
    Array.isArray(v.commands) &&
    v.commands.every(isCommand) &&
    isStrings(v.capabilities) &&
    isStrings(v.options) &&
    isStrings(v.shallow) &&
    typeof v.consumed === "number"
  );
}

/** Parse the command list of a receive-pack request; `null` means more bytes are needed. */
export function receiveCommands(buf: Uint8Array): Commands | null {
  const res = wireResult(call(wasm.wire_receive_commands, buf), isCommands);
  if ("ok" in res) return res.ok;
  if (res.error === "incomplete") return null;
  throw new WireError(res.error);
}

/** A request git can't parse: answered 400 with its text. */
export class WireError extends Error {
  override name = "WireError";
}

// ---- advertisements ----

export interface AdvertisedRef {
  name: string;
  oid: string;
  peeled?: string | null | undefined;
}

/** A v0 advertisement (`# service` header, capabilities, HEAD's symref for upload-pack, refs). */
export function advertise(a: {
  service: string;
  refs: AdvertisedRef[];
  /** HEAD's target ref, when it exists. */
  head: string | null;
  capabilities: string[];
}): Uint8Array {
  return call(wasm.wire_advertise, enc.encode(JSON.stringify(a)));
}

/** An `ls-refs` answer: HEAD first when asked for and born, the refs, then the flush. */
export function lsRefs(r: {
  refs: AdvertisedRef[];
  head: string | null;
  args: string[];
}): Uint8Array {
  return call(wasm.wire_ls_refs, enc.encode(JSON.stringify(r)));
}

/** v2's capability advertisement. */
export function advertiseV2(agent: string): Uint8Array {
  return call(wasm.wire_advertise_v2, enc.encode(agent));
}

// ---- report-status ----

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

// ---- upload-pack requests ----

export interface UploadRequest {
  wants: string[];
  haves: string[];
  capabilities: string[];
  done: boolean;
  shallow: string[];
  /** The whole `deepen <n>` or `deepen-since <t>` line; null: none. */
  deepen: string | null;
  /** The refs of `deepen-not` lines (`--shallow-exclude`), as sent. */
  deepen_not: string[];
  deepen_relative: boolean;
  filter: string | null;
}

function isUploadRequest(v: unknown): v is UploadRequest {
  return (
    isRecord(v) &&
    isStrings(v.wants) &&
    isStrings(v.haves) &&
    isStrings(v.capabilities) &&
    typeof v.done === "boolean" &&
    isStrings(v.shallow) &&
    isNullableString(v.deepen) &&
    isStrings(v.deepen_not) &&
    typeof v.deepen_relative === "boolean" &&
    isNullableString(v.filter)
  );
}

/** Parse an upload-pack request: v0/v1, or the arguments of a v2 `fetch`. */
export function uploadRequest(buf: Uint8Array, v2: boolean): UploadRequest {
  const fn = v2 ? wasm.wire_upload_request_v2 : wasm.wire_upload_request;
  const res = wireResult(call(fn, buf), isUploadRequest);
  if (!("ok" in res)) throw new WireError(res.error);
  return res.ok;
}

export interface V2Request {
  command: string;
  capabilities: string[];
  args: string[];
}

function isV2Request(v: unknown): v is V2Request {
  return (
    isRecord(v) &&
    typeof v.command === "string" &&
    isStrings(v.capabilities) &&
    isStrings(v.args)
  );
}

export function v2Request(buf: Uint8Array): V2Request {
  const res = wireResult(call(wasm.wire_v2_request, buf), isV2Request);
  if (!("ok" in res)) throw new WireError(res.error);
  return res.ok;
}

// ---- framing ----

/** One pkt-line. */
export function pkt(text: string): Uint8Array {
  const body = enc.encode(text);
  const out = new Uint8Array(body.length + 4);
  out.set(enc.encode((body.length + 4).toString(16).padStart(4, "0")));
  out.set(body, 4);
  return out;
}

export const FLUSH = enc.encode("0000");
export const DELIM = enc.encode("0001");

/** Frame data as side-band packets on `band` (`max` 0: no framing, the data as is). */
export function sideband(data: Uint8Array, max: number, band = 1): Uint8Array {
  if (max === 0) return data;
  const n = Math.ceil(data.length / max);
  const out = new Uint8Array(data.length + n * 5);
  let o = 0;
  for (let i = 0; i < data.length; i += max) {
    const chunk = data.subarray(i, i + max);
    out.set(enc.encode((chunk.length + 5).toString(16).padStart(4, "0")), o);
    out[o + 4] = band;
    out.set(chunk, o + 5);
    o += chunk.length + 5;
  }
  return out;
}
