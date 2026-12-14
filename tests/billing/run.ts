#!/usr/bin/env node
// Billing end to end (docs/selfhost/deploy.md "Billing with Stripe"): githost with plans and Stripe
// configured, against Stripe's official API mock, with webhook fixtures signed as Stripe signs them.
//
//   node tests/billing/run.ts --serve
//
// What runs:
// - stripe-mock (tests/billing/fetch-pinned.ts; pinned, verified), which answers every call
//   from Stripe's OpenAPI spec and refuses a request the spec doesn't allow. So every request
//   githost makes to Stripe is checked against the real API's shape.
// - In front of it, "Stripe's memory": stripe-mock is stateless (every subscription it returns is
//   the same fixture), so this proxy gives each customer its own id and answers
//   GET /v1/subscriptions/:id from the state each test sets (the fixture's shape, the test's
//   values), the way real Stripe holds a subscription's current state. Every other call goes to
//   stripe-mock and comes back as it answered. It records every request for the checks.
// - A serve with GITHOST_PLANS and GITHOST_STRIPE_* (scripts/serve.ts), STRIPE_API_BASE at the proxy.
//
// The webhook fixtures are signed here with node:crypto, independently of the gateway's WebCrypto
// verifier, exactly as Stripe documents: HMAC-SHA256 of `${t}.${body}` with the whsec secret.
// Node built-ins only. Exit 0 iff every check passes.
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { servePort } from "../port.ts";
import { toolPath } from "./fetch-pinned.ts";
import { serveSlot } from "../../scripts/serve-slots.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVE = process.argv.includes("--serve");
if (!SERVE) {
  console.error(
    "usage: node tests/billing/run.ts --serve (it needs its own host, configured for billing)",
  );
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-billing-"));
console.log(`scratch: ${tmp}`);
const pids: [number, boolean][] = [];
process.on("exit", () => {
  for (const [pid, group] of pids)
    try {
      process.kill(group ? -pid : pid, "SIGTERM");
    } catch {}
  // BILLING_KEEP=1 keeps the scratch directory (serve and stripe-mock logs) for a look afterwards.
  if (process.env.BILLING_KEEP !== "1")
    rmSync(tmp, { recursive: true, force: true });
});
const sigs: [NodeJS.Signals, number][] = [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
];
for (const [sig, code] of sigs) process.once(sig, () => process.exit(code));

// What the checks read: a request githost made to Stripe, a subscription in Stripe's memory,
// a person, the JSON githost answers with, and stripe-mock's fixture.
interface Call {
  method: string | undefined;
  path: string;
  form: Record<string, string>;
  headers: IncomingHttpHeaders;
  mockStatus?: number | undefined;
}
interface Sub {
  customer: string | null;
  status: string;
  price: string;
  metadata?: Record<string, string> | undefined;
  cancelAtPeriodEnd?: boolean | undefined;
  created?: number | undefined;
  periodEnd?: number | undefined;
}
interface User {
  login: string;
  token: string;
  id: number;
}
interface Notice {
  subject: { title: string };
  repository: unknown;
}
interface Json {
  name: string;
  token: string;
  id: number;
  session: string;
  url: string;
  outcome: string;
  plan: string;
  hasCustomer: boolean;
  /** Null until there's a subscription. */
  subscription: {
    status: string;
    plan: string;
    currentPeriodEnd: number;
  } | null;
  paymentFailedAt: number | null;
  plans: { name: string; purchasable: boolean }[];
}
interface MockJson {
  id: string;
  customer: string | null;
  status: string;
  metadata: Record<string, string>;
  cancel_at_period_end: boolean;
  created: number;
  items: { data: { price: { id: string }; current_period_end: number }[] };
}

let failures = 0;
async function check(name: string, fn: () => Promise<void>) {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  }
}
function expect(c: boolean, msg: string): asserts c {
  if (!c) throw new Error(msg);
}
const eq = (a: unknown, b: unknown, what: string) =>
  expect(
    JSON.stringify(a) === JSON.stringify(b),
    `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
  );
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---- configuration ----

const TOKEN = randomBytes(16).toString("hex");
const WHSEC = `whsec_${randomBytes(24).toString("base64url")}`;
const SECRET_KEY = "sk_test_51GithostBillingTests000000000000";
const PRICE_PAID = "price_githost_paid";
const PRICE_TEAM = "price_githost_team";
const PLANS = {
  default: "free",
  plans: {
    free: { label: "Free", limits: {} },
    paid: {
      label: "Paid",
      price: "$10 a month",
      stripePrice: PRICE_PAID,
      limits: {},
    },
    team: {
      label: "Team",
      price: "$40 a month",
      description: "For organizations",
      stripePrice: PRICE_TEAM,
      limits: {},
    },
  },
};

// ---- stripe-mock and Stripe's memory ----

const mockPort = await servePort();
const mockHttpsPort = await servePort();
{
  const child = spawn(
    toolPath("stripe-mock"),
    ["-http-port", String(mockPort), "-https-port", String(mockHttpsPort)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  pids.push([child.pid!, false]);
  const log = createWriteStream(join(tmp, "stripe-mock.log"));
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error("stripe-mock didn't start")),
      30_000,
    );
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("Listening for HTTP")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (c) => reject(new Error(`stripe-mock exited ${c}`)));
  });
}
const MOCK = `http://127.0.0.1:${mockPort}`;

/** Stripe's memory: subscriptions by id, as the tests set them. */
const subs = new Map<string, Sub>();
/** Requests githost made: {method, path, form, headers}. */
const calls: Call[] = [];
/** Subscription ids whose next N reads fail (Stripe unreachable). */
const failReads = new Map<string, number>();
const customersByKey = new Map<string, string>();
let seq = 0;

async function mock(
  method: string,
  path: string,
  body: string,
  headers: Record<string, string>,
) {
  const res = await fetch(`${MOCK}${path}`, {
    method,
    body: method === "POST" ? body : null,
    headers,
  });
  return { status: res.status, json: (await res.json()) as MockJson };
}

const proxy = createServer(
  (req, res) =>
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req as AsyncIterable<Buffer>) chunks.push(c);
      const body = Buffer.concat(chunks).toString();
      const url = new URL(req.url!, "http://x");
      const form = Object.fromEntries(
        new URLSearchParams(req.method === "POST" ? body : url.search),
      );
      const call: Call = {
        method: req.method,
        path: url.pathname,
        form,
        headers: { ...req.headers },
      };
      calls.push(call);
      const fwd = {
        authorization: req.headers.authorization ?? "",
        "content-type": "application/x-www-form-urlencoded",
        "stripe-version":
          (req.headers["stripe-version"] as string | undefined) ?? "",
      };
      const send = (status: number, v: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(v));
      };
      try {
        // Every call is validated by stripe-mock first; a refusal there is the test's answer.
        const m = await mock(
          req.method!,
          url.pathname + (req.method === "GET" ? url.search : ""),
          body,
          fwd,
        );
        call.mockStatus = m.status;
        if (m.status >= 400) return send(m.status, m.json);
        const sub = /^\/v1\/subscriptions\/([^/]+)$/.exec(url.pathname)?.[1];
        if (req.method === "GET" && sub !== undefined) {
          const left = failReads.get(sub) ?? 0;
          if (left > 0) {
            failReads.set(sub, left - 1);
            return send(503, {
              error: {
                message: "Stripe is having a moment",
                type: "api_error",
              },
            });
          }
          const s = subs.get(sub);
          if (s === undefined)
            return send(404, {
              error: {
                message: `No such subscription: '${sub}'`,
                type: "invalid_request_error",
                code: "resource_missing",
              },
            });
          // The fixture's shape, this subscription's values.
          const v = m.json;
          v.id = sub;
          v.customer = s.customer;
          v.status = s.status;
          v.metadata = s.metadata ?? {};
          v.cancel_at_period_end = s.cancelAtPeriodEnd === true;
          v.created = s.created ?? 1_700_000_000;
          const item = v.items.data[0];
          if (item === undefined)
            throw new Error("stripe-mock's subscription has no item");
          item.price.id = s.price;
          item.current_period_end = s.periodEnd ?? 1_900_000_000;
          return send(200, v);
        }
        if (req.method === "DELETE" && sub !== undefined) {
          const s = subs.get(sub);
          if (s !== undefined) s.status = "canceled";
          return send(200, { ...m.json, id: sub, status: "canceled" });
        }
        if (req.method === "POST" && url.pathname === "/v1/customers") {
          // stripe-mock gives every customer the same id; Stripe gives each its own (and the same
          // one again for a repeated Idempotency-Key).
          // An empty Idempotency-Key is none.
          const key =
            (req.headers["idempotency-key"] as string | undefined) ?? "";
          const id =
            (key !== "" ? customersByKey.get(key) : undefined) ??
            `cus_t${++seq}`;
          if (key !== "") customersByKey.set(key, id);
          return send(200, {
            ...m.json,
            id,
            metadata: Object.fromEntries(
              Object.entries(form)
                .filter(([k]) => k.startsWith("metadata["))
                .map(([k, v]) => [k.slice(9, -1), v]),
            ),
          });
        }
        if (req.method === "POST" && url.pathname === "/v1/checkout/sessions") {
          const id = `cs_test_${++seq}`;
          return send(200, {
            ...m.json,
            id,
            url: `https://checkout.stripe.com/c/pay/${id}`,
          });
        }
        if (
          req.method === "POST" &&
          url.pathname === "/v1/billing_portal/sessions"
        ) {
          return send(200, {
            ...m.json,
            url: `https://billing.stripe.com/p/session/test_${++seq}`,
          });
        }
        return send(m.status, m.json);
      } catch (e) {
        send(500, { error: { message: `proxy: ${(e as Error).message}` } });
      }
    })(),
);
await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
const PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

