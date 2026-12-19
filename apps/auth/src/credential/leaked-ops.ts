// Credentials found where they leaked (program projects/platform/issues/secret-scanning.md): in a
// transcript, or in a write a repository would publish. At the account they belong to, by their
// hashes (SHA-256 hex of the text, as the Token table keeps them): each live one ends at once, and
// its holder hears where it was found, by its name and id, never its text. A hash that names no live
// credential here is counted and nothing more, so a string that only looks like a token tells no
// one anything.
//
// Which ones end here: personal tokens (ghp_), web sessions (gho_), agents' session tokens, and
// connector access and refresh tokens (ghu_, ghr_), whose whole connection ends with every token it
// issued, as giving one back does. Runner and installation tokens aren't kept in these tables and
// aren't ended yet: they count as unknown (the design's "missing").
//
// Nothing is logged of a credential but its id.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as ConnectorOps from "../connector/connector-ops.ts";
import * as ConnectorSql from "../connector/connector-sql.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as Credential from "./credential.ts";
import * as CredentialOps from "./credential-ops.ts";
import * as CredentialSql from "./credential-sql.ts";

/** Most hashes one call ends: a write's or an append's MAX_LEAKS. */
const MAX_LEAKED_HASHES = 32;

/** Longest `where` a caller may give: a repository, a commit and a path, or a session. */
const MAX_WHERE = 400;

function parseLeakedBody(body: unknown): Credential.LeakedBody {
  const hashes: unknown = AccountOps.isRecord(body)
    ? body["hashes"]
    : undefined;
  const where: unknown = AccountOps.isRecord(body) ? body["where"] : undefined;
  if (
    !Array.isArray(hashes) ||
    hashes.length === 0 ||
    hashes.length > MAX_LEAKED_HASHES ||
    !hashes.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))
  )
    throw new HttpError({ status: 422, type: "invalid", message: "hashes" });
  if (
    typeof where !== "string" ||
    where.length === 0 ||
    where.length > MAX_WHERE
  )
    throw new HttpError({ status: 422, type: "invalid", message: "where" });
  return {
    hashes: hashes.filter((h): h is string => typeof h === "string"),
    where,
  };
}

/**
 * End each live credential of this account that `hashes` names, and tell its people. Whether an
 * agent's grant version went up, for the route to deliver.
 */
function revokeLeaked(
  context: Account.Context,
  body: Credential.LeakedBody,
  now: number,
): Credential.LeakedResult & { readonly grantChanged: boolean } {
  const { sql, entity } = context;
  const revoked: string[] = [];
  let unknown = 0;
  let grantChanged = false;
  for (const hash of new Set(body.hashes)) {
    const token = CredentialSql.selectByHash(sql, hash);
    if (
      token !== undefined &&
      token.accountId === entity.accountId &&
      Credential.isLive(token, now)
    ) {
      if (token.kind === "p") {
        grantChanged =
          CredentialOps.revokeToken(
            context,
            token.tokenId,
            now,
            // githost ends it, not a person: as a token ended when its maker left.
            Audit.NOBODY,
          ) || grantChanged;
        tell(
          context,
          token.tokenId,
          `Your token "${token.name}"`,
          body.where,
          now,
        );
      } else {
        CredentialSql.deleteSession(sql, entity.accountId, hash);
        tell(context, token.tokenId, "A web session of yours", body.where, now);
      }
      revoked.push(token.tokenId);
      continue;
    }
    if (CredentialSql.deleteSessionTokenByHash(sql, entity.accountId, hash)) {
      const id = "session-token:" + hash.slice(0, 12);
      tell(context, id, "A session token of yours", body.where, now);
      revoked.push(id);
      continue;
    }
    const connection = endConnection(sql, hash, now);
    if (connection !== undefined) {
      const id = "connector:" + connection.id;
      tell(
        context,
        id,
        `Your connection "${connection.clientName}"`,
        body.where,
        now,
      );
      revoked.push(id);
      continue;
    }
    unknown += 1;
  }
  // Each line names what ended and where, never a credential's text or hash.
  if (revoked.length > 0)
    console.log(
      JSON.stringify({
        event: "credential-leaked",
        accountId: entity.accountId,
        revoked,
        where: body.where,
      }),
    );
  return { revoked, unknown, grantChanged };
}

/**
 * The connection a live connector access or refresh token with this hash belongs to, ended with every
 * token it issued; undefined when the hash names no live one, or its connection no longer stands.
 */
function endConnection(
  sql: SqlStorage,
  hash: string,
  now: number,
): ConnectorSql.GrantRow | undefined {
  const token =
    ConnectorSql.selectToken(sql, hash, "access") ??
    ConnectorSql.selectToken(sql, hash, "refresh");
  if (
    token === undefined ||
    token.revokedAt !== null ||
    (token.expiresAt !== null && now >= token.expiresAt)
  )
    return undefined;
  const grant = ConnectorSql.selectGrant(sql, token.grantId);
  if (grant === undefined || !ConnectorOps.stands(grant, now)) return undefined;
  return ConnectorSql.revokeGrant(sql, grant.id, now) ? grant : undefined;
}

/** Its people hear it (an agent's person too, NoticeOps.record), once per credential. */
function tell(
  context: Account.Context,
  id: string,
  what: string,
  where: string,
  now: number,
): void {
  NoticeOps.record(
    context,
    "leaked:" + id,
    `${what} was found ${where}, so githost ended it. Make a new one if you still need it.`,
    "/settings/tokens",
    now,
  );
}

export { MAX_LEAKED_HASHES, parseLeakedBody, revokeLeaked };
