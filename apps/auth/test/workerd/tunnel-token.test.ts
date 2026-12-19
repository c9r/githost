// A codespace's tunnel tokens (tunnel-token.ts): each opens for its own purpose and agent only, and
// only until it expires; nothing altered, truncated or re-signed opens.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  TUNNEL_TOKEN_MS,
  mintTunnelToken,
  verifyTunnelToken,
} from "../../src/session/tunnel-token.ts";

const NOW = 1_800_000_000_000;
const AGENT = 1_099_511_630_193;
const PERSON = 42;

describe("tunnel tokens", () => {
  it("open for their purpose and agent, naming the person they were minted for", async () => {
    const { token, exp } = await mintTunnelToken(
      env.SERVICE_KEYS,
      { purpose: "ports", agentId: AGENT, by: PERSON },
      NOW,
    );
    expect(exp).toBe(NOW + TUNNEL_TOKEN_MS);
    expect(token.startsWith("ght1.")).toBe(true);
    expect(
      await verifyTunnelToken(
        env.SERVICE_KEYS,
        token,
        { purpose: "ports", agentId: AGENT },
        NOW + 60_000,
      ),
    ).toEqual({ purpose: "ports", agentId: AGENT, by: PERSON, exp });
  });

  it("don't open for another purpose, another agent, or once expired", async () => {
    const { token } = await mintTunnelToken(
      env.SERVICE_KEYS,
      { purpose: "connect", agentId: AGENT, by: PERSON },
      NOW,
    );
    const open = (purpose: "connect" | "ports", agentId: number, at: number) =>
      verifyTunnelToken(env.SERVICE_KEYS, token, { purpose, agentId }, at);
    expect(await open("connect", AGENT, NOW)).toBeDefined();
    expect(await open("ports", AGENT, NOW)).toBeUndefined();
    expect(await open("connect", AGENT + 1, NOW)).toBeUndefined();
    expect(
      await open("connect", AGENT, NOW + TUNNEL_TOKEN_MS + 31_000),
    ).toBeUndefined();
  });

  it("don't open altered, re-signed or malformed", async () => {
    const { token } = await mintTunnelToken(
      env.SERVICE_KEYS,
      { purpose: "ports", agentId: AGENT, by: PERSON },
      NOW,
    );
    const [, payload, signature] = token.split(".");
    const body: unknown = JSON.parse(
      atob(payload!.replace(/-/g, "+").replace(/_/g, "/")),
    );
    const forged = btoa(
      JSON.stringify(Object.assign({}, body, { b: PERSON + 1 })),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const other = await mintTunnelToken(
      env.SERVICE_KEYS,
      { purpose: "ports", agentId: AGENT, by: PERSON + 1 },
      NOW,
    );
    const cases = [
      `ght1.${forged}.${signature}`,
      `ght1.${payload}.${other.token.split(".")[2]}`,
      `ght1.${payload}`,
      `ght1.${payload}.${signature}.x`,
      `ght2.${payload}.${signature}`,
      token + "A".repeat(512),
      "",
    ];
    for (const bad of cases)
      expect(
        await verifyTunnelToken(
          env.SERVICE_KEYS,
          bad,
          { purpose: "ports", agentId: AGENT },
          NOW,
        ),
      ).toBeUndefined();
  });
});