// ---- the host ----

const PORT = await servePort();
const BASE = `http://127.0.0.1:${PORT}`;
{
  const log = createWriteStream(join(tmp, "serve.log"));
  await serveSlot();
  const child = spawn("pnpm", ["acceptance:serve"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_PLANS: JSON.stringify(PLANS),
      GITHOST_STRIPE_SECRET_KEY: SECRET_KEY,
      GITHOST_STRIPE_WEBHOOK_SECRET: WHSEC,
      GITHOST_STRIPE_API_BASE: PROXY,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  pids.push([child.pid!, true]);
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 600_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (c) =>
      log.end(() =>
        reject(
          new Error(
            `serve exited ${c}:\n${readFileSync(join(tmp, "serve.log"), "utf8").split("\n").slice(-40).join("\n")}`,
          ),
        ),
      ),
    );
  });
}

interface HttpOpts {
  auth?: string | undefined;
  body?: unknown;
  headers?: Record<string, string>;
  raw?: string;
}
async function http(
  method: string,
  path: string,
  { auth, body, headers = {}, raw }: HttpOpts = {},
) {
  const h: Record<string, string> = { ...headers };
  if (auth !== undefined) h.authorization = auth;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: raw ?? (body !== undefined ? JSON.stringify(body) : null),
  });
  const text = await res.text();
  let json: Json | null = null;
  try {
    json = JSON.parse(text) as Json;
  } catch {}
  return { status: res.status, json: json as Json, text, headers: res.headers };
}
type HttpResult = Awaited<ReturnType<typeof http>>;
const admin = `Bearer ${TOKEN}`;
const bearer = (t: string) => `Bearer ${t}`;
const R = Date.now().toString(36);

