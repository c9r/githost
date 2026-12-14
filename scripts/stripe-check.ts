#!/usr/bin/env node
// The owner's check of billing against a real Stripe account, in test mode (docs/selfhost/deploy.md
// "Billing with Stripe"). One command:
//
//   STRIPE_TEST_KEY=sk_test_… node scripts/stripe-check.ts [--interactive]
//
// It starts githost locally with billing on, and the Stripe CLI's `stripe listen` forwarding the
// account's test-mode webhooks to it (tests/billing/fetch-pinned.ts fetches the pinned CLI), then:
//   1. finds or makes a test product and monthly price (lookup key githost_check_paid) for a "paid" plan;
//   2. signs up a person and starts Checkout: githost makes the customer and the Checkout Session
//      in Stripe, and the session names the account;
//   3. pays: by default the script subscribes the recorded customer through the API with Stripe's
//      test card (pm_card_visa), as Checkout would; with --interactive it prints the Checkout URL
//      for you to pay in a browser with 4242 4242 4242 4242;
//   4. waits for Stripe's real, signed webhooks to move the account to the paid plan;
//   5. opens a customer portal session (needs the portal's default configuration saved once:
//      Dashboard → Settings → Billing → Customer portal, in test mode);
//   6. cancels the subscription in Stripe and waits for the account to fall back to the free plan;
//   7. deletes the test customer.
// It refuses anything but a test-mode key. Nothing here is billed. Exit 0 iff every step passes.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { servePort } from "../tests/port.ts";
import { toolPath } from "../tests/billing/fetch-pinned.ts";
import { serveSlot } from "./serve-slots.ts";

/** What this script reads of Stripe's responses. */
interface StripeObject {
  id: string;
  mode?: string;
  client_reference_id?: string;
  /** Stripe sends null for a session with no customer yet. */
  customer?: string | null | undefined;
  data?: { id: string }[];
  settings?: { dashboard?: { display_name?: string } };
  error?: { message?: string };
}
/** What this script reads of githost's JSON responses. */
interface Reply {
  name: string;
  token: string;
  id: string | number;
  url: string;
  plan?: string;
  hasCustomer?: boolean;
  subscription?: { status?: string; currentPeriodEnd: number };
}

const KEY = process.env.STRIPE_TEST_KEY ?? "";
if (!/^(sk|rk)_test_/.test(KEY)) {
  console.error(
    "usage: STRIPE_TEST_KEY=sk_test_… node scripts/stripe-check.ts [--interactive]\n(a test-mode secret key from Dashboard → Developers → API keys; live keys are refused)",
  );
  process.exit(2);
}
const INTERACTIVE = process.argv.includes("--interactive");
const EVENTS = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_failed",
];
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "githost-stripe-check-"));
const pids: [number, boolean][] = [];
const cleanups: (() => Promise<unknown>)[] = [];
process.on("exit", () => {
  for (const [pid, group] of pids)
    try {
      process.kill(group ? -pid : pid, "SIGTERM");
    } catch {}
  if (process.env.STRIPE_CHECK_KEEP !== "1")
    rmSync(tmp, { recursive: true, force: true });
  else console.log(`logs kept in ${tmp}`);
});
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.once(sig, () => process.exit(code));

