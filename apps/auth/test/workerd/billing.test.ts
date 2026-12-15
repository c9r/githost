// Billing beyond its fixtures: a person buys "team" through Checkout, Stripe's signed event moves
// the plan once the queue re-reads the subscription, a repeat is a duplicate, and an event that
// isn't the account's is refused. Stripe is test/fake-stripe.ts.
import {
  SELF,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as BillingSignature from "../../src/billing/billing-signature.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  stubOf,
} from "./replay.ts";

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

async function call(
  account: FixtureAccount,
  as: FixtureAccount,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal(as, "session")),
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** Stripe's delivery of `event`, signed with the pool's webhook secret (or `secret`). */
async function deliver(
  event: unknown,
  secret = "whsec_fixture",
): Promise<{ status: number; body: unknown }> {
  const payload = JSON.stringify(event);
  const response = await SELF.fetch("https://auth/billing/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Stripe-Signature": await BillingSignature.sign(
        secret,
        payload,
        Math.floor(Date.now() / 1000),
      ),
    },
    body: payload,
  });
  return { status: response.status, body: await response.json() };
}

function subscriptionEvent(
  id: string,
  type: string,
  status: string,
  accountId: number,
  customer = "cus_" + String(accountId),
): unknown {
  return {
    id,
    type,
    data: {
      object: {
        id: "sub_" + status + "_" + String(accountId),
        customer,
        metadata: { githost_account_id: String(accountId) },
      },
    },
  };
}

/** The `account/plan` limits the person's Tenant was delivered, in order. */
async function planFacts(): Promise<unknown[]> {
  const sent = await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person));
  return sent
    .filter((s) => s.path === "/replication/deliver")
    .flatMap((s) => {
      const events = field(s.body, "events");
      if (!Array.isArray(events)) return [];
      const list: unknown[] = events;
      return list;
    })
    .filter((e) => field(e, "type") === "account/plan")
    .map((e) => field(e, "limits", "plan"));
}

