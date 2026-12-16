// An instance's plans, in words: what /pricing says about the limits the operator configured
// (auth's PLANS; docs/selfhost/deploy.md, "Plans and limits"). Nothing here names a host.
import type * as Service from "@githost/auth/service";

type Plan = Service.PublicPlan;
type Limit = keyof Plan["limits"];

/** Storage in decimal units, as the limits are written (1 GB = 10^9 bytes). */
export function storage(n: number): string {
  for (const [u, s] of [
    [1e12, "TB"],
    [1e9, "GB"],
    [1e6, "MB"],
  ] as const)
    if (n >= u) return `${Number((n / u).toFixed(1))} ${s}`;
  return `${n} bytes`;
}

const count = (n: number): string => n.toLocaleString("en-US");

/** Whether every plan leaves this limit unset. */
export const everyUnlimited = (plans: readonly Plan[], k: Limit): boolean =>
  plans.length > 0 && plans.every((p) => p.limits[k] === null);

/** What every plan has unlimited of, in words ("repositories and agents"); "" for nothing. */
export function unlimitedOf(plans: readonly Plan[]): string {
  const of = (["repositories", "agents"] as const).filter((k) =>
    everyUnlimited(plans, k),
  );
  return of.join(" and ");
}

/** A plan's rows for its card: CI minutes and storage always, the counts only where some plan limits them. */
export function rows(
  plans: readonly Plan[],
  p: Plan,
): { k: string; v: string }[] {
  const l = p.limits;
  const out = [
    {
      k: "CI minutes",
      v: l.ciMinutes === null ? "Unlimited" : `${count(l.ciMinutes)} a month`,
    },
    { k: "Storage", v: l.storage === null ? "Unlimited" : storage(l.storage) },
  ];
  if (!everyUnlimited(plans, "repositories"))
    out.push({
      k: "Repositories",
      v: l.repositories === null ? "Unlimited" : count(l.repositories),
    });
  if (!everyUnlimited(plans, "agents"))
    out.push({
      k: "Agents",
      v: l.agents === null ? "Unlimited" : count(l.agents),
    });
  return out;
}

/** One plan's limits as a phrase: "unlimited repositories and agents, 500 CI minutes a month and 1 GB of storage". */
export function limitsPhrase(p: Plan): string {
  const l = p.limits;
  const unlimited = (["repositories", "agents"] as const).filter(
    (k) => l[k] === null,
  );
  const parts: string[] = [];
  if (unlimited.length > 0) parts.push(`unlimited ${unlimited.join(" and ")}`);
  if (l.repositories !== null)
    parts.push(`${count(l.repositories)} repositories`);
  if (l.agents !== null) parts.push(`${count(l.agents)} agents`);
  parts.push(
    l.ciMinutes === null
      ? "unlimited CI minutes"
      : `${count(l.ciMinutes)} CI minutes a month`,
  );
  parts.push(
    l.storage === null
      ? "unlimited storage"
      : `${storage(l.storage)} of storage`,
  );
  return parts.length === 1
    ? parts[0]!
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;
}

/** Whether a plan's price says it costs nothing: auth's "Free", or an operator's own zero ("$0",
 *  "€0.00", "0"). githost.ai's says "$0". */
export const costsNothing = (price: string | null): boolean =>
  price !== null &&
  /^(free|\D{0,3}\s?0+([.,]0+)?(\s?\D{0,3})?)$/i.test(price.trim());

/** The one plan, when an instance has exactly one and it costs nothing. */
export const onlyFree = (plans: readonly Plan[] | null): Plan | undefined =>
  plans !== null && plans.length === 1 && costsNothing(plans[0]!.price)
    ? plans[0]
    : undefined;
