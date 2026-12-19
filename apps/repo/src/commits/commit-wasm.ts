// githost-commit (crates/commit), compiled to wasm and run in the Repo DO: a commit githost makes on
// a caller's behalf (POST /commits, commits-ops.ts), ported from the gateway's commitwasm.ts. File
// edits on a parent commit, over the rows of the directories on their paths, become one undeltified
// pack of the new blobs, trees and commit: no delta search, so it fits the Worker. No imports, no
// I/O: one instance per object.
import wasmModule from "../../build/commit.wasm";
import { wasmExports } from "./wasm-exports.ts";

interface Exports {
  memory: WebAssembly.Memory;
  cg_alloc: (len: number) => number;
  cg_free: (ptr: number, cap: number) => void;
  cg_commit: (ptr: number, len: number) => bigint;
  cg_encode: (ptr: number, len: number) => bigint;
}

/** One tree entry: name, mode (as git writes it in octal, e.g. 0o100644) and object id. */
type Row = [name: string, mode: number, oid: string];

interface Sig {
  name: string;
  email: string;
  /** Seconds since the epoch. */
  time: number;
  offset?: number | undefined;
}

interface FilesInput {
  parent: string | null;
  /** Entries of each existing directory on the edited paths ("" is the root), except `raw` ones. */
  dirs: Record<string, Row[]>;
  /** Content is passed beside the JSON (`Committer.files`' `contents`); null deletes. */
  edits: {
    path: string;
    mode?: number | undefined;
    base?: string | null | undefined;
    /** Instead of content: a blob already stored, such as an upload staged as its own pack. */
    blob?: string | undefined;
  }[];
  author: Sig;
  committer: Sig;
  message: string;
}

interface FilesOutput {
  commit: string;
  tree: string;
  /** Mirror rows to insert or replace. */
  upserts: [dir: string, name: string, mode: number, oid: string][];
  /** Mirror rows to delete. */
  removes: [dir: string, name: string][];
  /** Each written file's blob. */
  blobs: [path: string, oid: string][];
  /** Each edit's blob in the parent and in this commit, the zero id where there's no file. */
  changed: [path: string, before: string, after: string][];
  objects: number;
  largest_tree: number;
  pack_bytes: number;
  /** The pack's version 2 index, after the pack in the answer. */
  index_bytes: number;
}

type FilesResult =
  | {
      out: FilesOutput;
      pack: Uint8Array;
      /** The pack's index, stored beside it (engine.ts PutRequest). */
      index: Uint8Array;
      trees: Record<string, Uint8Array>;
    }
  | { conflicts: { path: string; blob: string | null }[] }
  | { refused: string };

const enc = new TextEncoder();
const dec = new TextDecoder();

class Committer {
  private readonly x: Exports;
  constructor() {
    this.x = wasmExports<Exports>(
      new WebAssembly.Instance(wasmModule, {}),
      { cg_alloc: true, cg_free: true, cg_commit: true, cg_encode: true },
      "commit.wasm",
    );
  }

  private call(
    fn: (p: number, l: number) => bigint,
    bytes: Uint8Array,
  ): Uint8Array {
    const x = this.x;
    const ptr = x.cg_alloc(bytes.length);
    new Uint8Array(x.memory.buffer, ptr, bytes.length).set(bytes);
    const ret = fn(ptr, bytes.length);
    x.cg_free(ptr, bytes.length);
    const outPtr = Number(ret >> 32n);
    const outLen = Number(ret & 0xffffffffn);
    const all = new Uint8Array(x.memory.buffer, outPtr, outLen).slice();
    x.cg_free(outPtr, outLen);
    return all;
  }

  /**
   * Build one commit. `contents[i]` is edit i's new content (null deletes it); `raw` gives large
   * directories as their cached tree bytes, which are spliced and come back new in `trees`.
   */
  files(
    input: FilesInput,
    contents: (Uint8Array | null)[],
    raw: Record<string, Uint8Array> = {},
  ): FilesResult {
    const parts: Uint8Array[] = [];
    let off = 0;
    const put = (b: Uint8Array): [number, number] => {
      parts.push(b);
      const at = off;
      off += b.length;
      return [at, b.length];
    };
    const edits = input.edits.map((e, i) => {
      const c = contents[i] ?? null;
      return { ...e, content: c === null ? null : put(c) };
    });
    const rawIndex = Object.entries(raw).map(([d, b]) => [d, ...put(b)]);
    const json = enc.encode(JSON.stringify({ ...input, edits, raw: rawIndex }));
    const buf = new Uint8Array(4 + json.length + off);
    new DataView(buf.buffer).setUint32(0, json.length, true);
    buf.set(json, 4);
    let at = 4 + json.length;
    for (const p of parts) {
      buf.set(p, at);
      at += p.length;
    }
    const all = this.call(this.x.cg_commit, buf);
    const jlen = new DataView(all.buffer).getUint32(0, true);
    const out = JSON.parse(
      dec.decode(all.subarray(4, 4 + jlen)),
    ) as FilesOutput & {
      error?: string | undefined;
      conflicts?: [string, string | null][] | undefined;
      trees_out: [string, number, number][];
    };
    if (out.error === "conflict")
      return {
        conflicts: out.conflicts!.map(([path, blob]) => ({ path, blob })),
      };
    if (out.error !== undefined) return { refused: out.error };
    const packAt = 4 + jlen;
    const indexAt = packAt + out.pack_bytes;
    const pack = all.subarray(packAt, indexAt);
    const index = all.subarray(indexAt, indexAt + out.index_bytes);
    const tail = indexAt + out.index_bytes;
    const trees: Record<string, Uint8Array> = {};
    for (const [d, o, l] of out.trees_out)
      trees[d] = all.subarray(tail + o, tail + o + l);
    return { out, pack, index, trees };
  }

  /** A tree's bytes, as git encodes it, from its rows. */
  encode(rows: Row[]): Uint8Array {
    return this.call(this.x.cg_encode, enc.encode(JSON.stringify(rows)));
  }
}

export type { Row, Sig, FilesInput, FilesOutput, FilesResult };
export { Committer };