async function mkUser(name: string): Promise<User> {
  const r = await http("POST", "/api/users", {
    auth: admin,
    body: { login: `${name}-${R}` },
  });
  expect(r.status === 201, `create user ${name}: ${r.status} ${r.text}`);
  return { login: r.json.name, token: r.json.token, id: r.json.id };
}

// ---- webhook fixtures, signed as Stripe signs them ----

const sign = (payload: string, t: number, secret = WHSEC) =>
  `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex")}`;
const now = () => Math.floor(Date.now() / 1000);
let evSeq = 0;

function event(
  type: string,
  object: unknown,
  id: string = `evt_${R}_${++evSeq}`,
) {
  return {
    id,
    object: "event",
    api_version: "2026-11-18.endive",
    created: now(),
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type,
    data: { object },
  };
}
const subObject = (
  id: string,
  customer: string | null,
  account: User,
  status: string,
  price: string,
  extra: Record<string, unknown> = {},
): { metadata: Record<string, string>; [k: string]: unknown } => ({
  id,
  object: "subscription",
  customer,
  status,
  metadata: {
    githost_account: account.login,
    githost_account_id: String(account.id),
  },
  cancel_at_period_end: false,
  created: 1_700_000_000,
  items: {
    object: "list",
    data: [
      {
        id: `si_${id}`,
        price: { id: price },
        current_period_end: 1_900_000_000,
      },
    ],
  },
  ...extra,
});

async function deliver(
  ev: unknown,
  {
    signature,
    t = now(),
    raw,
  }: { signature?: string; t?: number; raw?: string } = {},
) {
  const payload = raw ?? JSON.stringify(ev);
  return http("POST", "/api/billing/webhook", {
    raw: payload,
    headers: {
      "content-type": "application/json",
      "stripe-signature": signature ?? sign(payload, t),
    },
  });
}

/** The account's billing view, as its owner sees it. */
const viewOf = (who: User, login = who.login) =>
  http("GET", `/api/billing/accounts/${login}`, { auth: bearer(who.token) });

/** Wait for the account's queue to apply: poll its view until `pred` holds. */
async function until(
  who: User,
  pred: (v: Json) => boolean,
  what: string,
  login = who.login,
  ms = 15_000,
): Promise<Json> {
  const t0 = Date.now();
  let last: Json | null = null;
  while (Date.now() - t0 < ms) {
    const r = await viewOf(who, login);
    last = r.json;
    if (r.status === 200 && pred(r.json)) return r.json;
    await sleep(150);
  }
  throw new Error(`${what}: timed out; last view ${JSON.stringify(last)}`);
}

/** The account's inbox notices (GET /api/v3/user/notices), once `pred` holds. */
async function noticesOf(
  who: User,
  pred: (n: Notice[]) => boolean,
  what: string,
  ms = 15_000,
): Promise<Notice[]> {
  const t0 = Date.now();
  let last: Json | null = null;
  while (Date.now() - t0 < ms) {
    const r = await http("GET", "/api/v3/user/notices", {
      auth: bearer(who.token),
    });
    last = r.json;
    if (r.status === 200 && Array.isArray(r.json) && pred(r.json))
      return r.json;
    await sleep(200);
  }
  throw new Error(`${what}: timed out; last ${JSON.stringify(last)}`);
}

const lastCall = (method: string, path: string | RegExp) =>
  [...calls]
    .reverse()
    .find(
      (c) =>
        c.method === method &&
        (typeof path === "string" ? c.path === path : path.test(c.path)),
    );

// ---- the checks ----

const alice = await mkUser("alice");
const bob = await mkUser("bob");
const carol = await mkUser("carol");
let aliceCustomer: string | null = null;

await check(
  "billing view: the configured plans, the default plan, no customer yet",
  async () => {
    const r = await viewOf(alice);
    eq(r.status, 200, "status");
    eq(r.json.plan, "free", "plan");
    eq(r.json.hasCustomer, false, "hasCustomer");
    eq(r.json.subscription, null, "subscription");
    eq(
      r.json.plans.map((p) => [p.name, p.purchasable]),
      [
        ["free", false],
        ["paid", true],
        ["team", true],
      ],
      "plans",
    );
  },
);

