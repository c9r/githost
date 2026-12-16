---
title: Deploying
description: "What a githost instance runs on Cloudflare, what limits it, what it costs, and how plans and billing work."
order: 7
---

# Deploying

**[Installing your own githost isn't ready yet](index.md).** This page is for judging whether you'd
want to: what an instance runs, what limits it, what it costs, and how plans and billing work. The
steps to set it all up will be in [Installing](index.md).

## What runs

Eight Workers: `web`, `api`, `mcp`, `git`, `auth`, `repo`, `hooks` and `engine`.
[ARCHITECTURE.md](../../ARCHITECTURE.md#the-eight-workers) says what each does and who may call whom.
Beside them:

| What                                                             | Where it's kept                                                            |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Accounts, repositories, organizations, inboxes, sessions         | Durable Objects with SQLite, one for each account, repository, and so on   |
| The directory of names, public facts, and sign-in                | Three D1 databases: `githost-directory`, `githost-facts`, `githost-signin` |
| Git packs, archives, release assets, workflow logs and artifacts | The R2 bucket `githost-packs`                                              |
| Session transcripts                                              | The R2 bucket `githost-transcripts`                                        |
| Rendered pages and code reads that never change                  | KV                                                                         |
| Work between Workers                                             | Queues, with one dead-letter queue, `githost-dead`                         |
| The git engine, and what runs workflows                          | Containers                                                                 |

## Containers

**The git engine** has one Container for each repository in use. It starts at the first call that
needs it and sleeps after two idle minutes (`ENGINE_IDLE_MS`). Streamed clones don't need it. Its
disk is a cache: it refills from R2. Its size follows the repository's:

| Instance     | The repository has at most                                                         |
| ------------ | ---------------------------------------------------------------------------------- |
| `basic`      | 2 million objects and 1.6 GB of packs                                              |
| `standard-1` | 12 million and 3.5 GB                                                              |
| `standard-2` | 18 million and 6.5 GB; also an empty repository, or one whose size isn't known yet |
| `standard-3` | 24 million and 10 GB                                                               |
| `standard-4` | anything larger, though past about 15 GB of packs its disk can run out             |

A push that outgrows its engine is refused with "push again", and the retry starts the larger size.
`ENGINE_CLASS_OBJECTS` and `ENGINE_CLASS_BYTES` change the limits.

**Workflows** get a Container for each run, which stops five idle minutes after its last job.

**How many can be awake at once** is your Cloudflare account's limit, not githost's: by default
60 TiB of memory, 15,000 vCPU and 300 TB of disk
([Containers limits](https://developers.cloudflare.com/containers/platform/limits/)). If every
engine were one size:

| Instance     | Memory, vCPU, disk | Awake at once if all were this type | What binds                             |
| ------------ | ------------------ | ----------------------------------- | -------------------------------------- |
| `basic`      | 1 GiB, 1/4, 4 GB   | 60,000                              | vCPU (memory alone would allow 61,440) |
| `standard-1` | 4 GiB, 1/2, 8 GB   | 15,360                              | memory                                 |
| `standard-2` | 6 GiB, 1, 12 GB    | 10,240                              | memory                                 |
| `standard-3` | 8 GiB, 2, 16 GB    | 7,500                               | vCPU (memory alone would allow 7,680)  |
| `standard-4` | 12 GiB, 4, 20 GB   | 3,750                               | vCPU (memory alone would allow 5,120)  |

The number awake is the number of repositories that needed the engine in any two minutes. Past the
limit, a Container doesn't start and the call that needed it fails. Repositories whose engines are
already awake keep working. Cloudflare raises the limit on request.

## Rotating a signing key

The Workers trust one another through signed seals. auth signs the ones that say who's calling, and each
Worker signs its own calls to the others. Rotating one of those keys takes three runs of `pnpm selfhost`,
each with `--rotate-key` naming the ring: `principal` for auth's seals, or a Worker's name (`repo`, `api`,
and so on) for its calls.

1. **Publish.** A new key goes to every Worker, and the old one still signs.
2. **Switch,** at least 15 minutes later. The new key signs, and the old one stays in the ring without
   signing. The
   wait is there because a Durable Object keeps running the code it had until it next goes idle, minutes
   after a deploy says it's done, and before that it can't open what the new key signs.
3. **Retire,** once every seal the old key signed has expired: 16 minutes after the switch for most rings
   (their seals live a minute), and a day and 15 minutes for `repo`'s, whose job tokens live a day. The old key goes.

The engine's key can't be rotated this way yet. Its pack containers take secrets derived from it when they
start, and a switch would shut out every one already running.

A step's wait counts from the end of its run, once every Worker is on the deploy that carries it. If a run
fails before then, run it again without `--rotate-key` to finish it; the next step waits until you have.

Each run says what it did and when the next step may be taken, and it refuses a step that comes too soon.
Where the rotation stands is kept with the instance's keys, so the next run picks up from there.

## Limits on requests

- **Size.** Your zone's plan caps a request's body: 100 MB on Free and Pro, 200 MB on Business. A
  larger push is refused with a 413. A large repository comes in through an import, in parts
  ([Large pushes](../using/repositories.md#large-pushes)).
- **Subrequests.** Every route has a small fixed number, and its Worker's limit is set just above the
  highest, so none grows with the size of anything.

### Rate limits: anonymous callers

githost counts signed-in people's and agents' requests itself ([Rate limits](../api/rate-limits.md)).
Cloudflare's rate-limiting binding counts anonymous ones, by address, approximately, and separately
in each Cloudflare location. It allows periods of 10 or 60 seconds only
([Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)),
so the limit is 60 a minute rather than GitHub's 60 an hour. For GitHub's figure, add a WAF
rate-limiting rule for `/api/v3/*` and `/api/graphql` requests without an `Authorization` header.

## Push hooks run in the Worker Loader

A repository's [push hooks](../using/hooks.md) run in a Dynamic Worker, with no network, no keys and
50 ms of CPU for each call. Dynamic Workers need the Workers Paid plan and bill only when used
([pricing](https://developers.cloudflare.com/dynamic-workers/pricing/)): requests and CPU at Workers
rates, and $0.002 for each distinct Dynamic Worker a day, past 1,000 a month. One is a repository's
`register.ts` at one version, however often it runs. Hook runs don't count toward plans.

## Cost

There's no measured cost for a whole instance yet. These are Cloudflare's prices (Workers Paid,
December 2026):

| Item                              | Included / month | Then                                                              |
| --------------------------------- | ---------------- | ----------------------------------------------------------------- |
| Workers plan                      |                  | $5 / month minimum                                                |
| Worker requests                   | 10 M             | $0.30 / M                                                         |
| Worker CPU                        | 30 M CPU-ms      | $0.02 / M CPU-ms                                                  |
| DO requests                       | 1 M              | $0.15 / M                                                         |
| DO duration                       | 400,000 GB-s     | $12.50 / M GB-s                                                   |
| DO SQLite rows read / written     | 25 B / 50 M      | $0.001 / M, $1.00 / M                                             |
| DO storage                        | 5 GB-month       | $0.20 / GB-month                                                  |
| R2 storage                        | 10 GB-month      | $0.015 / GB-month ($0.0185 for new subscriptions from 2027-01-01) |
| R2 Class A (put, multipart parts) | 1 M              | $4.50 / M                                                         |
| R2 Class B (get, head)            | 10 M             | $0.36 / M                                                         |
| R2 egress                         |                  | free                                                              |
| Container memory                  | 25 GiB-hours     | $0.0000025 / GiB-s ($0.009 / GiB-hour)                            |
| Container CPU (active use only)   | 375 vCPU-minutes | $0.000020 / vCPU-s ($0.072 / vCPU-hour)                           |
| Container disk                    | 200 GB-hours     | $0.00000007 / GB-s                                                |
| Container egress (NA/EU)          | 1 TB             | $0.025 / GB                                                       |

**Container memory is what drives the cost.** A Container is billed for its memory while it's awake,
busy or not: a `standard-2` costs about $0.055 an hour for memory, plus CPU while it works. Ten
`standard-2` engines kept awake all month would cost about $400. The idle time and the size are what
you can change.

## Plans and limits (off by default)

An instance has no plans, no limits and no metering until you set `PLANS`. Set it to sell githost to
others, or to share out your own instance fairly with no billing. Every account, a person's or an
organization's, has one plan: the `default` until it's changed.

`PLANS` is a setting of the `auth` Worker, as JSON:

```json
{
  "default": "free",
  "grace": 1.1,
  "plans": {
    "free": { "label": "Free", "limits": { "ciMinutes": 500, "storage": 1000000000 } },
    "paid": { "label": "Paid", "price": "$10 a month", "stripePrice": "price_…", "limits": { "ciMinutes": 3000, "storage": 25000000000 } }
  }
}
```

- **`ciMinutes`** is workflow minutes in a calendar month (UTC), each job rounded up to a minute.
  **`storage`** is bytes kept: packs, release assets, and workflows' artifacts and caches.
  **`repositories`** and **`agents`** are counts. A limit you leave out is no limit.
- **The numbers are where warnings start.** An account is told at 80% and at 100%. githost refuses
  what would cost more only past the number times `grace`. Repositories and agents have no grace.
  A job that's already running finishes, and nothing stored is deleted.
  [Plan and usage](../api/billing.md#plan-and-usage-plans-a-githost-extension) has what's counted and
  what a refusal says.
- **Pushes are never charged or refused for time,** only for storage.
- **`price`** is what people read. **`stripePrice`** is the Stripe price that buys the plan.
- **`"listed": false`** makes a plan nobody sees or is offered, for your own accounts. Only a site
  administrator can give it. The default plan has to be listed.
- **Your own organization is limited too.** It starts on the default plan like every other account.
  Before you move repositories in, put it on an unlisted plan with no limits, or pushes are refused
  once it's past the default plan's storage.
- **A mistake in `PLANS` fails requests** rather than quietly running with no limits.

A site administrator sets an account's plan with
`PUT /api/v3/admin/accounts/<login>/plan {"plan": "paid"}`.

## Billing with Stripe (optional)

Three things together turn billing on, all in the `auth` Worker, with your own Stripe account:

1. `PLANS` with a `stripePrice` on at least one plan.
2. The secret `STRIPE_SECRET_KEY`: your account's secret key, or better a restricted key that can
   write Customers, Checkout Sessions, Customer portal and Subscriptions.
3. The secret `STRIPE_WEBHOOK_SECRET`: the signing secret (`whsec_…`) of the webhook endpoint below.

Without all three, the pages show no billing and Stripe's webhook answers 404. Plans and their limits
work without Stripe.

### What it does

- **Upgrading:** an account owner (a user for themselves, or an org's owner for the org) chooses a paid plan on the Billing page (Settings → Billing, or the org's settings). githost creates a Stripe customer for the account, records it in the account's Durable Object, and redirects to a Stripe Checkout Session in subscription mode for the plan's price. The session's `client_reference_id`, its metadata and the subscription's metadata name the account (`githost_account`, `githost_account_id`). Success and cancel both return to that page.
- **Managing:** "Manage billing" opens a Stripe customer portal session for the account's recorded customer. There the owner changes plan, updates the card, sees invoices, or cancels.
- **Webhooks:** `POST /billing/webhook` verifies `Stripe-Signature` (HMAC-SHA256, five minutes' tolerance) before reading anything else. It finds the account from githost's metadata, which is only a pointer. It checks the event's customer against the one the account recorded, and records the event id. Then it answers 200 straight away, with one Durable Object call. The account's own queue then applies the event, one at a time: it re-reads the subscription from Stripe, checks that the customer is again the account's, and sets the plan the subscription's current state entitles. So repeated, late and out-of-order deliveries all end at Stripe's current state.
- **Downgrades:** `active`, `trialing` and `past_due` keep the paid plan (`past_due` means Stripe is still retrying the card). `unpaid`, `canceled`, `incomplete_expired` and `paused` fall back to the default plan. Nothing is deleted. Over a limit, the exceeded resource becomes read-only until usage is back under it or the plan rises.

githost calls Stripe's API at version `2026-11-18.endive`. The webhook endpoint should use the same
version.

### Turning it on

In Stripe's Dashboard, first in test mode, then the same again in live mode:

1. **Products and prices:** one product per paid plan, each with a recurring price. Put each price id (`price_…`) in that plan's `stripePrice`.
2. **Customer portal** (Settings → Billing → Customer portal): save a configuration that lets customers cancel (at period end is the kind choice), update payment methods and see invoices. To let them switch plans, add your plans' products and prices under "Subscriptions → customers can switch plans". To use a configuration other than the default, set its id (`bpc_…`) as the `STRIPE_PORTAL_CONFIGURATION` var.
3. **Webhook endpoint** (Developers → Webhooks → Add destination): snapshot events, API version `2026-11-18.endive`, URL `https://<your origin>/billing/webhook`, and these events:
   `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid`, `invoice.payment_failed`.
   Or, with the API: `curl https://api.stripe.com/v1/webhook_endpoints -u "$STRIPE_SECRET_KEY:" -d url=https://<your origin>/billing/webhook -d api_version=2026-11-18.endive -d "enabled_events[]=checkout.session.completed" -d "enabled_events[]=customer.subscription.created" …` (one `enabled_events[]` per event). The response's `secret` is the signing secret.

### Checking it against Stripe's test mode (one command)

With a test-mode secret key (Developers → API keys, test mode), on a machine with this checkout installed:

```
STRIPE_TEST_KEY=sk_test_… node scripts/stripe-check.ts
```

The script starts githost locally with billing on. It runs the pinned Stripe CLI's `stripe listen` (downloaded and verified on the first run), which forwards your test account's events to that githost. Then it goes through the whole round:

- it makes a test price (lookup key `githost_check_paid`, $1 a month, test mode);
- it signs a user up and starts Checkout, then checks the session Stripe holds;
- it subscribes the recorded customer with Stripe's test card;
- it waits for Stripe's real, signed webhooks to move the account to the paid plan;
- it opens the customer portal;
- it cancels in Stripe and waits for the account to fall back to free;
- it deletes the test customer.

`--interactive` prints the Checkout URL so you can pay in a browser with `4242 4242 4242 4242`. The script refuses live keys, and nothing it does is billed. The portal step needs the test-mode portal configuration saved once (step 2 above).

Without an account, `node tests/billing/run.ts --serve` runs the same flows against Stripe's official `stripe-mock`. That covers more cases (replays, reordering, bad signatures, wrong customers, Stripe being unreachable), with webhook fixtures signed as Stripe signs them.

This is the last page of the operator's path. Back to the start: [Installing](index.md).
