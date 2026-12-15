// Billing's units (src/billing): signature verification, Stripe's form encoding, when billing is
// on, what an event points at, and the Account DO's side (accept, queue, apply) with Stripe faked.
// End to end against stripe-mock and a real serve: tests/billing/run.ts.
import { constructed } from "./construct";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountStubByLogin } from "../src/env";
import { ACCOUNT_MIGRATIONS, type Account } from "../src/accounts/account";
import * as QueueOps from "../src/accounts/queue/queue-ops";
import * as QueueSql from "../src/accounts/queue/queue-sql";
import type * as Billing from "../src/billing/billing";
import * as BillingActor from "../src/billing/billing-actor";
import * as BillingOps from "../src/billing/billing-ops";
import * as BillingSql from "../src/billing/billing-sql";
import {
  formEncode,
  stripeConfig,
  type StripeConfig,
} from "../src/billing/billing-stripe";
import { billingRoutes, pointerOf } from "../src/billing/billing-service";
import * as BillingSignature from "../src/billing/billing-signature";
import { createAccount } from "../src/accounts/create";

const SECRET = "whsec_unit_test_secret";
const PLANS = JSON.stringify({
  default: "free",
  plans: {
    free: { label: "Free", limits: {} },
    paid: { label: "Paid", stripePrice: "price_paid", limits: {} },
  },
});
const onEnv = {
  ...env,
  PLANS,
  STRIPE_SECRET_KEY: "sk_test_x",
  STRIPE_WEBHOOK_SECRET: SECRET,
  STRIPE_API_BASE: "http://stripe.test",
} as typeof env;

afterEach(() => vi.restoreAllMocks());

describe("Stripe-Signature", () => {
  const body = '{"id":"evt_1","type":"customer.subscription.updated"}';
  const t = 1_800_000_000;

  it("accepts Stripe's own signature, and any matching v1 among several", async () => {
    const sig = await BillingSignature.sign(SECRET, body, t);
    expect(await BillingSignature.verify(SECRET, sig, body, t)).toEqual({
      ok: true,
      timestamp: t,
    });
    const v1 = sig.split(",")[1];
    expect(
      (
        await BillingSignature.verify(
          SECRET,
          `t=${t},v1=${"ab".repeat(32)},${v1},v0=00,x=y`,
          body,
          t + 299,
        )
      ).ok,
    ).toBe(true);
  });

  it("refuses a missing header, no v1, another secret, a changed body, and a timestamp outside five minutes", async () => {
    const sig = await BillingSignature.sign(SECRET, body, t);
    const cases: [string | null, string, number, string][] = [
      [null, body, t, "no Stripe-Signature header"],
      [`t=${t}`, body, t, "no v1 signature in Stripe-Signature"],
      [`v1=${"ab".repeat(32)}`, body, t, "no timestamp in Stripe-Signature"],
      [
        await BillingSignature.sign("whsec_other", body, t),
        body,
        t,
        "signature doesn't match",
      ],
      [sig, body.replace("updated", "deleted"), t, "signature doesn't match"],
      [sig, body, t + 301, "timestamp outside the tolerance"],
      [sig, body, t - 301, "timestamp outside the tolerance"],
      [sig.replace(`t=${t}`, `t=${t + 1}`), body, t, "signature doesn't match"],
    ];
    for (const [h, b, now, reason] of cases)
      expect(await BillingSignature.verify(SECRET, h, b, now)).toEqual({
        ok: false,
        reason,
      });
  });
});