describe("billing", () => {
  it("buys a plan through Checkout, and Stripe's events move it", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const before = await call("person", "person", "GET", "/billing");
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      plan: "free",
      hasCustomer: false,
      subscription: null,
      paymentFailedAt: null,
    });
    // The operator's unlisted plan isn't offered; the default is.
    const plans = field(before.body, "plans");
    expect(
      Array.isArray(plans) ? plans.map((p) => field(p, "name")) : [],
    ).toEqual(["free"]);

    const checkout = await call(
      "person",
      "person",
      "POST",
      "/billing/checkout",
      {
        plan: "team",
        successUrl: "http://127.0.0.1/settings/billing?checkout=done",
        cancelUrl: "http://127.0.0.1/settings/billing?checkout=canceled",
      },
    );
    expect(checkout).toEqual({
      status: 201,
      body: {
        url:
          "https://checkout.stripe.test/cus_" +
          String(ACCOUNTS.person) +
          "/price_team",
      },
    });
    // The free plan has no price: nothing to buy.
    expect(
      (
        await call("person", "person", "POST", "/billing/checkout", {
          plan: "free",
          successUrl: "http://127.0.0.1/a",
          cancelUrl: "http://127.0.0.1/b",
        })
      ).status,
    ).toBe(422);

    const created = subscriptionEvent(
      "evt_1",
      "customer.subscription.created",
      "active",
      ACCOUNTS.person,
    );
    expect(await deliver(created)).toEqual({
      status: 200,
      body: { received: true, outcome: "queued" },
    });
    expect(await deliver(created)).toEqual({
      status: 200,
      body: { received: true, outcome: "duplicate" },
    });
    await runDurableObjectAlarm(stubOf("person"));
    const after = await call("person", "person", "GET", "/billing");
    expect(after.body).toMatchObject({
      plan: "team",
      hasCustomer: true,
      subscription: {
        status: "active",
        plan: "team",
        cancelAtPeriodEnd: false,
        currentPeriodEnd: 1_800_000_000,
      },
    });
    expect(await planFacts()).toEqual(["free", "team"]);

    // A failed payment shows; the subscription ending puts the account back on the default.
    const failed = await deliver({
      id: "evt_2",
      type: "invoice.payment_failed",
      data: {
        object: {
          customer: "cus_" + String(ACCOUNTS.person),
          parent: {
            subscription_details: {
              subscription: "sub_past_due_" + String(ACCOUNTS.person),
              metadata: { githost_account_id: String(ACCOUNTS.person) },
            },
          },
        },
      },
    });
    expect(field(failed.body, "outcome")).toBe("queued");
    await runDurableObjectAlarm(stubOf("person"));
    expect(
      typeof field(
        (await call("person", "person", "GET", "/billing")).body,
        "paymentFailedAt",
      ),
    ).toBe("number");
    // The subscriptions lapse: the account is back on the default plan, and its Tenant hears it.
    for (const status of ["active", "past_due"]) {
      const id = "sub_" + status + "_" + String(ACCOUNTS.person);
      await fetch("https://stripe.test/test/subscriptions/" + id, {
        method: "POST",
        body: JSON.stringify({ status: "canceled" }),
      });
      await deliver(
        subscriptionEvent(
          "evt_end_" + status,
          "customer.subscription.deleted",
          status,
          ACCOUNTS.person,
        ),
      );
      await runDurableObjectAlarm(stubOf("person"));
    }
    const lapsed = await call("person", "person", "GET", "/billing");
    expect(lapsed.body).toMatchObject({
      plan: "free",
      subscription: { status: "canceled" },
    });
    expect(await planFacts()).toEqual(["free", "team", "free"]);
    // The person heard both: the failed payment, then the lapse, newest first.
    const notices = await call("person", "person", "GET", "/notices");
    const titles = field(notices.body, "notices");
    expect(
      Array.isArray(titles)
        ? titles.map((n) => String(field(n, "title")).slice(0, 26))
        : [],
    ).toEqual(["The subscription to Team h", "A payment for Team failed."]);
    expect(
      field(
        (await call("person", "person", "GET", "/notice")).body,
        "notice",
        "url",
      ),
    ).toBe("/settings/billing");
    expect((await call("person", "agent", "GET", "/notice")).status).toBe(403);
    // Each notice reached the person's Inbox as its own AccountNotice thread.
    await runDurableObjectAlarm(stubOf("person"));
    const delivered = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    )
      .filter((d) => d.path === "/deliver")
      .map((d) => [field(d.body, "subject", "type"), field(d.body, "reason")]);
    expect(delivered).toEqual([
      ["AccountNotice", "account"],
      ["AccountNotice", "account"],
    ]);
  });

  it("refuses an event that isn't the account's, a bad signature, and others' reads", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    // No customer recorded yet: refused, and recorded so a repeat is a duplicate.
    const early = await deliver(
      subscriptionEvent(
        "evt_9",
        "customer.subscription.created",
        "active",
        ACCOUNTS.person,
      ),
    );
    expect(field(early.body, "outcome")).toBe("refused");
    await call("person", "person", "POST", "/billing/checkout", {
      plan: "team",
      successUrl: "http://127.0.0.1/a",
      cancelUrl: "http://127.0.0.1/b",
    });
    const another = await deliver(
      subscriptionEvent(
        "evt_10",
        "customer.subscription.created",
        "active",
        ACCOUNTS.person,
        "cus_someone_else",
      ),
    );
    expect(field(another.body, "outcome")).toBe("refused");
    expect(
      (
        await deliver(
          subscriptionEvent(
            "evt_11",
            "customer.subscription.created",
            "active",
            ACCOUNTS.person,
          ),
          "whsec_wrong",
        )
      ).status,
    ).toBe(400);
    expect(
      field(
        (
          await deliver({
            id: "evt_12",
            type: "charge.refunded",
            data: { object: {} },
          })
        ).body,
        "outcome",
      ),
    ).toBe("ignored");

    // Someone else, and the person's agent, see no billing at all.
    expect((await construct("stranger")).status).toBe(201);
    expect((await call("person", "stranger", "GET", "/billing")).status).toBe(
      404,
    );
    expect((await construct("agent")).status).toBe(201);
    expect((await call("person", "agent", "GET", "/billing")).status).toBe(404);
  });

  it("is an organization's owners' to manage", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    expect((await call("org", "person", "GET", "/billing")).status).toBe(200);
    const portal = await call("org", "person", "POST", "/billing/portal", {
      returnUrl: "http://127.0.0.1/orgs/octo-org/settings",
    });
    // No customer until a first checkout.
    expect(portal.status).toBe(409);
    await call("org", "person", "POST", "/billing/checkout", {
      plan: "team",
      successUrl: "http://127.0.0.1/a",
      cancelUrl: "http://127.0.0.1/b",
    });
    expect(
      await call("org", "person", "POST", "/billing/portal", {
        returnUrl: "http://127.0.0.1/orgs/octo-org/settings",
      }),
    ).toEqual({
      status: 201,
      body: { url: "https://billing.stripe.test/cus_" + String(ACCOUNTS.org) },
    });
  });

  it("delivers an organization's notice to every owner, a page at a time", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    // Nine more owners than the person: two pages.
    const others = Array.from({ length: 9 }, (_, i) => 9000 + i);
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        const owners = (await state.storage.get<number[]>("owners")) ?? [];
        await state.storage.put("owners", [...owners, ...others]);
      },
    );
    // A failed payment at the org: its notice goes to every owner.
    await call("org", "person", "POST", "/billing/checkout", {
      plan: "team",
      successUrl: "http://127.0.0.1/a",
      cancelUrl: "http://127.0.0.1/b",
    });
    const failed = await deliver({
      id: "evt_org",
      type: "invoice.payment_failed",
      data: {
        object: {
          customer: "cus_" + String(ACCOUNTS.org),
          parent: {
            subscription_details: {
              subscription: "sub_past_due_" + String(ACCOUNTS.org),
              metadata: { githost_account_id: String(ACCOUNTS.org) },
            },
          },
        },
      },
    });
    expect(field(failed.body, "outcome")).toBe("queued");
    // The event, then the notice's two pages (each alarm drains what is due).
    for (let i = 0; i < 4; i++) await runDurableObjectAlarm(stubOf("org"));
    for (const id of [ACCOUNTS.person, ...others]) {
      const sent = (await sentTo(env.InboxDomain, "i" + String(id))).filter(
        (d) => d.path === "/deliver",
      );
      expect(sent.map((d) => field(d.body, "event"))).toEqual([
        "notice:" + String(ACCOUNTS.org) + ":billing:evt_org",
      ]);
    }
  });
});
