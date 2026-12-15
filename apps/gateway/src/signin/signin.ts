// The signin aspect's types (docs/selfhost/signin.md): external identities linked to person accounts,
// invites, and the instance's sign-in settings. Its tables live in the Registry DO's SQLite
// (signin-sql.ts), read only on sign-in callbacks and settings pages.

/** An external identity: the provider and the provider's stable id for the person. */
type SignInIdentityRef = {
  readonly provider: string;
  /** The OIDC issuer, or GitHub's web origin: a subject is only unique per issuer. */
  readonly issuer: string;
  readonly subject: string;
};
type SignInIdentityDef = SignInIdentityRef & {
  /** The githost login it signs in as. */
  readonly login: string;
  /** The provider's verified email when last seen, or null. */
  readonly email: string | null;
};
type SignInIdentityVal = SignInIdentityDef & {
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
};

type SignInInviteRef = {
  /** Lowercased. */
  readonly email: string;
};
type SignInInviteDef = SignInInviteRef & {
  readonly invitedBy: string;
};
type SignInInviteVal = SignInInviteDef & {
  readonly createdAt: number;
  readonly usedBy: string | null;
  readonly usedAt: number | null;
};

/** A one-time sign-in link: the hash of its code (the code itself is never stored). */
type SignInLinkRef = {
  readonly hash: string;
};
type SignInLinkDef = SignInLinkRef & {
  /** The person's account it signs in to. */
  readonly login: string;
  readonly createdBy: string;
  readonly expiresAt: number;
};
type SignInLinkVal = SignInLinkDef & {
  readonly createdAt: number;
};

/** An enabled provider and who it trusts: an identity is usable only at the same issuer. */
interface SignInIssuerRef {
  readonly provider: string;
  readonly issuer: string;
}

type JoinMode = "open" | "domains" | "invite";

/** Who claimed the instance as its first administrator, and when. */
interface SignInClaim {
  readonly login: string;
  readonly at: number;
}

interface SignInPolicy {
  readonly join: JoinMode;
  /** Allowed email domains (mode "domains"), lowercased, without "@". */
  readonly domains: readonly string[];
  /** Mode "open": only people whose provider verified an email address (the other modes always need one). */
  readonly verifiedEmail: boolean;
}

interface SignInSettings extends SignInPolicy {
  readonly claimed: SignInClaim | null;
  /** What the instance calls itself (pages, emails); an administrator's runtime setting. */
  readonly name: string;
}

/** Why a new person may not join: the refusal page explains each. */
type Refusal = "email_unverified" | "domain" | "invite" | "email_in_use";

/** Who the provider says signed in. `emails` are the verified ones only, lowercased. */
interface External extends SignInIdentityRef {
  /** The verified email to show and to record (primary if verified), or null. */
  readonly email: string | null;
  readonly emails: readonly string[];
  /** Whether the provider had an email it hadn't verified. */
  readonly unverifiedEmail: boolean;
  readonly name: string;
  /** A username to suggest: GitHub's login, preferred_username, or the email's local part. */
  readonly suggest: string;
}

type Admission =
  | { readonly ok: true; readonly email: string | null }
  | { readonly ok: false; readonly reason: Refusal };

export type {
  SignInIdentityRef as IdentityRef,
  SignInIdentityDef as IdentityDef,
  SignInIdentityVal as IdentityVal,
  SignInInviteRef as InviteRef,
  SignInInviteDef as InviteDef,
  SignInInviteVal as InviteVal,
  SignInLinkRef as LinkRef,
  SignInLinkDef as LinkDef,
  SignInLinkVal as LinkVal,
  JoinMode,
  SignInIssuerRef as IssuerRef,
  SignInClaim as Claim,
  SignInPolicy as Policy,
  SignInSettings as Settings,
  Refusal,
  External,
  Admission,
};