describe("configuration", () => {
  it("encodes nested params as Stripe's forms do, leaving out nulls", () => {
    expect(
      decodeURIComponent(
        formEncode({
          mode: "subscription",
          line_items: [{ price: "p", quantity: 1 }],
          subscription_data: { metadata: { a: "b" } },
          configuration: null,
        }),
      ),
    ).toBe(
      "mode=subscription&line_items[0][price]=p&line_items[0][quantity]=1&subscription_data[metadata][a]=b",
    );
  });

  it("is on only with both secrets and a plan that has a Stripe price", () => {
    expect(stripeConfig(env)).toBeUndefined();
    const { STRIPE_WEBHOOK_SECRET: _secret, ...noSecret } = onEnv;
    expect(stripeConfig(noSecret)).toBeUndefined();
    const { PLANS: _plans, ...noPlans } = onEnv;
    expect(stripeConfig(noPlans)).toBeUndefined();
    expect(
      stripeConfig({
        ...onEnv,
        PLANS: JSON.stringify({
          default: "free",
          plans: { free: { label: "Free", limits: {} } },
        }),
      }),
    ).toBeUndefined();
    expect(stripeConfig(onEnv)?.apiBase).toBe("http://stripe.test");
    const { STRIPE_API_BASE: _base, ...noBase } = onEnv;
    expect(stripeConfig(noBase)?.apiBase).toBe("https://api.stripe.com");
  });

  it("without Stripe configured, every billing route is 404 and the Account DO has no billing", async () => {
    const routes: [string, string][] = [
      ["POST", "/api/billing/webhook"],
      ["GET", "/api/billing/accounts/x"],
      ["POST", "/api/billing/accounts/x/checkout"],
      ["POST", "/api/billing/accounts/x/portal"],
    ];
    for (const [m, p] of routes) {
      const url = new URL(`http://h${p}`);
      expect(
        (await billingRoutes(new Request(url, { method: m }), env, url)).status,
      ).toBe(404);
    }
    await createAccount(env, { login: "billing-off", type: "User" });
    const stub = await constructed(accountStubByLogin(env, "billing-off"));
    expect(await stub.billingView()).toBeNull();
    expect(
      await stub.acceptStripeEvent({
        id: "evt",
        type: "invoice.paid",
        customer: "cus",
        subscription: null,
        accountId: null,
      }),
    ).toEqual({ ok: false, status: 404, error: "billing is not configured" });
    expect(await stub.billingCancelForDeletion()).toEqual({
      ok: true,
      value: { canceled: [] },
    });
    // Its tables exist (every instance has the same schema) and stay empty.
    await runInDurableObject(stub, (_a: Account, state) => {
      expect(
        state.storage.sql
          .exec("SELECT 1 FROM billing UNION ALL SELECT 1 FROM account_queue")
          .toArray(),
      ).toEqual([]);
    });
  });
});

describe("what an event points at", () => {
  const meta = { githost_account: "ana", githost_account_id: "7" };
  it("finds the account in githost's metadata (or Checkout's client_reference_id) and the subscription to re-read", () => {
    const ev = (type: string, object: unknown) => ({
      id: "evt_1",
      type,
      data: { object },
    });
    expect(
      pointerOf(
        ev("customer.subscription.updated", {
          id: "sub_1",
          customer: "cus_1",
          metadata: meta,
        }),
      ),
    ).toEqual({
      login: "ana",
      ev: {
        id: "evt_1",
        type: "customer.subscription.updated",
        customer: "cus_1",
        subscription: "sub_1",
        accountId: "7",
      },
    });
    expect(
      pointerOf(
        ev("checkout.session.completed", {
          mode: "subscription",
          client_reference_id: "ana",
          customer: "cus_1",
          subscription: "sub_1",
          metadata: {},
        }),
      )?.ev.subscription,
    ).toBe("sub_1");
    expect(
      pointerOf(
        ev("checkout.session.completed", {
          mode: "payment",
          client_reference_id: "ana",
          customer: "cus_1",
        }),
      ),
    ).toBeUndefined();
    expect(
      pointerOf(
        ev("invoice.payment_failed", {
          customer: "cus_1",
          parent: {
            type: "subscription_details",
            subscription_details: { subscription: "sub_1", metadata: meta },
          },
        }),
      )?.ev,
    ).toEqual({
      id: "evt_1",
      type: "invoice.payment_failed",
      customer: "cus_1",
      subscription: "sub_1",
      accountId: "7",
    });
    expect(
      pointerOf(
        ev("customer.subscription.updated", {
          id: "sub_1",
          customer: "cus_1",
          metadata: {},
        }),
      ),
    ).toBeUndefined();
    expect(
      pointerOf(
        ev("customer.subscription.updated", {
          id: "sub_1",
          customer: "cus_1",
          metadata: { githost_account: "../x" },
        }),
      ),
    ).toBeUndefined();
  });
});