await check(
  "checkout: a person upgrades; githost records a customer, then a subscription-mode Checkout Session naming the account",
  async () => {
    const r = await http(
      "POST",
      `/api/billing/accounts/${alice.login}/checkout`,
      { auth: bearer(alice.token), body: { plan: "paid" } },
    );
    eq(r.status, 201, `status (${r.text})`);
    expect(
      /^https:\/\/checkout\.stripe\.com\//.test(r.json.url),
      `url ${r.json.url}`,
    );
    const c = lastCall("POST", "/v1/customers");
    expect(
      c !== undefined && c.mockStatus === 200,
      "stripe-mock accepted the customer",
    );
    eq(
      c.form["metadata[githost_account]"],
      alice.login,
      "customer metadata account",
    );
    eq(
      c.form["metadata[githost_account_id]"],
      String(alice.id),
      "customer metadata account id",
    );
    eq(
      c.headers["idempotency-key"],
      `githost-customer-${alice.id}`,
      "idempotency key",
    );
    eq(c.headers["stripe-version"], "2026-11-18.endive", "Stripe-Version");
    eq(c.headers.authorization, `Bearer ${SECRET_KEY}`, "authorization");
    const s = lastCall("POST", "/v1/checkout/sessions");
    expect(
      s !== undefined && s.mockStatus === 200,
      "stripe-mock accepted the session",
    );
    const customer = s.form.customer;
    aliceCustomer = customer ?? null;
    expect(
      customer !== undefined && /^cus_t\d+$/.test(customer),
      `customer ${customer}`,
    );
    eq(
      [
        s.form.mode,
        s.form["line_items[0][price]"],
        s.form["line_items[0][quantity]"],
        s.form.client_reference_id,
        s.form["subscription_data[metadata][githost_account]"],
        s.form["subscription_data[metadata][githost_account_id]"],
      ],
      [
        "subscription",
        PRICE_PAID,
        "1",
        alice.login,
        alice.login,
        String(alice.id),
      ],
      "session params",
    );
    eq(
      s.form.success_url,
      `${BASE}/settings/billing?checkout=done`,
      "success_url",
    );
    eq(
      s.form.cancel_url,
      `${BASE}/settings/billing?checkout=canceled`,
      "cancel_url",
    );
    eq((await viewOf(alice)).json.hasCustomer, true, "hasCustomer after");
  },
);

await check(
  "checkout again before paying reuses the recorded customer",
  async () => {
    const before = calls.filter((c) => c.path === "/v1/customers").length;
    const r = await http(
      "POST",
      `/api/billing/accounts/${alice.login}/checkout`,
      { auth: bearer(alice.token), body: { plan: "team" } },
    );
    eq(r.status, 201, `status (${r.text})`);
    eq(
      calls.filter((c) => c.path === "/v1/customers").length,
      before,
      "no second customer",
    );
    eq(
      lastCall("POST", "/v1/checkout/sessions")!.form.customer,
      aliceCustomer,
      "same customer",
    );
  },
);

await check(
  "checkout refuses a plan that isn't sold, and an unknown one",
  async () => {
    eq(
      (
        await http("POST", `/api/billing/accounts/${alice.login}/checkout`, {
          auth: bearer(alice.token),
          body: { plan: "free" },
        })
      ).status,
      422,
      "free",
    );
    eq(
      (
        await http("POST", `/api/billing/accounts/${alice.login}/checkout`, {
          auth: bearer(alice.token),
          body: { plan: "gold" },
        })
      ).status,
      422,
      "unknown",
    );
  },
);

await check(
  "only the account's person, or an org's owner: others get 404, agents and anonymous callers are refused",
  async () => {
    eq(
      (
        await http("POST", `/api/billing/accounts/${alice.login}/checkout`, {
          auth: bearer(bob.token),
          body: { plan: "paid" },
        })
      ).status,
      404,
      "another person",
    );
    eq((await viewOf(bob, alice.login)).status, 404, "another person's view");
    eq(
      (await http("GET", `/api/billing/accounts/${alice.login}`)).status,
      401,
      "anonymous",
    );
    const ag = await http("POST", "/api/principals", {
      auth: admin,
      body: { name: `agent-${R}`, kind: "agent", owner: alice.login },
    });
    expect(ag.status === 201, `agent: ${ag.text}`);
    eq(
      (
        await http("POST", `/api/billing/accounts/${alice.login}/checkout`, {
          auth: bearer(ag.json.token),
          body: { plan: "paid" },
        })
      ).status,
      403,
      "alice's agent",
    );
    eq(
      (
        await http("GET", `/api/billing/accounts/${ag.json.name}`, {
          auth: bearer(ag.json.token),
        })
      ).status,
      403,
      "an agent's own",
    );
  },
);

