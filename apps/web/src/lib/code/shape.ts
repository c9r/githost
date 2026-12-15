// What web does to the engine's code answers before a page or a browser sees them: blobs read to
// at most INLINE + 1 bytes and shown as text or base64, raw bytes served so nothing raw can run,
// and the parameters the code pages take. Ported from the gateway's code/routes.ts, which did the
// same under /api/repos/:repo/; the Repo DO now resolves refs and joins provenance on the /code path,
// so what's left here is pure: no binding, no call.

import type { CodeBytes } from "@githost/repo/packs";

/** A reader of repo's bytes. */
type CodeReader = ReturnType<CodeBytes["getReader"]>;

/**
 * repo's bytes as this runtime's stream, for a Response body: `first` (chunks already read) and
 * then each read as it comes, so web holds one chunk at a time; canceling cancels repo's.
 */
export function streamFrom(
  reader: CodeReader,
  first: Uint8Array[] = [],
  done = false,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(ctl) {
      for (const c of first) ctl.enqueue(c);
      if (done) ctl.close();
    },
    async pull(ctl) {
      const r = await reader.read();
      if (r.done || r.value === undefined) ctl.close();
      else ctl.enqueue(r.value);
    },
    cancel: (why) => reader.cancel(why),
  });
}

/**
 * repo's bytes as a Response body. At runtime the client hands over the runtime's own stream, which
 * is passed through untouched so workerd pipes it without JS per chunk; anything else (a test's
 * stand-in) is re-streamed.
 */
export function bodyOf(bytes: CodeBytes): ReadableStream<Uint8Array> {
  return ownStream(bytes) ? bytes : streamFrom(bytes.getReader());
}

/** Whether repo's bytes are this runtime's stream; its chunks are CodeBytes', so Uint8Array. */
function ownStream(
  bytes: CodeBytes,
): bytes is CodeBytes & ReadableStream<Uint8Array> {
  return bytes instanceof ReadableStream;
}

/** Blobs up to this size are inlined in the JSON; past it, `content` is null (the raw link serves it). */
export const INLINE = 1 << 20;

/** Most entries a tree listing asks for (gateway #103: the UI asks for 1,000, at most 10,000). */
export const TREE_MAX = 10_000;

/** git's test for binary content: a NUL in the first 8000 bytes (xdiff's buffer_is_binary). */
const BINARY_PEEK = 8000;

/** A parameter web can't use: the page answers 400 with this message. */
export class BadParameter extends Error {}

/** An integer parameter in 0..max; absent and 0 both mean `def`. */
export function intParam(v: string | null, def: number, max: number): number {
  const n = v === null ? def : Number(v);
  if (!Number.isInteger(n) || n < 0)
    throw new BadParameter("bad integer parameter");
  return n === 0 ? def : Math.min(n, max);
}

/** Ranges as `1-10,20-30` → [[1,10],[20,30]]; null when none is given. */
export function parseRanges(v: string | null): [number, number][] | null {
  if (v === null || v === "") return null;
  return v.split(",").map((r): [number, number] => {
    const m = /^(\d+)(?:-(\d+))?$/.exec(r.trim());
    if (m === null) throw new BadParameter("ranges must look like 1-10,20-30");
    const a = Number(m[1]);
    const b = m[2] !== undefined ? Number(m[2]) : a;
    if (a < 1 || b < a)
      throw new BadParameter("ranges are 1-based, start <= end");
    return [a, b];
  });
}

/**
 * Read at most `cap` + 1 bytes of a stream and the whole size, without holding more: the size is
 * `declared` (and the rest is canceled) when the engine stated it, or counted from the rest unkept.
 */
export async function readCapped(
  body: CodeBytes,
  declared: number | null,
  cap: number,
): Promise<{ head: Uint8Array; size: number }> {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) break;
    size += value.length;
    if (kept <= cap) {
      const take = value.subarray(0, cap + 1 - kept);
      chunks.push(take);
      kept += take.length;
    }
    if (kept > cap && declared !== null) {
      await reader.cancel();
      size = declared;
      break;
    }
  }
  const head = new Uint8Array(kept);
  let at = 0;
  for (const c of chunks) {
    head.set(c, at);
    at += c.length;
  }
  return { head, size };
}

/** A blob as the blob page reads it: text when it's UTF-8 without a NUL, else base64; null past INLINE. */
export interface BlobOut {
  path: string;
  oid: string;
  size: number;
  binary: boolean;
  content: string | null;
  encoding: "utf-8" | "base64";
}

