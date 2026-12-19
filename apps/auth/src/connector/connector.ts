// The connector aspect's wire types: the OAuth authorization server's state, kept at the person who
// authorized. auth's service scope serves the public OAuth URLs and calls these routes; a code and a
// refresh token name their account, so the token endpoint reaches it with no lookup.

import type * as Service from "../service/service.ts";

/** POST /connector/codes: the person approved this request. */
interface ConnectorCodeBody {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly resource: string;
  /** PKCE, S256 only. */
  readonly codeChallenge: string;
}

/** POST /connector/codes' answer: a one-use code. */
interface ConnectorCode {
  readonly code: string;
  readonly expiresAt: number;
}

/** POST /connector/token: the bearer is the code or refresh token; the body completes it. */
type ConnectorTokenBody =
  | {
      readonly grantType: "authorization_code";
      readonly clientId: string;
      readonly redirectUri: string;
      readonly codeVerifier: string;
    }
  | { readonly grantType: "refresh_token"; readonly clientId: string };

/** POST /connector/revoke: the bearer is the access or refresh token; the client gives it back. */
interface ConnectorRevokeBody {
  readonly clientId: string;
}

/** POST /connector/token's answer, in OAuth's own field names (RFC 6749 5.1). */
interface ConnectorTokens {
  readonly access_token: string;
  readonly token_type: "Bearer";
  readonly expires_in: number;
  readonly refresh_token: string;
  readonly scope: string;
}

/** GET /connector/grants. */
type ConnectorGrants = Service.ConnectionList;

export type {
  ConnectorCodeBody as CodeBody,
  ConnectorCode as Code,
  ConnectorTokenBody as TokenBody,
  ConnectorRevokeBody as RevokeBody,
  ConnectorTokens as Tokens,
  ConnectorGrants as Grants,
};
