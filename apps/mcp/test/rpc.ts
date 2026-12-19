// Calling mcp's service as a client would, for the tests: one JSON-RPC request to POST /mcp, handed
// to the service's handler with a world's bindings (test/fakes.ts).
import { handleMcpRequest } from "../src/service.ts";
import { MODERN, PV_META } from "../src/transport/transport.ts";
import type { FakeWorld } from "./fakes.ts";

const ORIGIN = "http://localhost:7800";

interface RpcOptions {
  /** The bearer; null sends no Authorization. */
  readonly token: string | null;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
  /** 2026-07-28 with its headers and `_meta` (the default), or a 2025 client's request. */
  readonly modern?: boolean | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** The body as sent, in place of the message. */
  readonly raw?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly httpMethod?: string | undefined;
  readonly ip?: string | undefined;
  /** Where it's sent: ORIGIN unless given (mcp.<host>, say). */
  readonly origin?: string | undefined;
}

interface RpcAnswer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A field of a JSON value by path, or undefined. */
function at(value: unknown, ...path: readonly (string | number)[]): unknown {
  let v = value;
  for (const k of path) {
    if (typeof k === "number") v = Array.isArray(v) ? v[k] : undefined;
    else v = isRecord(v) ? v[k] : undefined;
  }
  return v;
}

async function rpc(world: FakeWorld, o: RpcOptions): Promise<RpcAnswer> {
  const modern = o.modern ?? true;
  const params = {
    ...o.params,
    ...(modern && o.method !== "initialize"
      ? {
          _meta: {
            [PV_META]: MODERN,
            ...(isRecord(o.params?._meta) ? o.params._meta : {}),
          },
        }
      : {}),
  };
  const name = o.params?.name ?? o.params?.uri;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cf-connecting-ip": o.ip ?? "203.0.113.7",
    ...(o.token === null ? {} : { authorization: "Bearer " + o.token }),
    ...(modern && o.method !== "initialize"
      ? {
          "mcp-protocol-version": MODERN,
          "mcp-method": o.method,
          ...(typeof name === "string" ? { "mcp-name": name } : {}),
        }
      : {}),
    ...(o.sessionId === undefined ? {} : { "mcp-session-id": o.sessionId }),
    ...o.headers,
  };
  const httpMethod = o.httpMethod ?? "POST";
  const response = await handleMcpRequest(
    new Request((o.origin ?? ORIGIN) + "/mcp", {
      method: httpMethod,
      headers,
      ...(httpMethod === "POST"
        ? {
            body:
              o.raw ??
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: o.method,
                params,
              }),
          }
        : {}),
    }),
    world.bindings,
  );
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** A tool call's result, by the tool's name and arguments. */
async function callTool(
  world: FakeWorld,
  token: string,
  name: string,
  args: Readonly<Record<string, unknown>>,
  more: Partial<RpcOptions> = {},
): Promise<RpcAnswer> {
  return await rpc(world, {
    ...more,
    token,
    method: "tools/call",
    params: { ...more.params, name, arguments: args },
  });
}

export type { RpcAnswer, RpcOptions };
export { ORIGIN, at, callTool, isRecord, rpc };
