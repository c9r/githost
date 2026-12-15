// Imports (docs/api/repositories.md "Imports"): a repository's history from a pack or a git bundle
// of any size, uploaded in parts, then checked and applied like a push. Each route is the caller
// (CALLER_CALLS) and one RepoService call on S(api, imports) acting on the caller's seal
// (@githost/repo/imports-client); RepoService and the Repo object do the rest, and a part's bytes
// stream through without api holding them.
//
//   POST /api/repos/:owner/:repo/imports                 → 201 {id, partSize, direct}
//   GET  /api/repos/:owner/:repo/imports/:id/parts/:n    → {partNumber, method, url, expires}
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

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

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
    if (method !== "POST") throw notFound();
    return json(
      await ImportsClient.start(await access(call), owner, name),
      201,
    );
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
      if (body === null || !(bytes > 0 && bytes <= PART))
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
    throw notFound();
  }
  if (what === "complete" && rest.length === 2 && method === "POST") {
    const a = await access(call);
    const answer = await ImportsClient.complete(
      a,
      owner,
      name,
      id,
      await call.request.text(),
    );
    return new Response(answer.body, {
      status: answer.status,
      headers: { "Content-Type": "application/json" },
    });
  }
  throw notFound();
}

export { importsRoute };
