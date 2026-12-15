// The MCP server's Host rule (src/mcp/mcp.ts, refusedOrigin): githost's own host only, so a
// DNS-rebinding page can't borrow a local instance; a loopback public origin answers its other
// loopback names on the same port.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { refusedOrigin } from "../src/mcp/mcp";

const call = (publicOrigin: string, url: string, origin?: string) =>
  refusedOrigin(
    new Request(url, {
      method: "POST",
      headers: origin !== undefined ? { origin } : {},
    }),
    { ...env, PUBLIC_ORIGIN: publicOrigin },
    new URL(url),
  );

describe("the MCP server's host", () => {
  it("a loopback public origin answers its other loopback names on the same port", () => {
    expect(
      call("http://localhost:7800", "http://localhost:7800/mcp"),
    ).toBeNull();
    expect(
      call("http://localhost:7800", "http://127.0.0.1:7800/mcp"),
    ).toBeNull();
    expect(call("http://localhost:7800", "http://[::1]:7800/mcp")).toBeNull();
    expect(
      call("http://127.0.0.1:7800", "http://localhost:7800/mcp"),
    ).toBeNull();
  });

  it("refuses another port, a rebinding page's hostname, and a non-loopback alias", () => {
    expect(call("http://localhost:7800", "http://127.0.0.1:7801/mcp")).toBe(
      "wrong host",
    );
    expect(call("http://localhost:7800", "http://evil.example:7800/mcp")).toBe(
      "wrong host",
    );
    expect(call("https://git.example.com", "http://127.0.0.1:7800/mcp")).toBe(
      "wrong host",
    );
    expect(
      call("https://git.example.com", "https://git.example.com/mcp"),
    ).toBeNull();
  });

  it("a browser page from another origin is refused whatever the host", () => {
    expect(
      call(
        "http://localhost:7800",
        "http://127.0.0.1:7800/mcp",
        "http://evil.example",
      ),
    ).toBe("this origin may not call githost's MCP server");
  });
});