const org = `org-${R}`;
await check(
  "an org: its owner starts Checkout (success returns to the org's billing page); a member can't",
  async () => {
    eq(
      (
        await http("POST", "/api/orgs", {
          auth: bearer(carol.token),
          body: { login: org },
        })
      ).status,
      201,
      "create org",
    );
    eq(
      (
        await http("PUT", `/api/orgs/${org}/members/${bob.login}`, {
          auth: bearer(carol.token),
          body: { role: "member" },
        })
      ).status < 300,
      true,
      "add member",
    );
    eq(
      (
        await http("POST", `/api/billing/accounts/${org}/checkout`, {
          auth: bearer(bob.token),
          body: { plan: "team" },
        })
      ).status,
      404,
      "member",
    );
    const r = await http("POST", `/api/billing/accounts/${org}/checkout`, {
      auth: bearer(carol.token),
      body: { plan: "team" },
    });
    eq(r.status, 201, `owner (${r.text})`);
    const s = lastCall("POST", "/v1/checkout/sessions");
    eq(
      s!.form.success_url,
      `${BASE}/orgs/${org}/settings?checkout=done`,
      "org success_url",
    );
    eq(s!.form.client_reference_id, org, "client_reference_id");
  },
);

await check(
  "portal: refused before any checkout; a session for the recorded customer after",
  async () => {
    eq(
      (
        await http("POST", `/api/billing/accounts/${bob.login}/portal`, {
          auth: bearer(bob.token),
        })
      ).status,
      409,
      "bob, no customer",
    );
    const r = await http(
      "POST",
      `/api/billing/accounts/${alice.login}/portal`,
      { auth: bearer(alice.token) },
    );
    eq(r.status, 201, `status (${r.text})`);
    expect(
      /^https:\/\/billing\.stripe\.com\//.test(r.json.url),
      `url ${r.json.url}`,
    );
    const p = lastCall("POST", "/v1/billing_portal/sessions");
    eq(
      [p!.mockStatus, p!.form.customer, p!.form.return_url],
      [200, aliceCustomer, `${BASE}/settings/billing`],
      "portal params",
    );
  },
);

// -- signatures --

await check(
  "webhook signatures: missing, wrong secret, tampered body, stale or future timestamp are 400 and change nothing",
  async () => {
    const ev = event(
      "customer.subscription.updated",
      subObject("sub_sig", aliceCustomer, alice, "active", PRICE_PAID),
    );
    subs.set("sub_sig", {
      customer: aliceCustomer,
      status: "active",
      price: PRICE_PAID,
      metadata: { githost_account: alice.login },
    });
    const payload = JSON.stringify(ev);
    const bad: [string, HttpResult][] = [
      [
        "missing",
        await http("POST", "/api/billing/webhook", {
          raw: payload,
          headers: { "content-type": "application/json" },
        }),
      ],
      [
        "wrong secret",
        await deliver(ev, { signature: sign(payload, now(), "whsec_wrong") }),
      ],
      [
        "tampered",
        await deliver(ev, {
          raw: payload.replace("active", "trialing"),
          signature: sign(payload, now()),
        }),
      ],
      ["stale (10 min)", await deliver(ev, { t: now() - 600 })],
      ["future (10 min)", await deliver(ev, { t: now() + 600 })],
      ["garbage", await deliver(ev, { signature: "t=abc,v1=zz" })],
      [
        "v0 only",
        await deliver(ev, {
          signature: `t=${now()},v0=${createHmac("sha256", WHSEC).update(`${now()}.${payload}`).digest("hex")}`,
        }),
      ],
    ];
    for (const [name, r] of bad) eq(r.status, 400, name);
    await sleep(500);
    eq((await viewOf(alice)).json.plan, "free", "plan unchanged");
    subs.delete("sub_sig");
  },
);

await check(
  "webhook: one of several v1 signatures matching (a secret being rolled) is enough; within tolerance is fine",
  async () => {
    const ev = event("customer.created", {
      id: aliceCustomer,
      object: "customer",
    });
    const payload = JSON.stringify(ev);
    const t = now() - 200;
    const good = sign(payload, t).split(",")[1];
    const r = await deliver(ev, {
      signature: `t=${t},v1=${"0".repeat(64)},${good},v0=abc,unknown=1`,
    });
    eq(r.status, 200, `status (${r.text})`);
    eq(r.json.outcome, "ignored", "an event githost doesn't use");
  },
);

await check(
  "webhook: an event that names no githost account is acknowledged and ignored (other products on the same Stripe account)",
  async () => {
    const o = subObject(
      "sub_other",
      "cus_elsewhere",
      alice,
      "active",
      PRICE_PAID,
    );
    o.metadata = {};
    const r = await deliver(event("customer.subscription.created", o));
    eq([r.status, r.json.outcome], [200, "ignored"], "ignored");
    const g = await deliver(
      event("customer.subscription.created", {
        ...o,
        metadata: { githost_account: `nobody-${R}` },
      }),
    );
    eq([g.status, g.json.outcome], [200, "ignored"], "no such account");
  },
);

// -- the lifecycle --

