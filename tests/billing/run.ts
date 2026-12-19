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
// - A serve with GITHOST_PLANS and GITHOST_STRIPE_* (scripts/serve-system.ts), STRIPE_API_BASE at the proxy.
//
// The webhook fixtures are signed here with node:crypto, independently of auth's WebCrypto
// verifier, exactly as Stripe documents: HMAC-SHA256 of `${t}.${body}` with the whsec secret.
// Billing is a person's, on its pages (./pages.ts): the checks read the Billing page and press its
// buttons as signed-in people do. Who is refused at the service itself (another person, an agent)
// is apps/auth/test/workerd/billing.test.ts's.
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
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import {
  page,
  pressBilling,
  viewBilling,
  type Answer,
  type Person,
  type View,
} from "./pages.ts";
import { toolPath } from "./fetch-pinned.ts";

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
interface Notice {
  subject: { title: string };
  repository: unknown;
}
interface Json {
  id: number;
  url: string;
  outcome: string;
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
const CLAIM = randomBytes(24).toString("hex");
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
const idp = await claimIdp(BASE, [
  "ada",
  "alice",
  "bob",
  "carol",
  "dave",
  "erin",
]);
{
  const log = createWriteStream(join(tmp, "serve.log"));
  const child = spawn("pnpm", ["serve:system"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_PLANS: JSON.stringify(PLANS),
      GITHOST_STRIPE_SECRET_KEY: SECRET_KEY,
      GITHOST_STRIPE_WEBHOOK_SECRET: WHSEC,
      GITHOST_STRIPE_API_BASE: PROXY,
      ADMIN_CLAIM: CLAIM,
      ...idp.env,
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
const bearer = (t: string) => `Bearer ${t}`;
const R = Date.now().toString(36);

// ada claims the instance, and hands each person in: an account, then a one-time sign-in link.
// All on her signed-in session: a sign-in link is never made on a token.
const admin = bearer(
  (await claimFirstAdminSession(BASE, CLAIM, "ada")).session,
);
async function mkUser(login: string): Promise<Person> {
  const made = await http("POST", "/api/v3/admin/users", {
    auth: admin,
    body: { login },
  });
  expect(made.status === 201, `create ${login}: ${made.status} ${made.text}`);
  const link = await http("POST", "/api/admin/signin/links", {
    auth: admin,
    body: { login },
  });
  expect(link.status === 201, `link ${login}: ${link.status} ${link.text}`);
  const signedIn = await signInByLink(BASE, link.json.url, login, login);
  return { login, id: made.json.id, ...signedIn };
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
  account: Person,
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

let deliveries = 0;
async function deliver(
  ev: unknown,
  {
    signature,
    t = now(),
    raw,
  }: { signature?: string; t?: number; raw?: string } = {},
) {
  const payload = raw ?? JSON.stringify(ev);
  return http("POST", "/billing/webhook", {
    raw: payload,
    headers: {
      // An address of its own: the webhook takes 60 deliveries a minute from one address, and
      // answers 429 past that, which Stripe retries.
      "cf-connecting-ip": `198.51.100.${(++deliveries % 250) + 1}`,
      "content-type": "application/json",
      "stripe-signature": signature ?? sign(payload, t),
    },
  });
}

/** The account's billing, as its owner sees it: the person's own, or `org`'s. */
const viewOf = (who: Person, org: string | null = null) =>
  viewBilling(BASE, who, org);

/** Wait for the account's queue to apply: read its page until `pred` holds. */
async function until(
  who: Person,
  pred: (v: View) => boolean,
  what: string,
  org: string | null = null,
  ms = 15_000,
): Promise<View> {
  const t0 = Date.now();
  let last: View | null = null;
  while (Date.now() - t0 < ms) {
    last = await viewOf(who, org);
    if (last.status === 200 && pred(last)) return last;
    await sleep(150);
  }
  throw new Error(
    `${what}: timed out; last view ${JSON.stringify({ ...last, text: undefined })}`,
  );
}

/** Upgrade to `plan`: the browser is sent to Checkout. */
async function checkout(
  who: Person,
  plan: string,
  org: string | null = null,
): Promise<void> {
  const r = await pressBilling(BASE, who, plan, org);
  eq(r.status, 303, "upgrade redirects");
  expect(
    r.location.startsWith("https://checkout.stripe.com/"),
    `to Checkout: ${r.location}`,
  );
}

/** The page came back saying why it wasn't done, in words matching `why`. */
function refused(r: Answer, why: RegExp, what: string): void {
  const said = new URL(r.location, BASE).searchParams.get("failed") ?? "";
  expect(r.status === 303 && why.test(said), `${what}: ${r.status} ${said}`);
}

/** The account's inbox notices (GET /api/v3/user/notices), once `pred` holds. */
async function noticesOf(
  who: Person,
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
let orgId = 0;

await check(
  "billing page: the plans to buy with their prices, the default plan, no customer yet",
  async () => {
    const v = await viewOf(alice);
    eq(
      [v.status, v.plan, v.hasCustomer, v.pays, v.ended, v.offers],
      [200, "free", false, null, null, ["Paid", "Team"]],
      "view",
    );
    expect(v.text.includes("$10 a month"), "the price before the button");
  },
);

await check(
  "checkout: a person upgrades; githost records a customer, then a subscription-mode Checkout Session naming the account",
  async () => {
    await checkout(alice, "paid");
    const c = lastCall("POST", "/v1/customers");
    expect(
      c !== undefined && c.mockStatus === 200,
      "stripe-mock accepted the customer",
    );
    eq(
      [
        c.form["metadata[githost_account]"],
        c.form["metadata[githost_account_id]"],
        c.headers["idempotency-key"],
        c.headers["stripe-version"],
        c.headers.authorization,
      ],
      [
        alice.login,
        String(alice.id),
        `githost-customer-${alice.id}`,
        "2026-11-18.endive",
        `Bearer ${SECRET_KEY}`,
      ],
      "the customer",
    );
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
        s.form.success_url,
        s.form.cancel_url,
      ],
      [
        "subscription",
        PRICE_PAID,
        "1",
        String(alice.id),
        alice.login,
        String(alice.id),
        `${BASE}/settings/billing?checkout=done`,
        `${BASE}/settings/billing?checkout=canceled`,
      ],
      "session params",
    );
    eq((await viewOf(alice)).hasCustomer, true, "a customer after");
  },
);

await check(
  "checkout again before paying reuses the recorded customer",
  async () => {
    const before = calls.filter((c) => c.path === "/v1/customers").length;
    await checkout(alice, "team");
    eq(
      calls.filter((c) => c.path === "/v1/customers").length,
      before,
      "no second customer",
    );
    eq(
      lastCall("POST", "/v1/checkout/sessions")?.form.customer,
      aliceCustomer,
      "same customer",
    );
  },
);

await check(
  "checkout refuses a plan that isn't sold, and an unknown one, saying so",
  async () => {
    const before = calls.length;
    for (const plan of ["free", "gold"])
      refused(
        await pressBilling(BASE, alice, plan),
        new RegExp(`plan ${plan} can't be bought here`),
        plan,
      );
    eq(calls.length, before, "nothing asked of Stripe");
  },
);

await check(
  "a visitor has no billing page: nothing reaches Stripe",
  async () => {
    const before = calls.length;
    for (const form of [
      undefined,
      { action: "billing-checkout", plan: "paid" },
    ]) {
      const r = await page(BASE, null, "/settings/billing", form);
      expect(
        r.status !== 200 && !r.location.includes("stripe.com"),
        `visitor: ${r.status} ${r.location}`,
      );
    }
    eq(calls.length, before, "nothing asked of Stripe");
  },
);

const org = `org-${R}`;
await check(
  "an org: its owner starts Checkout (success returns to the org's Billing page); a member can't",
  async () => {
    const made = await http("POST", "/api/orgs", {
      auth: bearer(carol.token),
      body: { login: org },
    });
    eq(made.status, 201, `create org (${made.text})`);
    orgId = made.json.id;
    const added = await http(
      "PUT",
      `/api/v3/orgs/${org}/memberships/${bob.login}`,
      { auth: bearer(carol.token), body: { role: "member" } },
    );
    eq(added.status, 200, `invite bob (${added.text})`);
    const joined = await http("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
      auth: bearer(bob.token),
      body: { state: "active" },
    });
    eq(joined.status, 200, `bob joins (${joined.text})`);
    const before = calls.length;
    eq((await pressBilling(BASE, bob, "team", org)).status, 404, "member");
    eq(calls.length, before, "a member asks nothing of Stripe");
    await checkout(carol, "team", org);
    const s = lastCall("POST", "/v1/checkout/sessions");
    eq(
      [s?.form.success_url, s?.form.client_reference_id],
      [`${BASE}/orgs/${org}/settings/billing?checkout=done`, String(orgId)],
      "the org's session",
    );
  },
);

await check(
  "portal: refused before any checkout; a session for the recorded customer after",
  async () => {
    refused(
      await pressBilling(BASE, bob, null),
      /no billing record yet: upgrade first/,
      "bob, no customer",
    );
    const r = await pressBilling(BASE, alice, null);
    expect(
      r.status === 303 && r.location.startsWith("https://billing.stripe.com/"),
      `to the portal: ${r.status} ${r.location}`,
    );
    const p = lastCall("POST", "/v1/billing_portal/sessions");
    eq(
      [p?.mockStatus, p?.form.customer, p?.form.return_url],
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
      metadata: { githost_account_id: String(alice.id) },
    });
    const payload = JSON.stringify(ev);
    const bad: [string, HttpResult][] = [
      [
        "missing",
        await http("POST", "/billing/webhook", {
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
    eq((await viewOf(alice)).plan, "free", "plan unchanged");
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
        metadata: { githost_account_id: "999999" },
      }),
    );
    eq([g.status, g.json.outcome], [200, "ignored"], "no such account");
  },
);

// -- the lifecycle --

const SUB = `sub_${R}_a`;
await check(
  "customer.subscription.created (active) → the paid plan, applied after the answer",
  async () => {
    subs.set(SUB, {
      customer: aliceCustomer,
      status: "active",
      price: PRICE_PAID,
      metadata: { githost_account_id: String(alice.id) },
    });
    const r = await deliver(
      event(
        "customer.subscription.created",
        subObject(SUB, aliceCustomer, alice, "active", PRICE_PAID),
      ),
    );
    eq([r.status, r.json.outcome], [200, "queued"], `answer (${r.text})`);
    const v = await until(alice, (v) => v.plan === "paid", "plan paid");
    eq(
      [v.pays, v.renews],
      ["Paid", new Date(1_900_000_000_000).toISOString().slice(0, 10)],
      "the page says what's paid, and when it renews",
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
    refused(
      await pressBilling(BASE, alice, "team"),
      /already has a subscription/,
      "subscribed",
    );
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
    const v = await until(alice, (v) => v.failing, "the failed payment shows");
    eq(v.plan, "team", "plan holds");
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
  eq([v.ended, v.hasCustomer], ["unpaid", true], "the record stays");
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
          metadata: { githost_account_id: String(alice.id) },
        },
      },
    };
    eq(
      (await deliver(event("invoice.paid", inv))).json.outcome,
      "queued",
      "queued",
    );
    const v = await until(alice, (v) => v.plan === "team", "plan team");
    eq([v.pays, v.failing], ["Team", false], "failure cleared");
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
    const v = await viewOf(alice);
    eq([v.plan, v.ended], ["free", "canceled"], "still canceled");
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
      metadata: { githost_account_id: String(alice.id) },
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
      (v) => v.plan === "paid" && v.pays === "Paid" && !v.failing,
      "paid, active",
    );
  },
);