let step = 0;
async function must<T>(name: string, fn: () => Promise<T>): Promise<T> {
  step++;
  const t = Date.now();
  try {
    const v = await fn();
    console.log(`PASS ${step}. ${name} (${Date.now() - t} ms)`);
    return v;
  } catch (e) {
    console.log(`FAIL ${step}. ${name}: ${(e as Error).message}`);
    for (const c of cleanups.reverse()) await c().catch(() => {});
    process.exit(1);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Stripe, directly (the script's own setup and teardown; githost makes its own calls).
async function stripeApi(
  method: string,
  path: string,
  params: Record<string, unknown> = {},
): Promise<StripeObject> {
  const body = new URLSearchParams();
  const walk = (k: string, v: unknown): unknown =>
    v !== null && typeof v === "object"
      ? Object.entries(v).forEach(([kk, vv]) => walk(`${k}[${kk}]`, vv))
      : v === null
        ? body.append(k, "null")
        : (typeof v === "string" ||
            typeof v === "number" ||
            typeof v === "boolean") &&
          body.append(k, String(v));
  Object.entries(params).forEach(([k, v]) => walk(k, v));
  const url = `https://api.stripe.com${path}${method === "GET" && body.size > 0 ? `?${body.toString()}` : ""}`;
  const res = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${KEY}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: method === "GET" ? null : body,
  });
  const v = (await res.json()) as StripeObject;
  if (!res.ok)
    throw new Error(
      `Stripe ${method} ${path}: ${res.status} ${v.error?.message ?? ""}`,
    );
  return v;
}

const account = await must(
  "the key is a test-mode key Stripe accepts",
  async () => {
    const a = await stripeApi("GET", "/v1/account");
    return a;
  },
);
console.log(
  `     account ${account.id} (${account.settings?.dashboard?.display_name ?? "unnamed"})`,
);

const price = await must(
  "a test product and monthly price for the 'paid' plan (lookup key githost_check_paid)",
  async () => {
    const found = await stripeApi("GET", "/v1/prices", {
      "lookup_keys[0]": "githost_check_paid",
      active: "true",
      limit: 1,
    });
    const first = found.data![0];
    if (first !== undefined) return first.id;
    const product = await stripeApi("POST", "/v1/products", {
      name: "githost check (test mode)",
    });
    const p = await stripeApi("POST", "/v1/prices", {
      product: product.id,
      unit_amount: 100,
      currency: "usd",
      recurring: { interval: "month" },
      lookup_key: "githost_check_paid",
    });
    return p.id;
  },
);

const stripeCli = toolPath("stripe");
const whsec = await must(
  "the Stripe CLI's webhook signing secret (stripe listen --print-secret)",
  async () => {
    const out = execFileSync(
      stripeCli,
      ["listen", "--api-key", KEY, "--print-secret", "--skip-update"],
      { encoding: "utf8" },
    ).trim();
    if (!out.startsWith("whsec_")) throw new Error(`got ${out}`);
    return out;
  },
);

const PORT = await servePort();
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = randomBytes(16).toString("hex");

await must(
  "githost serving with billing on (pnpm acceptance:serve)",
  async () => {
    const log = createWriteStream(join(tmp, "serve.log"));
    await serveSlot();
    const child = spawn("pnpm", ["acceptance:serve"], {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(PORT),
        ACCEPTANCE_TOKEN: TOKEN,
        GITHOST_PLANS: JSON.stringify({
          default: "free",
          plans: {
            free: { label: "Free", limits: {} },
            paid: {
              label: "Paid",
              price: "$1 a month (test mode)",
              stripePrice: price,
              limits: {},
            },
          },
        }),
        GITHOST_STRIPE_SECRET_KEY: KEY,
        GITHOST_STRIPE_WEBHOOK_SECRET: whsec,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    pids.push([child.pid!, true]);
    child.stderr.pipe(log);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(
        () => reject(new Error("no ready line in 10 minutes")),
        600_000,
      );
      createInterface({ input: child.stdout }).on("line", (l) => {
        log.write(l + "\n");
        if (l.includes("ready")) {
          clearTimeout(t);
          resolve();
        }
      });
      child.on("exit", (c) =>
        reject(
          new Error(
            `serve exited ${c} (log: ${join(tmp, "serve.log")}; STRIPE_CHECK_KEEP=1 keeps it)`,
          ),
        ),
      );
    });
  },
);

await must(
  "stripe listen forwarding the account's test-mode events to githost's webhook",
  async () => {
    const log = createWriteStream(join(tmp, "stripe-listen.log"));
    // --latest: events in the latest API version, whatever the account's default, as githost's
    // production endpoint is created with (docs/selfhost/deploy.md).
    const child = spawn(
      stripeCli,
      [
        "listen",
        "--api-key",
        KEY,
        "--skip-update",
        "--latest",
        "--events",
        EVENTS.join(","),
        "--forward-to",
        `${BASE}/api/billing/webhook`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    pids.push([child.pid!, false]);
    child.stdout.pipe(log);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(
        () => reject(new Error("stripe listen wasn't ready in 60 s")),
        60_000,
      );
      createInterface({ input: child.stderr }).on("line", (l) => {
        log.write(l + "\n");
        if (/Ready!/.test(l)) {
          clearTimeout(t);
          resolve();
        }
      });
      child.on("exit", (c) => reject(new Error(`stripe listen exited ${c}`)));
    });
  },
);

async function http(
  method: string,
  path: string,
  { auth, body }: { auth?: string | undefined; body?: unknown } = {},
) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(auth !== undefined ? { authorization: auth } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  let json: Reply | null = null;
  try {
    json = JSON.parse(text) as Reply;
  } catch {}
  return { status: res.status, json, text };
}

const person = await must("a person signs up", async () => {
  const r = await http("POST", "/api/users", {
    auth: `Bearer ${TOKEN}`,
    body: { login: `check-${Date.now().toString(36)}` },
  });
  if (r.status !== 201) throw new Error(`${r.status} ${r.text}`);
  return { login: r.json!.name, token: r.json!.token, id: r.json!.id };
});
const me = `Bearer ${person.token}`;
const view = async () =>
  (await http("GET", `/api/billing/accounts/${person.login}`, { auth: me }))
    .json;
async function until(
  pred: (v: Reply) => boolean,
  what: string,
  ms = 90_000,
): Promise<Reply> {
  const t0 = Date.now();
  let v: Reply | null = null;
  while (Date.now() - t0 < ms) {
    v = await view();
    if (v !== null && pred(v)) return v;
    await sleep(1000);
  }
  throw new Error(
    `${what}: timed out after ${ms / 1000} s; githost shows ${JSON.stringify(v)} (stripe listen's log: ${join(tmp, "stripe-listen.log")})`,
  );
}

const session = await must(
  "githost starts Checkout: Stripe has a subscription-mode session for a new customer, naming the account",
  async () => {
    const r = await http(
      "POST",
      `/api/billing/accounts/${person.login}/checkout`,
      { auth: me, body: { plan: "paid" } },
    );
    if (r.status !== 201) throw new Error(`${r.status} ${r.text}`);
    const id = /\/(cs_test_[A-Za-z0-9]+)/.exec(r.json!.url)?.[1];
    if (id === undefined) throw new Error(`no session id in ${r.json!.url}`);
    const s = await stripeApi("GET", `/v1/checkout/sessions/${id}`);
    if (
      s.mode !== "subscription" ||
      s.client_reference_id !== person.login ||
      (s.customer ?? "") === ""
    )
      throw new Error(
        `session ${JSON.stringify({ mode: s.mode, client_reference_id: s.client_reference_id, customer: s.customer })}`,
      );
    cleanups.push(() => stripeApi("DELETE", `/v1/customers/${s.customer}`));
    return { url: r.json!.url, customer: s.customer };
  },
);

let sub_id: string | undefined;
await must(
  INTERACTIVE
    ? "you pay in Checkout (test card 4242 4242 4242 4242, any future date, any CVC)"
    : "the customer subscribes with Stripe's test card, as Checkout would",
  async () => {
    if (INTERACTIVE) {
      console.log(`\n     Open this and pay:\n     ${session.url}\n`);
      await until(
        (v) => v.subscription?.status === "active",
        "waiting for your payment",
        15 * 60_000,
      );
      return;
    }
    const pm = await stripeApi(
      "POST",
      "/v1/payment_methods/pm_card_visa/attach",
      { customer: session.customer },
    );
    const s = await stripeApi("POST", "/v1/subscriptions", {
      customer: session.customer,
      items: { 0: { price } },
      default_payment_method: pm.id,
      metadata: {
        githost_account: person.login,
        githost_account_id: String(person.id),
      },
    });
    sub_id = s.id;
  },
);

await must(
  "Stripe's signed webhooks move the account to the paid plan",
  async () => {
    const v = await until((v) => v.plan === "paid", "plan paid");
    console.log(
      `     plan ${v.plan}, subscription ${v.subscription!.status}, renews ${new Date(v.subscription!.currentPeriodEnd * 1000).toISOString().slice(0, 10)}`,
    );
  },
);

await must("the customer portal opens for the account's customer", async () => {
  const r = await http("POST", `/api/billing/accounts/${person.login}/portal`, {
    auth: me,
  });
  if (r.status !== 201)
    throw new Error(
      `${r.status} ${r.text} (save the portal's default configuration once: Dashboard → Settings → Billing → Customer portal, test mode)`,
    );
  console.log(`     ${r.json!.url}`);
});

await must(
  "canceling in Stripe falls back to the free plan, keeping the record",
  async () => {
    if (sub_id === undefined) {
      const list = await stripeApi("GET", "/v1/subscriptions", {
        customer: session.customer,
        limit: 1,
      });
      sub_id = list.data![0]?.id;
    }
    await stripeApi("DELETE", `/v1/subscriptions/${sub_id}`);
    const v = await until(
      (v) => v.plan === "free" && v.subscription?.status === "canceled",
      "plan free",
    );
    if (v.hasCustomer !== true)
      throw new Error("the customer record went away");
  },
);

await must("the test customer is deleted", async () => {
  await stripeApi("DELETE", `/v1/customers/${session.customer}`);
  cleanups.length = 0;
});

console.log("\nbilling works against Stripe's test mode");
process.exit(0);