const SUB = `sub_${R}_a`;
await check(
  "customer.subscription.created (active) → the paid plan; one subrequest, answered before it's applied",
  async () => {
    subs.set(SUB, {
      customer: aliceCustomer,
      status: "active",
      price: PRICE_PAID,
      metadata: { githost_account: alice.login },
    });
    const r = await deliver(
      event(
        "customer.subscription.created",
        subObject(SUB, aliceCustomer, alice, "active", PRICE_PAID),
      ),
    );
    eq([r.status, r.json.outcome], [200, "queued"], `answer (${r.text})`);
    eq(r.headers.get("x-githost-subrequests"), "1", "subrequests");
    const v = await until(alice, (v) => v.plan === "paid", "plan paid");
    eq(
      [
        v.subscription?.status,
        v.subscription?.plan,
        v.subscription?.currentPeriodEnd,
      ],
      ["active", "paid", 1_900_000_000],
      "subscription",
    );
    const read = lastCall("GET", `/v1/subscriptions/${SUB}`);
    eq(
      [read!.mockStatus, read!.headers["stripe-version"]],
      [200, "2026-11-18.endive"],
      "the re-read went to stripe-mock, versioned",
    );
  },
);

await check(
  "a repeated event id is a duplicate: no second read, nothing changes",
  async () => {
    const ev = event(
      "customer.subscription.updated",
      subObject(SUB, aliceCustomer, alice, "active", PRICE_PAID),
    );
    eq((await deliver(ev)).json.outcome, "queued", "first");
    await until(alice, (v) => v.plan === "paid", "applied");
    await sleep(300);
    const reads = calls.filter(
      (c) => c.path === `/v1/subscriptions/${SUB}`,
    ).length;
    for (let i = 0; i < 3; i++)
      eq((await deliver(ev)).json.outcome, "duplicate", `replay ${i + 1}`);
    await sleep(500);
    eq(
      calls.filter((c) => c.path === `/v1/subscriptions/${SUB}`).length,
      reads,
      "no further reads",
    );
  },
);

await check(
  "checkout again while subscribed is refused (change plans in the portal)",
  async () => {
    const r = await http(
      "POST",
      `/api/billing/accounts/${alice.login}/checkout`,
      { auth: bearer(alice.token), body: { plan: "team" } },
    );
    eq(r.status, 409, `status (${r.text})`);
  },
);

await check(
  "a plan change in the portal (customer.subscription.updated to another price) moves the plan",
  async () => {
    subs.get(SUB)!.price = PRICE_TEAM;
    eq(
      (
        await deliver(
          event(
            "customer.subscription.updated",
            subObject(SUB, aliceCustomer, alice, "active", PRICE_TEAM),
          ),
        )
      ).json.outcome,
      "queued",
      "queued",
    );
    await until(alice, (v) => v.plan === "team", "plan team");
  },
);

await check(
  "invoice.payment_failed (past_due): the plan holds while Stripe retries, and the failure shows",
  async () => {
    subs.get(SUB)!.status = "past_due";
    const inv = {
      id: `in_${R}`,
      object: "invoice",
      customer: aliceCustomer,
      parent: {
        type: "subscription_details",
        subscription_details: {
          subscription: SUB,
          metadata: {
            githost_account: alice.login,
            githost_account_id: String(alice.id),
          },
        },
      },
    };
    eq(
      (await deliver(event("invoice.payment_failed", inv))).json.outcome,
      "queued",
      "queued",
    );
    const v = await until(
      alice,
      (v) => v.subscription?.status === "past_due",
      "past_due",
    );
    eq(v.plan, "team", "plan holds");
    expect(typeof v.paymentFailedAt === "number", "paymentFailedAt set");
    const n = await noticesOf(
      alice,
      (n) => n.some((t) => /payment for Team failed/.test(t.subject.title)),
      "a failed-payment notice",
    );
    eq(
      n.find((t) => /failed/.test(t.subject.title))!.repository,
      null,
      "an account notice, no repository",
    );
  },
);

await check("unpaid lapses to the free plan, deleting nothing", async () => {
  subs.get(SUB)!.status = "unpaid";
  eq(
    (
      await deliver(
        event(
          "customer.subscription.updated",
          subObject(SUB, aliceCustomer, alice, "unpaid", PRICE_TEAM),
        ),
      )
    ).json.outcome,
    "queued",
    "queued",
  );
  const v = await until(alice, (v) => v.plan === "free", "plan free");
  eq(
    [v.subscription?.status, v.hasCustomer],
    ["unpaid", true],
    "the record stays",
  );
  await noticesOf(
    alice,
    (n) =>
      n.some((t) =>
        /has ended \(unpaid\), so the account is on Free/.test(t.subject.title),
      ),
    "a lapse notice",
  );
});

await check(
  "paying again (invoice.paid, active) restores the plan and clears the failure",
  async () => {
    subs.get(SUB)!.status = "active";
    const inv = {
      id: `in_${R}_2`,
      object: "invoice",
      customer: aliceCustomer,
      parent: {
        type: "subscription_details",
        subscription_details: {
          subscription: SUB,
          metadata: { githost_account: alice.login },
        },
      },
    };
    eq(
      (await deliver(event("invoice.paid", inv))).json.outcome,
      "queued",
      "queued",
    );
    const v = await until(alice, (v) => v.plan === "team", "plan team");
    eq(v.paymentFailedAt, null, "failure cleared");
  },
);

