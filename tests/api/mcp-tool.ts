// One MCP tool call, as a signed-in caller makes it (POST /mcp, JSON-RPC): for the suites whose
// reads the API leaves to MCP (the board, a conversation: docs/api/issues.md).
import type { Helpers } from "./types.ts";

/** A tool's answer: the HTTP status, its structured content, whether it refused, and its text. */
export interface ToolAnswer<S> {
  status: number;
  structured: S;
  isError: boolean;
  text: string;
}

const MODERN = "2026-07-28";

export async function mcpTool<S = unknown>(
  t: Helpers,
  as: { token: string },
  name: string,
  args: Record<string, unknown>,
): Promise<ToolAnswer<S>> {
  const r = await t.call<{
    result?: {
      content?: { text?: string }[];
      structuredContent?: S;
      isError?: boolean;
    };
    error?: { message?: string };
  } | null>("POST", "/mcp", {
    auth: t.bearer(as),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": MODERN,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    raw: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const res = r.json?.result;
  return {
    status: r.status,
    structured: res?.structuredContent as S,
    isError: res?.isError === true || r.json?.error !== undefined,
    text: res?.content?.[0]?.text ?? r.json?.error?.message ?? r.text,
  };
}