await check(
  "wrong customer on the event: refused and recorded (a replay is a duplicate); the plan doesn't move",
  async () => {
    const before = (await viewOf(alice)).plan;
    const ev = event(
      "customer.subscription.updated",
      subObject(`sub_${R}_x`, "cus_someone_else", alice, "active", PRICE_TEAM),
    );
    const r = await deliver(ev);
    eq([r.status, r.json.outcome], [200, "refused"], `refused (${r.text})`);
    eq((await deliver(ev)).json.outcome, "duplicate", "replay");
    await sleep(300);
    eq((await viewOf(alice)).plan, before, "plan unchanged");
  },
);

await check(
  "right customer on the event, but Stripe says the subscription is someone else's: refused at the re-read",
  async () => {
    const before = (await viewOf(alice)).plan;
    const S3 = `sub_${R}_forged`;
    subs.set(S3, {
      customer: "cus_mallory",
      status: "active",
      price: PRICE_TEAM,
      metadata: { githost_account_id: String(alice.id) },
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
    eq((await viewOf(alice)).plan, before, "plan unchanged");
  },
);

await check(
  "metadata naming another account: refused on the event, and at the re-read when only Stripe's copy names it",
  async () => {
    const before = (await viewOf(alice)).plan;
    const id = `sub_${R}_id`;
    const o = subObject(id, aliceCustomer, alice, "active", PRICE_TEAM);
    o.metadata.githost_account_id = String(bob.id);
    eq(
      (await deliver(event("customer.subscription.updated", o))).json.outcome,
      "refused",
      "the event names bob, whose customer it isn't",
    );
    subs.set(id, {
      customer: aliceCustomer,
      status: "active",
      price: PRICE_TEAM,
      metadata: { githost_account_id: String(bob.id) },
      created: 1_850_000_000,
    });
    eq(
      (
        await deliver(
          event(
            "customer.subscription.updated",
            subObject(id, aliceCustomer, alice, "active", PRICE_TEAM),
          ),
        )
      ).json.outcome,
      "queued",
      "the event names alice",
    );
    for (
      let i = 0;
      i < 50 && !calls.some((c) => c.path === `/v1/subscriptions/${id}`);
      i++
    )
      await sleep(100);
    expect(
      calls.some((c) => c.path === `/v1/subscriptions/${id}`),
      "the subscription was re-read",
    );
    await sleep(300);
    eq((await viewOf(alice)).plan, before, "alice's plan unchanged");
    eq((await viewOf(bob)).plan, "free", "bob's plan unchanged");
  },
);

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
    eq((await viewOf(bob)).plan, "free", "bob free");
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
          c.form.client_reference_id === String(orgId),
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
      metadata: { githost_account_id: String(orgId) },
    });
    const session = {
      id: "cs_test_org",
      object: "checkout.session",
      mode: "subscription",
      customer: orgCustomer,
      subscription: S4,
      client_reference_id: String(orgId),
      metadata: { githost_account_id: String(orgId) },
    };
    eq(
      (await deliver(event("checkout.session.completed", session))).json
        .outcome,
      "queued",
      "queued",
    );
    await until(carol, (v) => v.plan === "team", "org plan team", org);
    eq((await viewOf(carol)).plan, "free", "carol's own plan untouched");
  },
);

