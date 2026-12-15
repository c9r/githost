// The notice aspect's ops: what a payer's people should hear about the account itself (billing's
// failed payment, a plan that lapsed), kept at the payer's Account and read there: GET /notice, the
// newest still current, and GET /notices, the list. Ported from gateway's accountNotice, its
// delivery to people's inboxes not yet: these are read where the account's pages show them.
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import type * as Plan from "../plan/plan.ts";
import { signService } from "../sign.ts";
import * as NoticeSql from "./notice-sql.ts";

/** A notice is the account's current one for this long. */
const CURRENT_MS = 30 * 24 * 3600_000;

/** Most notices one page lists. */
const MAX_PAGE = 50;

/** The payer's plan page, where a notice links when it names none: a person's or an org's. */
function planPage(entity: Account.Val): string {
  return entity.type === "Organization"
    ? "/orgs/" + encodeURIComponent(entity.login) + "/settings#plan"
    : "/settings/billing";
}

/**
 * Tell the account's people `title`, once per `key` (a repeat is the same notice), linking to `url`
 * or the plan page. Synchronous: it's written in the stretch that decided it.
 */
function record(
  context: Account.Context,
  key: string,
  title: string,
  url: string | null,
  now: number,
): void {
  const { sql, entity } = context;
  if (
    NoticeSql.insertNotice(sql, {
      noticeKey: key,
      title,
      url: url ?? planPage(entity),
      at: now,
    })
  )
    NoticeSql.pruneNotices(sql);
}

/**
 * The account's notices are the person's own, or an organization's owners' (its Tenant says, 1);
 * never an agent's. 403 otherwise.
 */
async function requireReader(access: Account.ContextAccess): Promise<void> {
  const { context } = access;
  const { entity } = context;
  const principal = AccountOps.principalOf(access);
  if (principal !== undefined && principal.kind === "user") {
    if (entity.type === "User" && principal.id === entity.accountId) return;
    if (entity.type === "Organization") {
      const token = await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "members",
        aud: ["repo"],
        acting: { for: principal.id },
        rid: access.rid,
      });
      const which = await TenantClient.membersWhich(
        { TenantDomain: context.env.TenantDomain, token },
        { tenantId: entity.accountId },
        { ids: [principal.id] },
      );
      if (which.owners.includes(principal.id)) return;
    }
  }
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message:
      "An account's notices are its person's, or its organization's owners'",
  });
}

/** GET /notice: the newest notice of the last CURRENT_MS; null: none. */
async function current(
  access: Account.ContextAccess,
): Promise<Plan.NoticeView> {
  await requireReader(access);
  const [newest] = NoticeSql.selectNotices(access.context.sql, null, 1);
  return {
    notice:
      newest === undefined || newest.at < Date.now() - CURRENT_MS
        ? null
        : {
            key: newest.noticeKey,
            title: newest.title,
            url: newest.url,
            at: newest.at,
          },
  };
}

/** GET /notices?before=&limit=: newest first; `next` is the `before` of the next page. */
async function list(
  access: Account.ContextAccess,
  url: URL,
): Promise<Plan.NoticeList> {
  await requireReader(access);
  const before = url.searchParams.get("before");
  const limit = Number(url.searchParams.get("limit") ?? String(MAX_PAGE));
  if (
    (before !== null && !/^\d{1,16}$/.test(before)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_PAGE
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "before: a time in ms; limit: 1 to " + String(MAX_PAGE),
    });
  const rows = NoticeSql.selectNotices(
    access.context.sql,
    before === null ? null : Number(before),
    limit + 1,
  );
  const page = rows.slice(0, limit);
  return {
    notices: page.map((n) => ({
      key: n.noticeKey,
      title: n.title,
      url: n.url,
      at: n.at,
    })),
    next: rows.length > limit ? (page.at(-1)?.at ?? null) : null,
  };
}

export { current, list, planPage, record };
