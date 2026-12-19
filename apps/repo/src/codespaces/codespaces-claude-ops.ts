// The codespaces-claude aspect's operations, in a person's or an organization's keys object (`a<id>`): the agent
// owner's runtime credential, and the lease on a person's login secret (codespaces-claude.ts). api calls these
// only on its own `codespaces-claude` claim, with the agent auth has just vouched for: may hold the login (live,
// not stopped or retired, Remote Control turned on by this very person) or may spend (its owner's). So nothing
// here asks again who the agent is; what's here is the lease's own rules (program
// projects/keys/notebooks/claude-login.md, as login-seed-1 settled them):
//
// - One holder, a container start (its boot), so two containers never rotate each other's refresh token out. It
//   lasts LEASE_MS, renewed each minute; another start asking meanwhile hears only until when.
// - The login is given once per (boot, version), never again: a start that has been given any version is refused a
//   second ask. A person setting it anew bumps the version, and the start holding the lease is given that version
//   once, as `reseeded`, at its next renewal or write-back, recorded in the same transaction. Its write-back of
//   the old version is never kept (writeBack checks the version), so the old chain can't come back.
// - A start asking again for a version it was given is someone else in its container: `lost`, and the lease goes.
// - The one exception to "once per boot", said plainly: a boot is forgotten after BOOTS_KEPT_MS with no call bearing
//   it, so a start silent for 30 days that then asks again would be given the login again. githostd renews each
//   minute while it holds it, and since githost#111 an RC session's shell can read the login anyway.
// - The secret deleted: `gone`, and its lease with it (codespaces-ops deleteSecret).
//
// Interleaving: none. Every operation reads and writes in one synchronous stretch.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import * as CodespacesClaude from "./codespaces-claude.ts";
import * as CodespacesClaudeSql from "./codespaces-claude-sql.ts";
import * as CodespacesSql from "./codespaces-sql.ts";

interface Context {
  readonly storage: Pick<DurableObjectStorage, "transactionSync">;
  readonly sql: SqlStorage;
}

/**
 * How long a boot given the login is remembered after its last call. githostd renews each minute while it holds
 * the lease, so a start that lives for weeks is never given it twice.
 */
const BOOTS_KEPT_MS = 30 * 24 * 3_600_000;

const NAME = CodespacesClaude.LOGIN_NAME;

/**
 * The runtime credential at this level for one agent: CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY, of those
 * its person chose it for (access.md §5), else none. ≤ 4 R, 0 W.
 */
function runtime(context: Context, agentId: number): CodespacesClaude.Runtime {
  let notChosen: CodespacesClaude.RuntimeName | undefined;
  for (const name of CodespacesClaude.RUNTIME_NAMES) {
    const kept = CodespacesSql.selectBoxFor(context.sql, name, agentId);
    if (kept?.chosen === true) return { runtime: { name, box: kept.box } };
    if (kept !== undefined) notChosen ??= name;
  }
  return notChosen === undefined
    ? { runtime: null }
    : { runtime: null, notChosen };
}

/** Whether `runtime` answers this agent one: the same read, so a start and its first model call never disagree. */
function kept(context: Context, agentId: number): CodespacesClaude.RuntimeKept {
  const { runtime: found, notChosen } = runtime(context, agentId);
  return notChosen === undefined
    ? { kept: found !== null }
    : { kept: false, notChosen };
}

/** The lease as it stands, or a free one for `version`. */
function leaseOf(
  sql: SqlStorage,
  version: number,
  now: number,
): CodespacesClaudeSql.LeaseRow {
  return (
    CodespacesClaudeSql.selectLease(sql, NAME) ?? {
      name: NAME,
      version,
      expires_at: null,
      holder: null,
      holder_agent: null,
      lease_until: null,
      updated_at: now,
    }
  );
}

const freed = (
  row: CodespacesClaudeSql.LeaseRow,
  now: number,
): CodespacesClaudeSql.LeaseRow => ({
  ...row,
  holder: null,
  holder_agent: null,
  lease_until: null,
  updated_at: now,
});

/** The login and its version, if the person keeps one here. */
function loginOf(
  sql: SqlStorage,
): { readonly box: string; readonly version: number } | undefined {
  const secret = CodespacesSql.selectSecret(sql, NAME);
  const box = CodespacesSql.selectBox(sql, NAME);
  return secret === undefined || box === undefined
    ? undefined
    : { box, version: secret.version };
}

/**
 * The login, for a container start that has never been given one, and the lease. `held` while another start
 * holds it, the same agent's included; `refused` when this start was given one already, whatever version;
 * `none` when no login is kept here.
 */
function ask(
  context: Context,
  body: CodespacesClaude.LoginAsk,
  now: number,
): CodespacesClaude.LoginGiven {
  const { sql, storage } = context;
  return storage.transactionSync(() => {
    const login = loginOf(sql);
    if (login === undefined) return { kind: "none" };
    CodespacesClaudeSql.forgetBoots(sql, now - BOOTS_KEPT_MS);
    if (CodespacesClaudeSql.bootGiven(sql, body.boot, undefined)) {
      CodespacesClaudeSql.touchBoot(sql, body.boot, now);
      return { kind: "refused" };
    }
    const lease = leaseOf(sql, login.version, now);
    if (
      lease.holder !== null &&
      lease.lease_until !== null &&
      lease.lease_until > now
    )
      return { kind: "held", until: lease.lease_until };
    const until = now + CodespacesClaude.LEASE_MS;
    CodespacesClaudeSql.insertBoot(sql, body.boot, login.version, now);
    CodespacesClaudeSql.putLease(sql, {
      ...lease,
      // What the kept pair expires at is known only for the version it was read at.
      ...(lease.version === login.version
        ? {}
        : { version: login.version, expires_at: null }),
      holder: body.boot,
      holder_agent: body.agentId,
      lease_until: until,
      updated_at: now,
    });
    return {
      kind: "given",
      box: login.box,
      generation: login.version,
      until,
    };
  });
}

