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
import { engineDomain, engineService } from "../../src/engine-client.ts";
import type {
  CodeRequest,
  ConcatRequest,
  DeleteRequest,
  Granted,
  JobRequest,
  ListRequest,
  PutRequest,
  ReceiveHead,
  UploadPackHead,
} from "../../src/engine.ts";

interface Env {
  EngineDomain: DurableObjectNamespace;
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
        case "uploadPack": {
          const body: ReadableStream<Uint8Array> | null = req.body;
          if (body === null)
            throw new HttpError({ status: 400, message: "no body" });
          const r = await engineDomain.uploadPack(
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
          return Response.json({ ...r, lines: [...r.lines] });
        }
        case "code": {
          const r = await engineDomain.code(domain, head as CodeRequest);
          if (r.kind === "json") return Response.json(r);
          return new Response(r.body, { headers: { "x-oid": r.oid } });
        }
        case "startJob":
          return Response.json(
            await engineDomain.startJob(domain, head as JobRequest),
          );
        case "concat":
          return new Response(
            await engineService.concat(service, head as ConcatRequest),
          );
        case "tmp":
          return new Response(
            await engineService.tmp(service, head as Granted & { key: string }),
          );
        case "list":
          return Response.json(
            await engineService.list(service, head as ListRequest),
          );
        case "put":
          return Response.json(
            await engineService.put(
              service,
              head as Omit<PutRequest, "bytes">,
              new Uint8Array(await req.arrayBuffer()),
            ),
          );
        case "deleteKeys":
          return Response.json(
            await engineService.deleteKeys(service, head as DeleteRequest),
          );
        default:
          throw new HttpError({ status: 404, message: "no such call" });
      }
    } catch (e) {
      return toHttpErrorResponse(e);
    }
  },
};