await check(
  "Stripe unreachable at the re-read: the webhook still answers 200 at once, and the queue retries until it applies",
  async () => {
    const S5 = `sub_${R}_retry`;
    const dave = await mkUser("dave");
    await checkout(dave, "paid");
    const cus = lastCall("POST", "/v1/checkout/sessions")!.form.customer;
    expect(cus !== undefined, "dave's checkout session names its customer");
    subs.set(S5, {
      customer: cus,
      status: "active",
      price: PRICE_PAID,
      metadata: { githost_account_id: String(dave.id) },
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
      null,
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

await check(
  "back from a canceled Checkout, the page says nothing was charged, and offers Manage billing",
  async () => {
    const erin = await mkUser("erin");
    await checkout(erin, "paid");
    const after = await page(BASE, erin, "/settings/billing?checkout=canceled");
    expect(
      after.text.includes("Manage billing") &&
        after.text.includes("nothing was charged"),
      "back from a canceled Checkout",
    );
  },
);

await check(
  "the org's settings: its owner sees what the org pays for, with Manage billing",
  async () => {
    const v = await viewOf(carol, org);
    eq([v.pays, v.hasCustomer], ["Team", true], "org billing");
    expect(v.text.includes("This organization pays for"), "speaks of the org");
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
await idp.close();
process.exit(failures > 0 ? 1 : 0);