await check(
  "out of order: deleted arrives, then an older 'updated: active'; the re-read keeps it canceled and free",
  async () => {
    const older = event(
      "customer.subscription.updated",
      subObject(SUB, aliceCustomer, alice, "active", PRICE_TEAM),
    );
    older.created = now() - 60;
    subs.get(SUB)!.status = "canceled";
    eq(
      (
        await deliver(
          event(
            "customer.subscription.deleted",
            subObject(SUB, aliceCustomer, alice, "canceled", PRICE_TEAM),
          ),
        )
      ).json.outcome,
      "queued",
      "deleted",
    );
    await until(alice, (v) => v.plan === "free", "free after deleted");
    eq((await deliver(older)).json.outcome, "queued", "older update");
    const t0 = calls.filter(
      (c) => c.path === `/v1/subscriptions/${SUB}`,
    ).length;
    // Wait until the older event has been applied (its re-read happened), then look.
    for (
      let i = 0;
      i < 100 &&
      calls.filter((c) => c.path === `/v1/subscriptions/${SUB}`).length === t0;
      i++
    )
      await sleep(100);
    await sleep(300);
    const v = (await viewOf(alice)).json;
    eq(
      [v.plan, v.subscription?.status],
      ["free", "canceled"],
      "still canceled",
    );
  },
);

await check(
  "a burst of one subscription's events, delivered newest first, settles on Stripe's current state",
  async () => {
    const S2 = `sub_${R}_burst`;
    subs.set(S2, {
      customer: aliceCustomer,
      status: "active",
      price: PRICE_PAID,
      metadata: { githost_account: alice.login },
      created: 1_800_000_000,
    });
    const evs = ["incomplete", "active", "active", "past_due", "active"].map(
      (st) =>
        event(
          "customer.subscription.updated",
          subObject(S2, aliceCustomer, alice, st, PRICE_PAID),
        ),
    );
    const answers = await Promise.all(evs.reverse().map((e) => deliver(e)));
    eq(
      answers.map((a) => a.json.outcome),
      ["queued", "queued", "queued", "queued", "queued"],
      "all queued",
    );
    await until(
      alice,
      (v) => v.plan === "paid" && v.subscription?.status === "active",
      "paid, active",
    );
  },
);

await check(
  "wrong customer on the event: refused and recorded (a replay is a duplicate); the plan doesn't move",
  async () => {
    const before = (await viewOf(alice)).json.plan;
    const ev = event(
      "customer.subscription.updated",
      subObject(`sub_${R}_x`, "cus_someone_else", alice, "active", PRICE_TEAM),
    );
    const r = await deliver(ev);
    eq([r.status, r.json.outcome], [200, "refused"], `refused (${r.text})`);
    eq((await deliver(ev)).json.outcome, "duplicate", "replay");
    await sleep(300);
    eq((await viewOf(alice)).json.plan, before, "plan unchanged");
  },
);

await check(
  "right customer on the event, but Stripe says the subscription is someone else's: refused at the re-read",
  async () => {
    const before = (await viewOf(alice)).json.plan;
    const S3 = `sub_${R}_forged`;
    subs.set(S3, {
      customer: "cus_mallory",
      status: "active",
      price: PRICE_TEAM,
      metadata: { githost_account: alice.login },
    });
    eq(
      (
        await deliver(
          event(
            "customer.subscription.updated",
            subObject(S3, aliceCustomer, alice, "active", PRICE_TEAM),
          ),
        )
      ).json.outcome,
      "queued",
      "queued",
    );
    for (
      let i = 0;
      i < 50 && !calls.some((c) => c.path === `/v1/subscriptions/${S3}`);
      i++
    )
      await sleep(100);
    await sleep(300);
    eq((await viewOf(alice)).json.plan, before, "plan unchanged");
  },
);

await check("metadata naming another account id is refused", async () => {
  const o = subObject(
    `sub_${R}_id`,
    aliceCustomer,
    alice,
    "active",
    PRICE_TEAM,
  );
  o.metadata.githost_account_id = "999999";
  eq(
    (await deliver(event("customer.subscription.updated", o))).json.outcome,
    "refused",
    "refused",
  );
});

await check(
  "an event for an account that recorded no customer is refused",
  async () => {
    const r = await deliver(
      event(
        "customer.subscription.created",
        subObject(`sub_${R}_bob`, "cus_bobs", bob, "active", PRICE_PAID),
      ),
    );
    eq(r.json.outcome, "refused", `refused (${r.text})`);
    eq((await viewOf(bob)).json.plan, "free", "bob free");
  },
);

await check(
  "checkout.session.completed for the org applies its subscription (re-read), to the org",
  async () => {
    const s = [...calls]
      .reverse()
      .find(
        (c) =>
          c.path === "/v1/checkout/sessions" &&
          c.form.client_reference_id === org,
      );
    const orgCustomer = s!.form.customer;
    expect(
      orgCustomer !== undefined,
      "the org's checkout session names its customer",
    );
    const S4 = `sub_${R}_org`;
    subs.set(S4, {
      customer: orgCustomer,
      status: "active",
      price: PRICE_TEAM,
      metadata: { githost_account: org },
    });
    const session = {
      id: "cs_test_org",
      object: "checkout.session",
      mode: "subscription",
      customer: orgCustomer,
      subscription: S4,
      client_reference_id: org,
      metadata: { githost_account: org },
    };
    eq(
      (await deliver(event("checkout.session.completed", session))).json
        .outcome,
      "queued",
      "queued",
    );
    await until(carol, (v) => v.plan === "team", "org plan team", org);
    eq((await viewOf(carol)).json.plan, "free", "carol's own plan untouched");
  },
);

