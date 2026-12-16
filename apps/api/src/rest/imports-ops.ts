// Imports (docs/api/repositories.md "Imports"): a repository's history from a pack or a git bundle
// of any size, uploaded in parts, then checked and applied like a push. Each route is the caller
// (CALLER_CALLS) and one RepoService call on S(api, imports) acting on the caller's seal
// (@githost/repo/imports-client); RepoService and the Repo object do the rest, and a part's bytes
// stream through without api holding them.
//
//   POST /api/repos/:owner/:repo/imports                 {size} → 201 {id, size, partSize, parts, direct}
//   GET  /api/repos/:owner/:repo/imports/:id/parts/:n    → {partNumber, method, bytes, url, expires}
//   PUT  /api/repos/:owner/:repo/imports/:id/parts/:n    the part → {partNumber, etag}
//   POST /api/repos/:owner/:repo/imports/:id/complete    {parts, updates?} → {results}
//
// The flat form, /api/repos/:repo/imports/…, names an acceptance repository, as git's does.
import { HttpError } from "@githost/lib/http-error";
import * as ImportsClient from "@githost/repo/imports-client";
import { serviceClaim } from "../claims/service-claims.ts";
import { json } from "./rest-http.ts";
import { callerOf, WRITE_METER, type RestCall } from "./rest-ops.ts";

/** A part's most bytes (repo's imports.ts PART): checked here too, before anything is sent. */
const PART = 64 << 20;

/** start's body at most: {size}. */
const MAX_START = 1024;

/** complete's body at most: 10,000 parts' {partNumber, etag} and 5,000 updates fit well under it. */
const MAX_COMPLETE = 2 << 20;

/**
 * `body` as text when it's at most `max` bytes; undefined past it, read no further. A chunked body
 * has no length to refuse up front, so it's counted as it arrives, never buffered past the cap.
 */
async function textAtMost(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<string | undefined> {
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const notAllowed = (): HttpError =>
  new HttpError({ status: 405, type: "method", message: "Method Not Allowed" });

/** The caller's access to RepoService's imports: 401 for a stranger. */
async function access(call: RestCall): Promise<ImportsClient.ImportsAccess> {
  const caller = await callerOf(call, WRITE_METER);
  if (caller.seal === undefined)
    throw new HttpError({
      status: 401,
      type: "requires_authentication",
      message: "Requires authentication",
    });
  return {
    RepoService: call.env.RepoService,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "imports",
        acting: { kind: "on", seal: caller.seal },
        rid: caller.rid,
      },
      caller.now,
    ),
  };
}

/** `rest`: the segments after `imports`. */
async function importsRoute(
  call: RestCall,
  owner: string,
  name: string,
  rest: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const [id, what, n] = rest;
  if (id === undefined) {
    if (method !== "POST") throw notAllowed();
    // The caller first (401 before anything else). Then the upload's size, declared up front: it's
    // reserved against the owner's storage now, and the parts must make exactly it.
    const a = await access(call);
    const text = await textAtMost(call.request.body, MAX_START);
    let size: unknown;
    try {
      const body: unknown = JSON.parse(text ?? "");
      size =
        typeof body === "object" && body !== null && "size" in body
          ? body.size
          : undefined;
    } catch {
      size = undefined;
    }
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "size: the upload's bytes, a positive integer",
      });
    return json(await ImportsClient.start(a, owner, name, size), 201);
  }
  if (what === "parts" && n !== undefined && rest.length === 3) {
    const part = Number(n);
    if (!/^[1-9]\d{0,4}$/.test(n) || part > 10_000)
      throw new HttpError({
        status: 400,
        type: "validation",
        message: "part number must be 1..10000",
      });
    if (method === "GET")
      return json(
        await ImportsClient.partUrl(await access(call), owner, name, id, part),
      );
    if (method === "PUT") {
      const length = call.request.headers.get("content-length") ?? "";
      const bytes = /^\d{1,11}$/.test(length) ? Number(length) : NaN;
      const body = call.request.body;
      if (bytes > PART)
        throw new HttpError({
          status: 413,
          type: "too-large",
          message: `a part is at most ${String(PART)} bytes`,
        });
      if (body === null || !(bytes > 0))
        throw new HttpError({
          status: 411,
          type: "length-required",
          message: `a part of 1..${String(PART)} bytes with a Content-Length is required`,
        });
      return json(
        await ImportsClient.putPart(
          await access(call),
          owner,
          name,
          id,
          part,
          bytes,
          body,
        ),
      );
    }
    throw notAllowed();
  }
  if (what === "complete" && rest.length === 2) {
    if (method !== "POST") throw notAllowed();
    const declared = Number(call.request.headers.get("content-length") ?? 0);
    const text =
      declared > MAX_COMPLETE
        ? undefined
        : await textAtMost(call.request.body, MAX_COMPLETE);
    if (text === undefined)
      throw new HttpError({
        status: 413,
        type: "too-large",
        message: `complete's body is at most ${String(MAX_COMPLETE)} bytes`,
      });
    const a = await access(call);
    const answer = await ImportsClient.complete(a, owner, name, id, text);
    return new Response(answer.body, {
      status: answer.status,
      headers: { "Content-Type": "application/json" },
    });
  }
  throw notFound();
}

export { importsRoute };
