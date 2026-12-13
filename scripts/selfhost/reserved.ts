// Logins this release reserves that an instance's accounts already hold (apps/gateway/src/accounts/
// names.ts). A release can reserve a new top-level path, `docs` say. githost treats a reserved
// login as no account's: after the deploy, an account that took it before answers 404 in the
// browser, the API and git, with its repositories, and can't sign in. Its data stays stored.
// githost has no rename, so `pnpm selfhost` refuses, naming each such account, until the operator
// has decided and passes --accept-reserved.
import { RESERVED } from "../../apps/gateway/src/accounts/names.ts";

/** An account row from the accounts database (DB_ACCOUNTS, the Registry's read copy): both
 * columns are NOT NULL there. */
export interface AccountRow {
  login: string;
  type: string;
}

/** The query: accounts whose login is reserved. One D1 query, bounded by the reserved list. */
export function reservedQuery(
  reserved: ReadonlySet<string> = RESERVED,
): string {
  const list = [...reserved]
    .map((r) => `'${r.toLowerCase().replaceAll("'", "''")}'`)
    .join(", ");
  return `SELECT login, type FROM accounts WHERE login_lc IN (${list}) ORDER BY login_lc`;
}

/** The rows of `wrangler d1 execute --json` output: [{ results: [...] }, …]. The query names
 * both columns, so each row has them. */
export function rowsOf(stdout: string): AccountRow[] {
  const out = JSON.parse(stdout) as { results?: AccountRow[] }[];
  return out.flatMap((r) => r.results ?? []);
}

/** The accounts among `rows` whose login is reserved (checked again here, not only in SQL). */
export function reservedTaken(
  rows: AccountRow[],
  reserved: ReadonlySet<string> = RESERVED,
): AccountRow[] {
  return rows.filter((r) => reserved.has(r.login.toLowerCase()));
}

/** The refusal: nothing when no account holds a reserved login. */
export function reservedRefusal(taken: AccountRow[]): string | undefined {
  if (taken.length === 0) return undefined;
  const kind = (t: string) =>
    t === "Organization"
      ? "an organization"
      : t === "Bot"
        ? "an agent"
        : t === "User"
          ? "a person"
          : "an account";
  const names = taken.map((r) => `${r.login} (${kind(r.type)})`).join(", ");
  const one = taken.length === 1;
  return [
    `this release reserves ${one ? "a login an account" : "logins that accounts"} here already ${one ? "holds" : "hold"}: ${names}.`,
    `githost serves its own pages there, and treats a reserved login as no account's. After this deploy ${one ? "that account" : "those accounts"}`,
    `and ${one ? "its" : "their"} repositories answer 404 in the browser, the API and git, and can't sign in. The data stays stored.`,
    "githost has no rename yet. Tell the owners and move what they need (clone their repositories, push them",
    "to an account with another login) first, then rerun with --accept-reserved.",
  ].join("\n");
}