await check(
  "Stripe unreachable at the re-read: the webhook still answers 200 at once, and the queue retries until it applies",
  async () => {
    const S5 = `sub_${R}_retry`;
    const dave = await mkUser("dave");
    eq(
      (
        await http("POST", `/api/billing/accounts/${dave.login}/checkout`, {
          auth: bearer(dave.token),
          body: { plan: "paid" },
        })
      ).status,
      201,
      "dave checkout",
    );
    const cus = lastCall("POST", "/v1/checkout/sessions")!.form.customer;
    expect(cus !== undefined, "dave's checkout session names its customer");
    subs.set(S5, {
      customer: cus,
      status: "active",
      price: PRICE_PAID,
      metadata: { githost_account: dave.login },
    });
    failReads.set(S5, 1);
    const r = await deliver(
      event(
        "customer.subscription.created",
        subObject(S5, cus, dave, "active", PRICE_PAID),
      ),
    );
    eq([r.status, r.json.outcome], [200, "queued"], "answered");
    await until(
      dave,
      (v) => v.plan === "paid",
      "applied after a retry",
      dave.login,
      30_000,
    );
    eq(
      calls.filter((c) => c.path === `/v1/subscriptions/${S5}`).length >= 2,
      true,
      "read twice",
    );
  },
);

// -- the pages (apps/web: Settings → Plan, and the org's settings) --

async function signIn(who: User) {
  const r = await http("POST", "/api/session", {
    body: { name: who.login, token: who.token },
  });
  expect(r.status === 201, `sign in ${who.login}: ${r.status}`);
  return `githost_session=${r.json.session}`;
}
async function page(
  cookie: string,
  method: string,
  path: string,
  form?: Record<string, string>,
) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    redirect: "manual",
    headers: {
      cookie,
      origin: BASE,
      ...(form !== undefined
        ? { "content-type": "application/x-www-form-urlencoded" }
        : {}),
    },
    body: form !== undefined ? new URLSearchParams(form).toString() : null,
  });
  const html = await res.text();
  // The page's words, without markup (Astro separates interpolations with comments).
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
  return {
    status: res.status,
    location: res.headers.get("location"),
    html,
    text,
  };
}

await check(
  "Settings → Plan: a free person sees the plans to buy; Upgrade sends them to Stripe Checkout; Manage billing to the portal",
  async () => {
    const erin = await mkUser("erin");
    const c = await signIn(erin);
    const p = await page(c, "GET", "/settings/billing");
    eq(p.status, 200, "page");
    expect(
      p.text.includes("Upgrade to Paid") &&
        p.text.includes("Upgrade to Team") &&
        p.text.includes("$10 a month"),
      "offers shown, with their prices",
    );
    expect(
      !p.html.includes("Manage billing"),
      "no portal before a customer exists",
    );
    const up = await page(c, "POST", "/settings/billing", {
      action: "billing-checkout",
      plan: "paid",
    });
    eq(up.status, 303, "upgrade redirects");
    expect(
      /^https:\/\/checkout\.stripe\.com\//.test(up.location ?? ""),
      `to Checkout: ${up.location}`,
    );
    const after = await page(c, "GET", "/settings/billing?checkout=canceled");
    expect(
      after.text.includes("Manage billing") &&
        after.text.includes("nothing was charged"),
      "back from a canceled Checkout",
    );
    const portal = await page(c, "POST", "/settings/billing", {
      action: "billing-portal",
    });
    expect(
      portal.status === 303 &&
        /^https:\/\/billing\.stripe\.com\//.test(portal.location ?? ""),
      `to the portal: ${portal.status} ${portal.location}`,
    );
  },
);

await check(
  "the org's settings: its owner sees what the org pays for, with Manage billing",
  async () => {
    const p = await page(await signIn(carol), "GET", `/orgs/${org}/settings`);
    expect(
      p.text.includes("This organization pays for Team through Stripe") &&
        p.text.includes("Manage billing"),
      "org billing box",
    );
  },
);

await check(
  "every Stripe call githost made was one stripe-mock accepts",
  async () => {
    const refused = calls.filter((c) => c.mockStatus! >= 400);
    eq(
      refused.map((c) => `${c.method} ${c.path} ${c.mockStatus}`),
      [],
      "refused by stripe-mock",
    );
  },
);

console.log(
  failures > 0
    ? `\n${failures} check(s) failed`
    : "\nall billing checks passed",
);
// BILLING_HOLD=1: keep the host up afterwards (accounts in several billing states) to look at the
// pages, until stopped; it prints where and as whom.
if (process.env.BILLING_HOLD === "1") {
  console.log(
    `HOLD ${JSON.stringify({ base: BASE, org, people: { alice, bob, carol } })}`,
  );
  await new Promise(() => {});
}
process.exit(failures > 0 ? 1 : 0);