describe("the account's side", () => {
  /** Fake Stripe: subscriptions by id; every call recorded. */
  function fakeStripe(
    subs: Record<
      string,
      {
        customer: string;
        status: string;
        price: string;
        metadata?: Record<string, string>;
      }
    >,
  ) {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
        const id = /^\/v1\/subscriptions\/([^/]+)$/.exec(url.pathname)?.[1];
        const s = id === undefined ? undefined : subs[id];
        if (s === undefined)
          return new Response(JSON.stringify({ error: { message: "nope" } }), {
            status: id !== undefined ? 404 : 503,
          });
        return Response.json({
          id,
          customer: s.customer,
          status: s.status,
          metadata: s.metadata ?? {},
          cancel_at_period_end: false,
          cancel_at: null,
          created: 1,
          items: { data: [{ price: { id: s.price }, current_period_end: 2 }] },
        });
      },
    );
    return calls;
  }

  /** Notices the ops sent, as "event: title". */
  let notices: string[] = [];
  async function withAccount(
    login: string,
    fn: (
      access: Billing.Access,
      a: Account,
      state: DurableObjectState,
    ) => Promise<void>,
  ) {
    notices = [];
    await createAccount(env, { login, type: "User" });
    await runInDurableObject(
      await constructed(accountStubByLogin(env, login)),
      async (a: Account, state) => {
        const account = a.profile()!;
        const access: Billing.Access = {
          env: onEnv,
          sql: state.storage.sql,
          storage: state.storage,
          account,
          stripe: stripeConfig(onEnv) as StripeConfig,
          notice: async (title, event) =>
            void notices.push(event + ": " + title),
        };
        await fn(access, a, state);
      },
    );
  }
  const drain = (access: Billing.Access) =>
    QueueOps.drain(access, (message, row) =>
      BillingActor.receive(access, message as BillingActor.Message, row),
    );
  const plan = (access: Billing.Access) => BillingOps.view(access).plan;

  it("billing follows the queue, after plans, in the Account DO's migration list (append only)", () => {
    // Aspects added later append after billing (runners/1 did), so this checks the order these
    // entries were appended in, not that they stay last.
    const names = ACCOUNT_MIGRATIONS.map((m) => m.aspect + "/" + m.version);
    expect(names.indexOf("queue/1")).toBeGreaterThan(-1);
    expect(names.indexOf("billing/1")).toBe(names.indexOf("queue/1") + 1);
    expect(names.indexOf("plans/1")).toBeLessThan(names.indexOf("queue/1"));
  });

  it("accepts once, queues, and the drain applies Stripe's current state; repeats are duplicates", async () => {
    await withAccount("billing-life", async (access) => {
      const id = access.account.id;
      BillingSql.insert(access.sql, { accountId: id, customerId: "cus_life" });
      const subs = {
        sub_1: { customer: "cus_life", status: "active", price: "price_paid" },
      };
      const calls = fakeStripe(subs);
      const ev = {
        id: "evt_a",
        type: "customer.subscription.created",
        customer: "cus_life",
        subscription: "sub_1",
        accountId: String(id),
      };
      expect(BillingOps.acceptEvent(access, ev)).toEqual({ outcome: "queued" });
      expect(BillingOps.acceptEvent(access, ev)).toEqual({
        outcome: "duplicate",
      });
      expect(plan(access)).toBe("free");
      await drain(access);
      expect(plan(access)).toBe("paid");
      expect(calls).toEqual(["GET /v1/subscriptions/sub_1"]);
      expect(BillingSql.selectEvent(access.sql, id, "evt_a")?.outcome).toBe(
        "applied",
      );
      // An older event, delivered late, re-reads the current state: canceled, so free.
      subs.sub_1.status = "past_due";
      BillingOps.acceptEvent(access, {
        ...ev,
        id: "evt_fail",
        type: "invoice.payment_failed",
      });
      await drain(access);
      expect(plan(access)).toBe("paid");
      subs.sub_1.status = "canceled";
      BillingOps.acceptEvent(access, {
        ...ev,
        id: "evt_new",
        type: "customer.subscription.deleted",
      });
      BillingOps.acceptEvent(access, {
        ...ev,
        id: "evt_old",
        type: "customer.subscription.updated",
      });
      await drain(access);
      expect(plan(access)).toBe("free");
      // The people heard twice: the failure, and the lapse (the late event changed nothing, so no third).
      expect(notices).toEqual([
        "billing:billing-life:evt_fail: A payment for Paid failed. Stripe tries the card again over the next few days; update it under Billing to keep the plan.",
        "billing:billing-life:evt_new: The subscription to Paid has ended (canceled), so the account is on Free. Nothing was deleted.",
      ]);
      expect(QueueSql.nextScheduled(access.sql)).toBeNull();
    });
  });

  it("refuses another customer at acceptance, and another's subscription at the re-read", async () => {
    await withAccount("billing-refuse", async (access) => {
      const id = access.account.id;
      BillingSql.insert(access.sql, { accountId: id, customerId: "cus_mine" });
      fakeStripe({
        sub_theirs: {
          customer: "cus_theirs",
          status: "active",
          price: "price_paid",
        },
      });
      expect(
        BillingOps.acceptEvent(access, {
          id: "e1",
          type: "customer.subscription.updated",
          customer: "cus_theirs",
          subscription: "sub_theirs",
          accountId: null,
        }).outcome,
      ).toBe("refused");
      expect(
        BillingOps.acceptEvent(access, {
          id: "e2",
          type: "customer.subscription.updated",
          customer: "cus_mine",
          subscription: "sub_theirs",
          accountId: null,
        }).outcome,
      ).toBe("queued");
      await drain(access);
      expect(plan(access)).toBe("free");
      expect(BillingSql.selectEvent(access.sql, id, "e2")?.outcome).toBe(
        "refused: the subscription's customer isn't this account's",
      );
    });
  });

  it("Stripe unreachable: the message is rescheduled with backoff, not lost", async () => {
    await withAccount("billing-retry", async (access) => {
      const id = access.account.id;
      BillingSql.insert(access.sql, { accountId: id, customerId: "cus_r" });
      fakeStripe({});
      // The fake answers 503 for paths it doesn't know; make the subscription read one of them.
      expect(
        BillingOps.acceptEvent(access, {
          id: "e1",
          type: "invoice.paid",
          customer: "cus_r",
          subscription: "sub/unknown",
          accountId: null,
        }).outcome,
      ).toBe("queued");
      const t0 = Date.now();
      await drain(access);
      const row = access.sql
        .exec<{ attempts: number; scheduled: number }>(
          "SELECT attempts, scheduled FROM account_queue",
        )
        .one();
      expect(row.attempts).toBe(1);
      expect(row.scheduled).toBeGreaterThanOrEqual(t0 + 10_000);
      expect(await access.storage.getAlarm()).toBe(row.scheduled);
      expect(BillingSql.selectEvent(access.sql, id, "e1")?.outcome).toBe(
        "queued",
      );
    });
  });

  it("before an account is deleted, its entitled subscriptions are canceled in Stripe (DELETE), and the record stays", async () => {
    await withAccount("billing-delete", async (access) => {
      const id = access.account.id;
      BillingSql.insert(access.sql, { accountId: id, customerId: "cus_d" });
      const calls: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url,
          );
          calls.push(
            `${init?.method} ${url.pathname} ${new Headers(init?.headers).get("idempotency-key")}`,
          );
          return url.pathname.endsWith("sub_gone")
            ? Response.json(
                { error: { message: "No such subscription" } },
                { status: 404 },
              )
            : Response.json({ id: "x", status: "canceled" });
        },
      );
      const row = {
        accountId: id,
        priceId: "price_paid",
        cancelAtPeriodEnd: 0,
        currentPeriodEnd: null,
        created: 1,
        updatedAt: 1,
      };
      BillingSql.upsertSubscription(access.sql, {
        ...row,
        subscriptionId: "sub_live",
        status: "active",
      });
      BillingSql.upsertSubscription(access.sql, {
        ...row,
        subscriptionId: "sub_gone",
        status: "past_due",
      });
      BillingSql.upsertSubscription(access.sql, {
        ...row,
        subscriptionId: "sub_old",
        status: "canceled",
      });
      expect(
        (await BillingOps.cancelForDeletion(access)).canceled.sort(),
      ).toEqual(["sub_gone", "sub_live"]);
      expect(calls.sort()).toEqual([
        "DELETE /v1/subscriptions/sub_gone githost-cancel-sub_gone",
        "DELETE /v1/subscriptions/sub_live githost-cancel-sub_live",
      ]);
      expect(BillingSql.selectEntitled(access.sql, id)).toBeUndefined();
    });
  });

  it("the queue never moves the alarm later than it already is", async () => {
    await withAccount("billing-alarm", async (access) => {
      const soon = Date.now() + 1_000;
      await access.storage.setAlarm(soon);
      QueueSql.enqueue(
        access.sql,
        { type: "billing/apply-event" },
        { priority: 0, scheduled: Date.now() + 60_000 },
      );
      await QueueOps.scheduleNextAlarm(access);
      expect(await access.storage.getAlarm()).toBe(soon);
      await access.storage.deleteAlarm();
      await QueueOps.scheduleNextAlarm(access);
      expect(await access.storage.getAlarm()).toBeGreaterThan(soon);
    });
  });
});
