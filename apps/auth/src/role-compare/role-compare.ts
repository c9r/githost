// The comparison of the role rule that decides with the one that replaces it, over every Tenant there
// is (auth's scheduled handler): each run asks the next few pages, a Tenant at a time in the order of
// the directory's accounts, and adds up what the Tenants count (repo's GET /reach/compare). It changes
// no role. The log has each page that differs, each Tenant that never answered, and a last line once
// the last account is past, so a Tenant left out can't look like one that agrees. It goes when the new
// rule decides: this folder, its table, its step and repo's route.
//
// Subrequests: where it got to (1), the accounts from there (1), PAGES Tenants' pages, and the write
// (1). Once it's done, the first alone.
import { query, reads, type Query } from "@githost/directory/d1";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import type { Env } from "../cloudflare.ts";
import { signService } from "../sign.ts";
import * as SignInD1 from "../signin/signin-d1.ts";

/** Goes up to compare everything again, as when the comparison or the new rule changed. */
const RUN = 2;
/** Tenants' pages one run asks, one after another. */
const PAGES = 3;
/** Asks a Tenant may miss, a run apart, before it's counted as unanswered and passed. */
const MISSES = 3;

type Page = Awaited<ReturnType<typeof TenantClient.compareRoles>>;
type From = Parameters<typeof TenantClient.compareRoles>[2];

/** One page of a Tenant's. */
type Ask = (tenantId: number, from: From) => Promise<Page>;

type Progress = {
  readonly run: number;
  /** The account being asked, or the last one finished where `agentId` is 0. */
  readonly accountId: number;
  readonly agentId: number;
  readonly repoId: number;
  readonly misses: number;
  readonly tenants: number;
  readonly unanswered: number;
  readonly pairs: number;
  readonly roles: number;
  readonly reviews: number;
  readonly limits: number;
  readonly doneAt: number | null;
};

const START: Progress = {
  run: RUN,
  accountId: 0,
  agentId: 0,
  repoId: 0,
  misses: 0,
  tenants: 0,
  unanswered: 0,
  pairs: 0,
  roles: 0,
  reviews: 0,
  limits: 0,
  doneAt: null,
};

const progressQuery: Query<Progress[]> = {
  sql:
    "SELECT run, account_id AS accountId, agent_id AS agentId, repo_id AS repoId, misses, tenants, " +
    "unanswered, pairs, roles, reviews, limits, done_at AS doneAt FROM role_compare",
  params: [],
};

/** The next accounts with a Tenant: `from` itself while it's part way, else those after it. */
function accountsQuery(from: Progress): Query<{ id: number }[]> {
  return {
    sql: "SELECT id FROM accounts WHERE id >= ? ORDER BY id LIMIT ?",
    params: [
      from.agentId > 0 || from.misses > 0 ? from.accountId : from.accountId + 1,
      PAGES,
    ],
  };
}

/** `to` in place of `from`, unless another run has moved on since `from` was read. */
function moveQuery(from: Progress, to: Progress): Query<{ one: number }[]> {
  return {
    sql:
      "UPDATE role_compare SET run = ?, account_id = ?, agent_id = ?, repo_id = ?, misses = ?, " +
      "tenants = ?, unanswered = ?, pairs = ?, roles = ?, reviews = ?, limits = ?, done_at = ? " +
      "WHERE run = ? AND account_id = ? AND agent_id = ? AND repo_id = ? AND misses = ? RETURNING one",
    params: [
      to.run,
      to.accountId,
      to.agentId,
      to.repoId,
      to.misses,
      to.tenants,
      to.unanswered,
      to.pairs,
      to.roles,
      to.reviews,
      to.limits,
      to.doneAt,
      from.run,
      from.accountId,
      from.agentId,
      from.repoId,
      from.misses,
    ],
  };
}

/** A Tenant's page, on auth's claim for this and nothing else. */
const asks =
  (env: Env): Ask =>
  async (tenantId, from) =>
    await TenantClient.compareRoles(
      {
        TenantDomain: env.TenantDomain,
        token: await signService({
          keys: env.SERVICE_KEYS,
          purpose: "role-compare",
          aud: ["repo"],
          acting: { anonymous: true },
          rid: crypto.randomUUID(),
        }),
      },
      { tenantId },
      from,
    );

/** `at` after one more page of `tenantId`'s. A Tenant that doesn't answer is asked again next run. */
async function step(
  at: Progress,
  tenantId: number,
  ask: Ask,
): Promise<Progress> {
  const here =
    at.accountId === tenantId
      ? at
      : { ...at, accountId: tenantId, agentId: 0, repoId: 0, misses: 0 };
  let page: Page;
  try {
    page = await ask(tenantId, { agentId: here.agentId, repoId: here.repoId });
  } catch (error) {
    const misses = here.misses + 1;
    if (misses < MISSES) return { ...here, misses };
    console.error(
      "role compare: t" + String(tenantId) + " unanswered",
      error instanceof HttpError
        ? { status: error.status, type: error.type, message: error.message }
        : String(error),
    );
    return {
      ...here,
      agentId: 0,
      repoId: 0,
      misses: 0,
      unanswered: here.unanswered + 1,
    };
  }
  const { next, pairs, roles, reviews, limits } = page;
  if (roles + reviews + limits > 0)
    console.warn(
      "role compare: t" +
        String(tenantId) +
        " differs " +
        JSON.stringify({ pairs, roles, reviews, limits }),
    );
  return {
    ...here,
    agentId: next?.agentId ?? 0,
    repoId: next?.repoId ?? 0,
    misses: 0,
    tenants: here.tenants + (next === null ? 1 : 0),
    pairs: here.pairs + pairs,
    roles: here.roles + roles,
    reviews: here.reviews + reviews,
    limits: here.limits + limits,
  };
}

/** One run: the next PAGES pages, or the last line when no account is left. */
async function compareRoles(
  env: Env,
  now: number,
  ask: Ask = asks(env),
): Promise<void> {
  const signin = reads(env.signin);
  const [kept] = await query(signin, progressQuery);
  if (kept === undefined || kept.run > RUN) return;
  if (kept.run === RUN && kept.doneAt !== null) return;
  let at = kept.run === RUN ? kept : START;
  const accounts = await query(reads(env.directory), accountsQuery(at));
  if (accounts.length === 0) at = { ...at, doneAt: now };
  let i = 0;
  for (let pages = 0; pages < PAGES; pages++) {
    const account = accounts[i];
    if (account === undefined) break;
    at = await step(at, account.id, ask);
    if (at.misses > 0) break;
    if (at.agentId === 0) i++;
  }
  const [moved] = await SignInD1.write(SignInD1.writer(signin), [
    moveQuery(kept, at),
  ]);
  if (moved.length > 0 && at.doneAt !== null)
    console.log(
      "role compare: done, every account asked " +
        JSON.stringify({
          run: at.run,
          tenants: at.tenants,
          unanswered: at.unanswered,
          pairs: at.pairs,
          roles: at.roles,
          reviews: at.reviews,
          limits: at.limits,
        }),
    );
}

export type { Ask, Progress };
export { MISSES, PAGES, compareRoles };