/**
 * The start `boot`, holding `generation`'s lease, still there: its lease renewed, and a refreshed pair written back
 * into the secret if it's later than the one kept (or the kept one's expiry isn't known).
 */
function hold(
  context: Context,
  body: CodespacesClaude.LoginHold,
  now: number,
): CodespacesClaude.LoginHeld & { readonly again?: true } {
  const { sql, storage } = context;
  return storage.transactionSync(() => {
    CodespacesClaudeSql.touchBoot(sql, body.boot, now);
    const login = loginOf(sql);
    if (login === undefined) return { kind: "gone" };
    const lease = CodespacesClaudeSql.selectLease(sql, NAME);
    if (
      lease === undefined ||
      lease.holder !== body.boot ||
      lease.holder_agent !== body.agentId ||
      body.generation > login.version
    )
      return { kind: "lost" };
    const until = now + CodespacesClaude.LEASE_MS;
    if (body.generation < login.version) {
      CodespacesClaudeSql.forgetBoots(sql, now - BOOTS_KEPT_MS);
      if (CodespacesClaudeSql.bootGiven(sql, body.boot, login.version)) {
        // Given this version already, and asking as if it hadn't been: someone else in its container took it.
        CodespacesClaudeSql.putLease(sql, freed(lease, now));
        return { kind: "lost", again: true };
      }
      CodespacesClaudeSql.insertBoot(sql, body.boot, login.version, now);
      CodespacesClaudeSql.putLease(sql, {
        ...lease,
        version: login.version,
        expires_at: null,
        lease_until: until,
        updated_at: now,
      });
      return {
        kind: "reseeded",
        box: login.box,
        generation: login.version,
        until,
      };
    }
    const known = lease.version === login.version ? lease.expires_at : null;
    const put = body.put;
    const fresher =
      put !== null && (known === null || put.expiresAt > known)
        ? put
        : undefined;
    const kept =
      fresher !== undefined &&
      CodespacesSql.writeBack(sql, NAME, login.version, fresher.box, now);
    CodespacesClaudeSql.putLease(sql, {
      ...lease,
      version: login.version,
      expires_at: kept ? fresher.expiresAt : known,
      lease_until: until,
      updated_at: now,
    });
    return { kind: "held", until, kept };
  });
}

/** The start `boot` lets the lease go, if it's the one holding it. */
function release(
  context: Context,
  body: CodespacesClaude.LoginRelease,
  now: number,
): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    CodespacesClaudeSql.touchBoot(sql, body.boot, now);
    const lease = CodespacesClaudeSql.selectLease(sql, NAME);
    if (
      lease !== undefined &&
      lease.holder === body.boot &&
      lease.holder_agent === body.agentId
    )
      CodespacesClaudeSql.putLease(sql, freed(lease, now));
  });
}

/** The agent may no longer hold the login (stopped, retired, Remote Control off): any lease of its goes. */
function refuse(
  context: Context,
  body: CodespacesClaude.LoginRefuse,
  now: number,
): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    const lease = CodespacesClaudeSql.selectLease(sql, NAME);
    if (lease !== undefined && lease.holder_agent === body.agentId)
      CodespacesClaudeSql.putLease(sql, freed(lease, now));
  });
}

/**
 * The live login auth's old store held, carried into this person's secret once: kept only when there's none
 * already (the person's own wins), at its old generation, with its lease when api found the holder may keep it.
 */
function carry(
  context: Context,
  body: CodespacesClaude.LoginCarry,
  now: number,
): CodespacesClaude.LoginCarried {
  const { sql, storage } = context;
  return storage.transactionSync(() => {
    if (CodespacesSql.selectSecret(sql, NAME) !== undefined)
      return { carried: false };
    CodespacesSql.insertCarried(sql, {
      name: NAME,
      box: body.box,
      version: body.generation,
      now,
      by: body.by,
    });
    const { holder } = body;
    CodespacesClaudeSql.putLease(sql, {
      name: NAME,
      version: body.generation,
      expires_at: body.expiresAt,
      holder: holder?.boot ?? null,
      holder_agent: holder?.agentId ?? null,
      lease_until: holder?.until ?? null,
      updated_at: now,
    });
    // The holder was given this generation by the old store: it's never given it again.
    if (holder !== null)
      CodespacesClaudeSql.insertBoot(sql, holder.boot, body.generation, now);
    return { carried: true };
  });
}

/** The secret is being deleted: its lease goes with it, in the caller's transaction. */
function forget(sql: SqlStorage, name: string): void {
  if (name === NAME) CodespacesClaudeSql.deleteLease(sql, name);
}

export type { Context };
export { ask, carry, forget, hold, kept, refuse, release, runtime };
