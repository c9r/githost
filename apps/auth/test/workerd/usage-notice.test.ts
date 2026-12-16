// A payer's CI minutes crossing its plan's 80% (the githost-usage-notice consumer): its Account
// records the notice once per metric, level and period, in main's words, and refuses another
// Tenant's crossing.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type * as Inbound from "@githost/lib/inbound";
import * as NoticeClient from "../../src/notice/notice-client.ts";
import { usageNoticeOne } from "../../src/notice/notice-queue.ts";
import { signService } from "../../src/sign.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, principalSeal, stubOf } from "./replay.ts";

async function titles(): Promise<string[]> {
  const res = await stubOf("person").fetch("https://auth/notices", {
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
    },
  });
  const body: unknown = await res.json();
  const list: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "notices")
      : undefined;
  return Array.isArray(list)
    ? list.map((n: unknown) =>
        String(
          typeof n === "object" && n !== null ? Reflect.get(n, "title") : "",
        ),
      )
    : [];
}

describe("usage notices", () => {
  it("records a payer's CI crossing once, in main's words", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const message: Inbound.UsageNoticeMessage = {
      kind: "usage-notice",
      tenantId: ACCOUNTS.person,
      metric: "ci",
      period: "2026-12",
      level: 80,
      used: 1700,
      included: 2000,
      plan: "free",
      at: Date.UTC(2026, 11, 15),
    };
    const before = await titles();
    await usageNoticeOne(env, message);
    await usageNoticeOne(env, message);
    const after = await titles();
    expect(after.length).toBe(before.length + 1);
    expect(after[0]).toMatch(
      /: CI minutes 1700 of 2000 \(85%\) for December on the free plan\.$/,
    );
  });

  it("records each crossing of the plan's storage, in bytes for people", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const message: Inbound.UsageNoticeMessage = {
      kind: "usage-notice",
      tenantId: ACCOUNTS.person,
      metric: "storage",
      period: "2026-12",
      level: 80,
      used: 820_000_000,
      included: 1_000_000_000,
      plan: "Free",
      at: Date.UTC(2026, 11, 15),
    };
    const before = await titles();
    await usageNoticeOne(env, message);
    await usageNoticeOne(env, message);
    // Under, and over again the same month.
    await usageNoticeOne(env, { ...message, at: message.at + 60_000 });
    const after = await titles();
    expect(after.length).toBe(before.length + 2);
    expect(after[0]).toMatch(
      /: storage 820 MB of 1 GB \(82%\) on the Free plan\.$/,
    );
  });

  it("refuses another Tenant's crossing at this account", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "usage-notice",
      aud: ["auth"],
      acting: { for: ACCOUNTS.person },
      rid: crypto.randomUUID(),
    });
    const refused = NoticeClient.usageNotice(
      { AccountDomain: env.AccountDomain, token },
      { accountId: ACCOUNTS.admin },
      {
        kind: "usage-notice",
        tenantId: ACCOUNTS.person,
        metric: "ci",
        period: "2026-12",
        level: 100,
        used: 2000,
        included: 2000,
        plan: "free",
        at: Date.UTC(2026, 11, 15),
      },
    );
    await expect(refused).rejects.toMatchObject({ status: 422 });
  });
});
