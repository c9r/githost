// The Account Domain's composing aspect: its entity types (program notebooks/account-domain.md,
// "The contract"). An account is addressed by its id alone (the D1-assigned id, issued before the
// object is constructed); its login is a field, so a key can never name one account's id with
// another's login.

/** An account's address: the id D1 issued. The object is `AccountDomain.getByName("a" + accountId)`. */
interface AccountRef {
  readonly accountId: number;
}

type AccountType = "User" | "Organization" | "Bot";

/** What defines an account. Its id comes from D1 before construction, so Def extends Ref. */
interface AccountDef extends AccountRef {
  readonly login: string;
  readonly type: AccountType;
  readonly name: string;
  readonly siteAdmin: boolean;
  /** An organization's base role for members' repositories; null otherwise. */
  readonly baseRole: string | null;
  /** An agent's owner, a person or an organization, fixed at creation; null for others. */
  readonly ownerId: number | null;
}

/** The whole account, as reads return it. */
interface AccountVal extends AccountDef {
  readonly bio: string;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
}

/** The SQL row: siteAdmin is 0 or 1. */
type AccountRow = {
  readonly accountId: number;
  readonly login: string;
  readonly type: AccountType;
  readonly name: string;
  readonly bio: string;
  readonly siteAdmin: number;
  readonly baseRole: string | null;
  readonly ownerId: number | null;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
};

function fromAccountRow(row: AccountRow): AccountVal {
  return { ...row, siteAdmin: row.siteAdmin !== 0 };
}

/** The prefix of an Account object's name, and of its entry in a seal's `aud`. */
const ACCOUNT_NAME_PREFIX = "a";

/** The object name (and `aud` entry) of the account `ref`. */
function accountObjectName(ref: AccountRef): string {
  return ACCOUNT_NAME_PREFIX + ref.accountId;
}

export type {
  AccountRef as Ref,
  AccountDef as Def,
  AccountVal as Val,
  AccountRow as Row,
  AccountType as Type,
};
export {
  fromAccountRow as fromRow,
  accountObjectName as objectName,
  ACCOUNT_NAME_PREFIX as NAME_PREFIX,
};