export function blobOut(
  path: string,
  oid: string,
  data: Uint8Array,
  size: number,
): BlobOut {
  const binary = data.subarray(0, BINARY_PEEK).includes(0);
  let content: string | null = null;
  let encoding: BlobOut["encoding"] = "utf-8";
  if (size <= INLINE) {
    if (!binary) {
      try {
        content = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: false,
        }).decode(data);
      } catch {
        // not UTF-8: base64 below
      }
    }
    if (content === null) {
      encoding = "base64";
      let s = "";
      for (let i = 0; i < data.length; i += 0x8000)
        s += String.fromCharCode(...data.subarray(i, i + 0x8000));
      content = btoa(s);
    }
  }
  return {
    path: path.replace(/^\/+|\/+$/g, ""),
    oid,
    size,
    binary,
    content,
    encoding,
  };
}

/**
 * The only extensions served as images, by extension alone: never from the bytes, and never from
 * anything the repository declares. avif and ico are bitmaps, which carry no script; SVG can, and
 * is an image only under RAW_CSP, which runs none.
 */
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

/** The file name's extension, lowercased; "" without one (a file named `png` has none). */
function extension(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/**
 * Raw bytes serve on the page host, which holds session cookies, and a blob is anyone's bytes: so
 * nothing raw may run there. Raw bytes as GitHub serves them: images as what they are (so a README's images render), text as
 * `text/plain; charset=utf-8` whatever its extension (an .html or a .sh shows, never runs), other
 * binaries as an octet stream. Nothing raw may run: no sniffing, and a sandboxing CSP (which also
 * keeps an SVG opened directly from running script).
 */
/**
 * A sandboxed document with nothing to load: no script runs, and an HTML or SVG file can't pull
 * anything in or beacon anything out (plat-d1). Images may still show their own bytes and data.
 */
export const RAW_CSP =
  "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";

export function rawHeaders(
  path: string,
  oid: string,
  binary: boolean,
  session: boolean,
): Record<string, string> {
  const image = IMAGE_TYPES[extension(path)];
  return {
    "content-type":
      image ??
      (binary ? "application/octet-stream" : "text/plain; charset=utf-8"),
    // Bytes that are neither an image nor text download, never render.
    ...(image === undefined && binary
      ? { "content-disposition": "attachment" }
      : {}),
    "x-content-type-options": "nosniff",
    // Other sites can't embed a private file through a signed-in viewer's cookie.
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy": RAW_CSP,
    // What a signed-in viewer reads may be private: no shared cache keeps it. A signed-out read
    // revalidates every time (a 304 by the oid's ETag), so an edge that caches by extension and
    // ignores Vary never serves a file after its repository turns private or the file is deleted.
    "cache-control": session ? "private" : "no-cache",
    vary: "Cookie",
    etag: `"${oid}"`,
  };
}

/**
 * A raw file's response: its first chunks are read until BINARY_PEEK bytes (or the end) to tell
 * text from binary, then given back ahead of the rest, which streams as it comes. So web holds at
 * most BINARY_PEEK bytes plus one chunk, whatever the file's size. Images aren't peeked, and pass
 * through as repo's own stream.
 */
export async function rawResponse(
  body: CodeBytes,
  path: string,
  oid: string,
  session: boolean,
): Promise<Response> {
  if (IMAGE_TYPES[extension(path)] !== undefined)
    return new Response(bodyOf(body), {
      headers: rawHeaders(path, oid, false, session),
    });
  const reader = body.getReader();
  const head: Uint8Array[] = [];
  let seen = 0;
  let binary = false;
  let done = false;
  while (seen < BINARY_PEEK && !binary) {
    const r = await reader.read();
    if (r.done || r.value === undefined) {
      done = true;
      break;
    }
    head.push(r.value);
    binary = r.value.subarray(0, BINARY_PEEK - seen).includes(0);
    seen += r.value.byteLength;
  }
  const rest = streamFrom(reader, head, done);
  return new Response(rest, {
    headers: rawHeaders(path, oid, binary, session),
  });
}

/** An archive's short name for a ref: the branch or tag name, or the oid's first 7; filename-safe. */
export function shortRef(ref: string, oid: string): string {
  const n = ref.replace(/^refs\/(heads|tags)\//, "");
  return (n === oid ? oid.slice(0, 7) : n).replace(/[^A-Za-z0-9._-]+/g, "-");
}
