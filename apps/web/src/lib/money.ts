// Notional dollars as a person reads them: cents on an agent's page, its header, Budget card and
// ledger alike, with the ledger's exact figure kept for a title.

/** "$12.40", "$0.04", "$1,250": notional dollars as a person reads them. */
export function usd(n: number): string {
  const cents = Math.abs(n) < 1000;
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 })}`;
}

/** As `usd`, but a sum too small to show in cents reads "<$0.01", not "$0.00". */
export function usdRow(n: number): string {
  return n > 0 && n < 0.005 ? "<$0.01" : usd(n);
}

/**
 * Dollars as exact as the ledger keeps them: cents, or to the tenth of a cent where the amount has
 * one ($0.435), so a ledger's rows add up to the totals beside them. Rounded only here, for display.
 */
export function usdExact(n: number): string {
  const r = Math.round(n * 10_000) / 10_000;
  const whole = (k: number) => Math.abs(r * k - Math.round(r * k)) < 1e-6;
  const d = whole(100) ? 2 : whole(1000) ? 3 : 4;
  return `$${r.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
}

/**
 * Spent or left, in cents rounded down, never up: an agent shown "$0.10 left" has at least that.
 * (A budget is shown as it was set, with `usdExact`.)
 */
export function usdDown(n: number): string {
  // To the micro-dollar first, so a float a hair under a cent doesn't lose it.
  return usd(Math.floor(Math.round(n * 1_000_000) / 10_000) / 100);
}
