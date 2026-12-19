// A Worker for engine-client.test.ts: it binds the engine Worker as repo does (EngineDomain and
// EngineService) and makes each call through engine-client.ts, so the clients run in workerd
// against the real Domain and service. `x-call` names the call, `x-head` carries its JSON
// argument, and the request body is the stream a call pipes. JSON answers come back as JSON;
// streams come back as their bytes.
import type {
  DurableObjectNamespace,
  Fetcher,
} from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import {
  engineDomain,
  engineReader,
  engineService,
} from "../../src/engine-client.ts";
import type {
  AdoptRequest,
  CodeRequest,
  ConcatRequest,
  DeleteRequest,
  ImportRequest,
  JobRequest,
  ListRequest,
  PutRequest,
  ReceiveHead,
  ReviveRequest,
  SearchCodeRequest,
  UploadPackHead,
} from "../../src/engine.ts";

interface Env {
  EngineDomain: DurableObjectNamespace;
  EngineReader: DurableObjectNamespace;
  EngineService: Fetcher;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      const head: unknown = JSON.parse(req.headers.get("x-head") ?? "null");
      const domain = { EngineDomain: env.EngineDomain };
      const service = { EngineService: env.EngineService };
      switch (req.headers.get("x-call")) {
        case "receivePack":
          return Response.json(
            await engineDomain.receivePack(
              domain,
              head as ReceiveHead,
              req.body,
            ),
          );
        case "uploadPack":
        case "readerUploadPack": {
          const body: ReadableStream<Uint8Array> | null = req.body;
          if (body === null)
            throw new HttpError({ status: 400, message: "no body" });
          const r =
            req.headers.get("x-call") === "readerUploadPack"
              ? await engineReader.uploadPack(
                  { EngineReader: env.EngineReader },
                  req.headers.get("x-reader") ?? "reader-0",
                  head as UploadPackHead,
                  body,
                  req.headers.get("x-last") === "1",
                )
              : await engineDomain.uploadPack(
                  domain,
                  head as UploadPackHead,
                  body,
                );
          if (r.kind === "whole")
            return new Response(r.body, {
              headers: {
                "x-kind": "whole",
                "x-forgotten": JSON.stringify(r.forgotten),
              },
            });
          if (r.kind === "flight")
            return new Response(null, {
              headers: {
                "x-kind": "flight",
                "x-lines": JSON.stringify([...r.lines]),
                "x-sideband": String(r.sideband),
                "x-flight": JSON.stringify(r.flight),
                "x-forgotten": JSON.stringify(r.forgotten),
              },
            });
          // The pack as the body, still streaming; the lines before it in a header.
          return new Response(r.pack, {
            headers: {
              "x-kind": "stream",
              "x-lines": JSON.stringify([...r.lines]),
              "x-sideband": String(r.sideband),
              "x-forgotten": JSON.stringify(r.forgotten),
            },
          });
        }
        case "code": {
          const r = await engineDomain.code(domain, head as CodeRequest);
          if (r.kind === "json") return Response.json(r);
          return new Response(r.body, { headers: { "x-oid": r.oid } });
        }
        case "adopt":
          return Response.json(
            await engineDomain.adopt(domain, head as AdoptRequest),
          );
        case "importPack":
          return Response.json(
            await engineDomain.importPack(domain, head as ImportRequest),
          );
        case "startJob":
          return Response.json(
            await engineDomain.startJob(domain, head as JobRequest),
          );
        case "searchCode":
          return Response.json(
            await engineDomain.searchCode(domain, head as SearchCodeRequest),
          );
        case "concat":
          return new Response(
            await engineService.concat(service, head as ConcatRequest),
          );
        case "putFramed": {
          // A put as the wire carries it, with the head's `bytes` as given: not the client's
          // (which always declares the body's own length), so a wrong length reaches the route.
          const json = new TextEncoder().encode(JSON.stringify(head));
          const body = new Uint8Array(await req.arrayBuffer());
          const framed = new Uint8Array(4 + json.byteLength + body.byteLength);
          new DataView(framed.buffer).setUint32(0, json.byteLength);
          framed.set(json, 4);
          framed.set(body, 4 + json.byteLength);
          const res = await env.EngineService.fetch(
            "https://engine/packs/put",
            {
              method: "POST",
              body: framed,
            },
          );
          return new Response(await res.arrayBuffer(), { status: res.status });
        }
        case "list":
          return Response.json(
            await engineService.list(service, head as ListRequest),
          );
        case "put": {
          // `x-index`: the body's first that many bytes are the pack's index, the rest the pack.
          const body = new Uint8Array(await req.arrayBuffer());
          const n = Number(req.headers.get("x-index") ?? "0");
          return Response.json(
            await engineService.put(
              service,
              head as Omit<PutRequest, "bytes" | "index">,
              body.subarray(n),
              n > 0 ? body.subarray(0, n) : undefined,
            ),
          );
        }
        case "deleteKeys":
          return Response.json(
            await engineService.deleteKeys(service, head as DeleteRequest),
          );
        case "revive":
          return Response.json(
            await engineDomain.revive(domain, head as ReviveRequest),
          );
        default:
          throw new HttpError({ status: 404, message: "no such call" });
      }
    } catch (e) {
      return toHttpErrorResponse(e);
    }
  },
};
