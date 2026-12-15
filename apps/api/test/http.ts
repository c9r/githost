// Calling api's service as a client would, for the tests: one request, handed to the service's
// handler with a world's bindings (test/fakes.ts).
import { env } from "cloudflare:workers";
import { handleApiRequest } from "../src/service.ts";
import type { FakeWorld } from "./fakes.ts";

const ORIGIN = "http://localhost:7800";

/** The acceptance interface's Authorization, with the pool's ACCEPTANCE_TOKEN. */
const ADMIN_AUTH = "Bearer " + env.ACCEPTANCE_TOKEN;

interface CallOptions {
  /** The Authorization header; undefined sends none. */
  readonly auth?: string | undefined;
  /** A JSON body. */
  readonly body?: unknown;
  /** The body as sent, in place of `body`. */
  readonly raw?: string | undefined;
  /** More request headers. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

interface CallAnswer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

/** For a request that isn't conditional: it has no late charge to make. */
const noLateCharge = (): void => {
  throw new Error("a late charge on a request that isn't conditional");
};

async function call(
  world: FakeWorld,
  method: string,
  path: string,
  o: CallOptions = {},
): Promise<CallAnswer> {
  const headers: Record<string, string> = {
    "cf-connecting-ip": "203.0.113.7",
    ...o.headers,
  };
  if (o.auth !== undefined) headers["authorization"] = o.auth;
  const text =
    o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
  if (text !== undefined) headers["content-type"] = "application/json";
  const late: Promise<void>[] = [];
  const r = await handleApiRequest(
    new Request(ORIGIN + path, {
      method,
      headers,
      ...(text === undefined ? {} : { body: text }),
    }),
    world.bindings,
    (work) => {
      late.push(work);
    },
  );
  await Promise.all(late);
  const answer = await r.text();
  return {
    status: r.status,
    headers: r.headers,
    // A JSON answer parsed; any other (a log's text) as it came.
    body:
      answer === ""
        ? null
        : (r.headers.get("content-type") ?? "").includes("json")
          ? JSON.parse(answer)
          : answer,
  };
}

export { ADMIN_AUTH, ORIGIN, call, noLateCharge };
