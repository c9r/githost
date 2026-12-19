// An account's billing as its owner has it: the Billing page (Settings → Billing, or an
// organization's settings), read from its HTML and posted to as its forms post, and the plan in
// force from REST. The host serves billing to people only, on these pages; there is no JSON
// route for it. Shared by tests/billing/run.ts and scripts/stripe-check.ts.

/** Someone signed in: their session cookie's value, and a full token for REST. */
export interface Person {
  readonly login: string;
  readonly id: number;
  readonly token: string;
  readonly session: string;
}

/** What the page and REST say of an account's billing. */
export interface View {
  /** The page's status; the rest is empty unless it's 200. */
  readonly status: number;
  /** The plan in force, by name (GET /user/plan, or the organization's). */
  readonly plan: string;
  /** Manage billing is offered: Stripe has a customer for the account. */
  readonly hasCustomer: boolean;
  /** The paid plan's label while a subscription holds, else null. */
  readonly pays: string | null;
  /** The day the subscription renews or ends (YYYY-MM-DD), while one holds. */
  readonly renews: string | null;
  /** How a subscription that no longer holds ended, in Stripe's word ("unpaid"), else null. */
  readonly ended: string | null;
  /** The last payment failed and Stripe is trying again. */
  readonly failing: boolean;
  /** The plans offered, by label. */
  readonly offers: readonly string[];
  /** The page's words, without markup. */
  readonly text: string;
}

export interface Answer {
  readonly status: number;
  readonly location: string;
  readonly html: string;
  readonly text: string;
}

/** One request to a page as `who`'s browser makes it; redirects aren't followed. */
export async function page(
  base: string,
  who: Person | null,
  path: string,
  form?: Readonly<Record<string, string>>,
): Promise<Answer> {
  const headers: Record<string, string> = { origin: base };
  if (who !== null) headers["cookie"] = `githost_session=${who.session}`;
  if (form !== undefined)
    headers["content-type"] = "application/x-www-form-urlencoded";
  const r = await fetch(base + path, {
    method: form === undefined ? "GET" : "POST",
    redirect: "manual",
    headers,
    body: form === undefined ? null : new URLSearchParams(form).toString(),
  });
  const html = await r.text();
  return {
    status: r.status,
    location: r.headers.get("location") ?? "",
    html,
    // Astro separates interpolations with comments.
    text: html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " "),
  };
}

/** The page `org`'s billing is on, or the person's own. */
export const billingPath = (org: string | null): string =>
  org === null ? "/settings/billing" : `/orgs/${org}/settings/billing`;

/** `who`'s own billing, or `org`'s as `who` sees it. */
export async function viewBilling(
  base: string,
  who: Person,
  org: string | null = null,
): Promise<View> {
  // The plan first: the subscription is recorded before the plan it entitles is set, so a page
  // read after the plan is never behind it.
  const r = await fetch(
    `${base}/api/v3/${org === null ? "user" : `orgs/${org}`}/plan`,
    { headers: { authorization: `Bearer ${who.token}` } },
  );
  const body: unknown = await r.json();
  const plan =
    body !== null &&
    typeof body === "object" &&
    "plan" in body &&
    body.plan !== null &&
    typeof body.plan === "object" &&
    "name" in body.plan
      ? String(body.plan.name)
      : "";
  const p = await page(base, who, billingPath(org));
  const box =
    /<section[^>]*id="billing"[\s\S]*?<\/section>/.exec(p.html)?.[0] ?? "";
  const words = box
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
  return {
    status: p.status,
    plan,
    hasCustomer: box.includes('value="billing-portal"'),
    pays: /\bpays? for (\S+) through Stripe/.exec(words)?.[1] ?? null,
    renews: /<time[^>]*datetime="(\d{4}-\d{2}-\d{2})/.exec(box)?.[1] ?? null,
    ended: /subscription has ended \(([^)]+)\)/.exec(words)?.[1] ?? null,
    failing: words.includes("The last payment failed"),
    offers: [...words.matchAll(/Upgrade to (\S+)/g)].map((m) => m[1] ?? ""),
    text: p.text,
  };
}

/** Press Upgrade (with `plan`), or Manage billing (`plan` null), on the billing page. */
export const pressBilling = (
  base: string,
  who: Person,
  plan: string | null,
  org: string | null = null,
): Promise<Answer> =>
  page(
    base,
    who,
    billingPath(org),
    plan === null
      ? { action: "billing-portal" }
      : { action: "billing-checkout", plan },
  );
