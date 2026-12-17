// The keys Domain's ops: saving a key and where it may go, giving an agent its use, taking it away, and
// the engine's question on every request that would carry one.
//
// Who may: Repo decides who may manage a repository's keys (keys-http.ts) and says who they are. What an
// agent may do is asked of the repository's payer's Tenant at every use and kept by nobody, so a use
// taken away, a grant narrowed or an agent cut off holds from the next request.
//
// A key an agent saved (Def's saverHome; program projects/keys/notebooks/deploy-keys.md) stays that agent's, and
// the repository's: only its saver gives it, to agents whose chain includes it (requireGiver, admit), never to
// workflows or the mirror (agentsKeyRefused). Below it is asked as the key is given; a use given stands until it's
// taken away, though the user is moved from under the saver, or the saver retires. Its value is given again only by
// its saver, someone above it, or a person who administers the repository (replacing, requireAbove), and once the
// saver has retired they're who gives it, an agent only below itself. A person's key stays a person's: no agent
// gives it or changes it.
//
// Interleaving: each await here (a seal, the Tenant) lets other requests in. What was read before one is
// read again after it, and the write or the answer follows in the same synchronous stretch.
import { isAgentId } from "@githost/directory/read";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as KeyPlace from "@githost/lib/key-place";
import {
  KNOWN_KEYS,
  keyShapeOf,
  knownKeyByValue,
  type KnownKey,
} from "@githost/lib/known-keys";
import { canSeal, sealBox } from "@githost/lib/sealed-box";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import type * as Tenant from "../tenant/tenant.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as Keys from "./keys.ts";
import * as KeysSql from "./keys-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });
/** A refusal the pages answer in their own way, by its type: the message may be reworded. */
const refusal = (status: 409 | 422, type: string, message: string): HttpError =>
  new HttpError({ status, type, message });
const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const idOf = (context: Keys.Context, number: number): string =>
  KeyPlace.formatKeyId({ scope: Keys.keysName(context.ref), number });

const userView =
  (lastSent: ReadonlyMap<number, number>) =>
  (user: Keys.UserVal): Keys.UserView => ({
    agentId: user.agentId,
    ownerId: user.ownerId,
    fromId: user.fromId === 0 ? null : user.fromId,
    givenBy: user.givenBy,
    givenAt: user.givenAt,
    until: user.until,
    mayPassOn: user.mayPassOn,
    lastUsedAt: lastSent.get(user.agentId) ?? null,
  });

const workflowsView = (
  row: KeysSql.WorkflowsRow | undefined,
  lastUsedAt: number | undefined,
): Keys.WorkflowsView | null =>
  row === undefined
    ? null
    : {
        givenBy: row.givenBy,
        givenAt: row.givenAt,
        until: row.until,
        lastUsedAt: lastUsedAt ?? null,
      };

const mirrorView = (
  row: KeysSql.MirrorRow | undefined,
  lastUsedAt: number | undefined,
): Keys.MirrorView | null =>
  row === undefined
    ? null
    : {
        givenBy: row.givenBy,
        givenAt: row.givenAt,
        lastUsedAt: lastUsedAt ?? null,
      };

const viewOf = (
  context: Keys.Context,
  key: Keys.Val,
  users: readonly Keys.UserVal[],
): Keys.View => {
  const lastSent = KeysSql.selectLastSent(context.sql, key.number);
  const workflows = workflowsView(
    KeysSql.selectWorkflows(context.sql, key.number).get(key.number),
    KeysSql.selectLastSentBy(context.sql, "job", key.number).get(key.number),
  );
  const mirror = mirrorView(
    KeysSql.selectMirror(context.sql, key.number).get(key.number),
    KeysSql.selectLastSentBy(context.sql, "mirror", key.number).get(key.number),
  );
  return {
    id: idOf(context, key.number),
    number: key.number,
    name: key.name,
    about: key.about,
    where: key.place,
    version: key.version,
    savedBy: key.savedBy,
    savedByKind: saverKind(key),
    savedAt: key.savedAt,
    changedBy: key.changedBy,
    changedAt: key.changedAt,
    lastUsedAt:
      KeysSql.selectKeysLastSent(context.sql, key.number).get(key.number) ??
      null,
    users: users.map(userView(lastSent)),
    workflows,
    mirror,
    taken: takenOf(context, key.number),
    restored: key.sealedAs !== undefined,
  };
};

const saverKind = (key: Keys.Def): Keys.SaverKind =>
  isAgentId(key.savedBy) ? "agent" : "person";

/** The last use of key `number` that ended, as its audit log has it. */
function takenOf(context: Keys.Context, number: number): Keys.TakenView | null {
  const entry = AuditSql.lastEnded(
    context.sql,
    { kind: "key", id: idOf(context, number) },
    "key-use",
  );
  if (entry?.who == null) return null;
  const who: Keys.TakenView["who"] | null =
    entry.who.kind === "workflows"
      ? { kind: "workflows" }
      : entry.who.kind === "mirror"
        ? { kind: "mirror" }
        : typeof entry.who.id === "number"
          ? { kind: "agent", id: entry.who.id }
          : null;
  if (who === null) return null;
  return {
    who,
    by: entry.by?.id ?? null,
    at: entry.at,
    why: entry.from?.why === "repository-transferred" ? entry.from.why : null,
  };
}

/** Who the call is for: the person or agent Repo let manage keys, or the agent the engine names. */
function actingFor(access: Keys.ContextAccess): number {
  const claims = access.opened?.claims;
  if (claims?.kind !== "service" || claims.acting.kind !== "for")
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "This route takes a claim for someone",
    });
  return claims.acting.id;
}

/**
 * Who writes, as Repo's claim and its actor say: an agent, with its home, or a person. Repo let in an agent
 * only on its own credential and a person only who chose to (keys-http.ts requireSaver); anyone else isn't
 * either, and saves, gives and changes nothing.
 */
type Writer =
  | { readonly kind: "person"; readonly id: number }
  | { readonly kind: "agent"; readonly id: number; readonly home: number };

function writerOf(access: Keys.ContextAccess, body: Keys.Write): Writer {
  const id = actingFor(access);
  const by = body.actor.by;
  if (by?.id !== id)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "actor isn't who this claim acts for",
    });
  if (by.kind === "user") return { kind: "person", id };
  if (by.kind === "agent" && typeof by.owner === "number")
    return { kind: "agent", id, home: by.owner };
  throw signInNeeded("Only a person, or an agent on its own token, does this");
}

/** The refusal Repo's requireChosen answers, for what only a person, or the agent that saved the key, may do. */
const signInNeeded = (message: string): HttpError =>
  new HttpError({ status: 403, type: "sign-in-needed", message });

const PERSONS_KEY =
  "A key a person saved is a person's to give and change: sign in to githost, or use a token you made signed in";

/** The act a transfer's or a purge's entries belong to: the one Repo says did it, or nobody named here. */
function causedBy(
  cause: Audit.Cause | null,
  now: number,
  why: "repository-transferred" | "repository-purged",
  homes: readonly number[],
): AuditSql.ActParams {
  return {
    actor: {
      by: cause?.by ?? null,
      through: cause?.through ?? null,
      login: null,
    },
    now,
    ...(cause === null ? {} : { act: cause.act, admin: cause.admin }),
    from: { act: null, why },
    homes,
  };
}

/**
 * Whose the repository is, as Repo just said it. When it has changed hands since, every use here ends:
 * whoever has it now chose none of the agents given its keys, and that holds if it comes back too.
 * False when Repo said it before a transfer this object has already heard of. `cause`: the transfer's
 * act, when Repo says it; a write that gets here first can't.
 */
function settled(
  context: Keys.Context,
  owner: Keys.Owner,
  now: number,
  cause: Audit.Cause | null,
): boolean {
  const { sql, storage } = context;
  const held = KeysSql.selectOwner(sql);
  if (held !== undefined && owner.generation <= held.generation)
    return owner.generation === held.generation;
  // Both owners get a copy of what the transfer ended.
  if (held !== undefined)
    AuditSql.act(
      storage,
      causedBy(cause, now, "repository-transferred", [
        held.tenantId,
        owner.tenantId,
      ]),
      () => {
        KeysSql.deleteUsers(sql);
        // Given to the last owner's workflows, by its people.
        KeysSql.deleteAllWorkflows(sql);
        // Given to the last owner's mirror, by its people: whoever has it now sets up their own.
        KeysSql.deleteAllMirror(sql);
        // A job started under the last owner was given what that owner chose.
        KeysSql.deleteJobs(sql);
        // Asked of the last owner, by agents whoever has it now didn't choose.
        KeysSql.deleteAsks(sql);
      },
    );
  KeysSql.putOwner(sql, owner, Keys.keysName(context.ref));
  return true;
}

/** Before any write: one sent before the repository changed hands is the last owner's, so it's refused. */
function settle(context: Keys.Context, owner: Keys.Owner, now: number): void {
  if (!settled(context, owner, now, null))
    throw refusal(
      409,
      "repo-moved",
      "This repository changed hands meanwhile: look again",
    );
}

/**
 * A person's or an agent's write, in one transaction with the entries that say what they changed: the
 * triggers write those, and refuse any change made outside one of these.
 */
function write<T>(
  access: Keys.ContextAccess,
  body: Keys.Write,
  now: number,
  change: () => T,
): T {
  const { context } = access;
  // The claim says who as well, and that's who a row names: an entry never says someone else.
  if (body.actor.by?.id !== actingFor(access))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "actor isn't who this claim acts for",
    });
  return context.storage.transactionSync(() => {
    settle(context, body, now);
    return AuditSql.act(
      context.storage,
      { actor: body.actor, now, homes: [body.tenantId] },
      change,
    );
  });
}

/** PUT /owner, from Repo at each transfer. One that has no keys has nothing to end. */
function moved(
  access: Keys.ContextAccess,
  body: Keys.MovedBody,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    if (KeysSql.selectOwner(context.sql) !== undefined)
      settled(context, body, now, body.cause);
  });
}

/**
 * DELETE /, from Repo's purge: every key and use goes, each with its entry, and those entries' copies go to
 * the owner's Tenant before the object empties. False: some haven't arrived yet, so Repo asks again. Said
 * again, it removes nothing more and writes no entry.
 */
function purged(
  access: Keys.ContextAccess,
  body: Keys.PurgeBody,
  now: number,
): boolean {
  const { context } = access;
  const { sql, storage } = context;
  return storage.transactionSync(() => {
    const owner = KeysSql.selectOwner(sql);
    if (owner === undefined) return true;
    AuditSql.act(
      storage,
      causedBy(body.cause, now, "repository-purged", [owner.tenantId]),
      () => {
        KeysSql.deleteKeys(sql);
        KeysSql.deleteJobs(sql);
      },
    );
    return AuditSql.drained(sql);
  });
}

/**
 * An address no saved key goes to. A request to Claude already takes a key by a way of its own, which
 * one saved here would never get in front of; and githost sends nobody's key to itself.
 */
function requireElsewhere(context: Keys.Context, place: KeyPlace.Place): void {
  if (place.hosts.includes(Keys.CLAUDE_HOST))
    throw new HttpError({
      status: 422,
      type: "claude-key",
      message:
        Keys.CLAUDE_HOST +
        " takes your Claude key, which has a page of its own",
    });
  // Every host this instance answers on (its own, api., mcp., www., each public Worker's: OWN_HOSTS, from
  // config), and no other: a sibling under its domain (try.githost.ai beside githost.ai, staging.example.com
  // beside example.com) is another instance, with accounts of its own, kept like any service's key (#378).
  const own = ownHosts(context.env);
  if (place.hosts.some((host) => own.has(host)))
    throw new HttpError({
      status: 422,
      type: "own-address",
      message: "githost doesn't send keys to itself",
    });
}

/** The hosts this instance answers on: PUBLIC_ORIGIN's, and every one config names in OWN_HOSTS. */
function ownHosts(env: Keys.Context["env"]): ReadonlySet<string> {
  return new Set([
    new URL(env.PUBLIC_ORIGIN).hostname,
    ...(env.OWN_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h !== ""),
  ]);
}

async function seal(
  context: Keys.Context,
  number: number,
  place: KeyPlace.Place,
  value: string,
): Promise<string> {
  const publicKeys = context.env.KEYS_PUBLIC_KEYS;
  if (!canSeal(publicKeys))
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "This githost has nothing to seal a key with, so it can't keep one",
    });
  return await sealBox(
    publicKeys,
    KeyPlace.boxContext(idOf(context, number), place),
    value,
  );
}

/** GET /keys: every key here, with the first few who may use it. */
function list(access: Keys.ContextAccess): Keys.Answer {
  const { context } = access;
  const users = KeysSql.selectFirstUsers(context.sql, Keys.LISTED_USERS);
  const lastSent = KeysSql.selectKeysLastSent(context.sql);
  const workflows = KeysSql.selectWorkflows(context.sql);
  const jobsSent = KeysSql.selectLastSentBy(context.sql, "job");
  const mirror = KeysSql.selectMirror(context.sql);
  const mirrorSent = KeysSql.selectLastSentBy(context.sql, "mirror");
  return {
    canSave: canSeal(context.env.KEYS_PUBLIC_KEYS),
    keys: KeysSql.selectKeys(context.sql).map((key) => {
      const first = users.filter((u) => u.number === key.number);
      return {
        id: idOf(context, key.number),
        number: key.number,
        name: key.name,
        about: key.about,
        where: key.place,
        savedBy: key.savedBy,
        savedByKind: saverKind(key),
        version: key.version,
        lastUsedAt: lastSent.get(key.number) ?? null,
        // The list says when the key was last used, not each agent: the key's own page does.
        users: first.map(userView(new Map())),
        userCount: first[0]?.count ?? 0,
        workflows: workflowsView(
          workflows.get(key.number),
          jobsSent.get(key.number),
        ),
        mirror: mirrorView(mirror.get(key.number), mirrorSent.get(key.number)),
      };
    }),
  };
}

function view(access: Keys.ContextAccess, ref: Keys.Ref): Keys.View {
  const { context } = access;
  const key = KeysSql.selectKey(context.sql, ref);
  if (key === undefined) throw notFound();
  return viewOf(context, key, KeysSql.selectUsers(context.sql, ref));
}

/** 409 when a key has the name already, 422 when the repository has all it may. */
function requireRoomFor(sql: SqlStorage, name: string): void {
  if (KeysSql.hasName(sql, name))
    throw refusal(
      409,
      "name-taken",
      "There's already a key called " + name + " here",
    );
  if (KeysSql.countKeys(sql) >= Keys.MAX_KEYS)
    throw refusal(
      422,
      "keys-full",
      "At most " + String(Keys.MAX_KEYS) + " keys a repository",
    );
}

/** POST /keys: a new key, which nobody may use yet. 409 when the name is taken. */
async function save(
  access: Keys.ContextAccess,
  body: Keys.SaveBody,
  now: number,
): Promise<Keys.View> {
  const { context } = access;
  const { sql, storage } = context;
  const writer = writerOf(access, body);
  const by = writer.id;
  requireElsewhere(context, body.where);
  // An agent's key goes only below it: never to workflows, which any writer's push reaches.
  if (writer.kind === "agent" && body.workflows)
    throw agentsKeyRefused("workflows");
  // Where is the agent's to say, with the check a person's answer has: a value that looks like another
  // service's key, sent somewhere that isn't that service, waits for `sure`.
  const despite =
    writer.kind === "agent"
      ? looksElsewhere(body.value, body.where)
      : undefined;
  if (despite !== undefined && !body.sure)
    throw looksRefused(despite, body.where);
  const judge = (): void => {
    requireRoomFor(sql, body.name);
  };
  judge();
  const number = storage.transactionSync(() => {
    settle(context, body, now);
    return KeysSql.takeNumber(sql);
  });
  const box = await seal(context, number, body.where, body.value);
  return write(access, body, now, () => {
    judge();
    const key = KeysSql.insertKey(
      sql,
      {
        number,
        name: body.name,
        about: body.about,
        box,
        place: body.where,
        shape: keyShapeOf(body.value, body.where.hosts),
        savedBy: by,
        savedAt: now,
        saverHome: writer.kind === "agent" ? writer.home : null,
      },
      despite?.service ?? null,
    );
    if (body.workflows)
      KeysSql.putWorkflows(sql, {
        number,
        givenBy: by,
        givenAt: now,
        until: null,
      });
    return viewOf(context, key, []);
  });
}

/**
 * The service an answer's value looks like the key of, when `where` goes nowhere that service is: an agent's ask
 * can name one service and be answered with another's key, so the person sees it before the key leaves. Hosts
 * are compared whole. Undefined when it looks like no known key, or goes where its service is.
 */
function looksElsewhere(
  value: string,
  where: KeyPlace.Place,
): KnownKey | undefined {
  const known = knownKeyByValue(value);
  if (known === undefined) return undefined;
  if (where.hosts.some((host) => known.where.hosts.includes(host)))
    return undefined;
  return known;
}

const looksRefused = (known: KnownKey, where: KeyPlace.Place): HttpError =>
  refusal(
    422,
    "looks-elsewhere",
    "This looks like a key for " +
      known.service +
      "; it would go to " +
      where.hosts.join(", ") +
      ", not " +
      known.where.hosts.join(", ") +
      ". Send it again with sure: true if that's what you mean",
  );

const changedMeanwhile = (): HttpError =>
  refusal(
    409,
    "key-changed",
    "This key has changed since you looked at it: look again",
  );

/**
 * Who may change `key` (its value, where it goes, what it's for): one rule, that its saver is the changer or
 * below it. A person's key, only a person (Repo's requireChosen let them in), never an agent. An agent's key,
 * its saver; a person who administers the repository; or, "ask", whoever its saver's home says is above it now
 * (requireAbove): its chain, its person, its organization's owners. Never a sibling, nor one below it.
 */
function replacing(
  key: Keys.Val,
  writer: Writer,
  admin: boolean,
): "yes" | "ask" {
  if (key.saverHome === null) {
    if (writer.kind === "agent") throw signInNeeded(PERSONS_KEY);
    return "yes";
  }
  if (writer.id === key.savedBy) return "yes";
  if (writer.kind === "person" && admin) return "yes";
  return "ask";
}

/** What the home of the agent that saved `key` says of it, and of `above` (1). */
async function saverOf(
  context: Keys.Context,
  key: Keys.Val,
  above: number,
): Promise<Reach.KeySaverAnswer> {
  const home = key.saverHome;
  return home === null
    ? { above: false, retired: false }
    : await TenantClient.keySaver(
        await tenantAccess(context, key.savedBy),
        { tenantId: home },
        { accountId: key.savedBy, above },
      );
}

/** 403 `not-above` unless the home of the agent that saved `key` says `above` is above it now (1). */
async function requireAbove(
  context: Keys.Context,
  key: Keys.Val,
  above: number,
): Promise<void> {
  if (!(await saverOf(context, key, above)).above)
    throw new HttpError({
      status: 403,
      type: "not-above",
      message:
        "An agent's key is changed only by the agent that saved it, those above it, or a person who administers this repository",
    });
}

/**
 * PUT /keys/:number: another key under the same name, another place for it, or what it's for. Its users stay. A
 * place that takes more than before takes the key again, so nobody gets someone else's key by sending it
 * somewhere that shows it: always for a new host or header, which the box is bound to, and for more
 * requests unless it's whoever saved it. Who may: replacing(). A new value is the changer's key from then on,
 * as it would be saved: a person's, or the agent's that gave it (1 call to the saver's home when it asks); the
 * mirror and workflows keep it only if the changer is who gave it to them.
 */
async function change(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.ChangeBody,
  now: number,
): Promise<Keys.View> {
  const { context } = access;
  const { sql } = context;
  const writer = writerOf(access, body);
  const by = writer.id;
  const held = KeysSql.selectKey(sql, ref);
  if (held === undefined) throw notFound();
  if (held.version !== body.version) throw changedMeanwhile();
  const asks = replacing(held, writer, body.admin) === "ask";
  const place = body.where ?? held.place;
  requireElsewhere(context, place);
  // An agent's where has the check a save of its has.
  const despite =
    writer.kind === "agent" && body.value !== null
      ? looksElsewhere(body.value, place)
      : undefined;
  if (despite !== undefined && !body.sure) throw looksRefused(despite, place);
  const id = idOf(context, ref.number);
  if (body.value === null) {
    const sameBox =
      KeyPlace.boxContext(id, place) === KeyPlace.boxContext(id, held.place);
    if (
      !sameBox ||
      (by !== held.savedBy && !KeyPlace.isWithin(held.place, place))
    )
      throw new HttpError({
        status: 422,
        type: "key-needed",
        message: "This change needs the key: paste it again with it",
      });
  }
  if (asks) await requireAbove(context, held, by);
  const box =
    body.value === null
      ? held.box
      : await seal(context, ref.number, place, body.value);
  return write(access, body, now, () => {
    const current = KeysSql.selectKey(sql, ref);
    if (current === undefined) throw notFound();
    // A new value is a version too: who saved it is as it was asked about.
    if (current.version !== body.version) throw changedMeanwhile();
    const key = KeysSql.updateKey(
      sql,
      {
        ...current,
        about: body.about ?? current.about,
        box,
        place,
        ...(body.value === null
          ? {}
          : {
              shape: keyShapeOf(body.value, place.hosts),
              savedBy: by,
              savedAt: now,
              saverHome: writer.kind === "agent" ? writer.home : null,
            }),
        // Only what decides where the key goes: its page says who to ask about that.
        ...(body.value === null && body.where === null
          ? {}
          : { changedBy: by, changedAt: now }),
      },
      despite?.service ?? null,
    );
    // The mirror and workflows were given the key that was there: a new value from anyone but who gave it is a
    // key they never said may be used so (rev-auth: a gift is consent to one credential), so the gift goes,
    // until they, or whoever it's theirs to give now, give it again.
    if (body.value !== null) {
      const mirror = KeysSql.selectMirror(sql, ref.number).get(ref.number);
      if (mirror !== undefined && mirror.givenBy !== by)
        KeysSql.deleteMirror(sql, ref);
      const workflows = KeysSql.selectWorkflows(sql, ref.number).get(
        ref.number,
      );
      if (workflows !== undefined && workflows.givenBy !== by)
        KeysSql.deleteWorkflows(sql, ref);
    }
    return viewOf(context, key, KeysSql.selectUsers(sql, ref));
  });
}

/** DELETE /keys/:number: the key and everyone's use of it. The next request with it is refused. */
function remove(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.Write,
  now: number,
): void {
  const { context } = access;
  if (!write(access, body, now, () => KeysSql.deleteKey(context.sql, ref)))
    throw notFound();
}

/** A call of this object's to a Tenant, about `agentId`. */
async function tenantAccess(
  context: Keys.Context,
  agentId: number,
): Promise<Tenant.DomainAccess> {
  return {
    TenantDomain: context.env.TenantDomain,
    token: await mintRepoSeal(context.env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "authorize", for: agentId },
      rid: crypto.randomUUID(),
    }),
  };
}

/**
 * What the repository's payer's Tenant says the agent may do here now (1, and at most 1 more there). Asked
 * after this call and never before it, though once for every request of the agent's that waits (shared.ts).
 */
const standing = (
  context: Keys.Context,
  tenantId: number,
  user: { readonly agentId: number; readonly ownerId: number },
): Promise<Reach.KeyStanding> =>
  context.standings.get(
    [tenantId, user.agentId, user.ownerId].join("/"),
    async () =>
      await TenantClient.keyStanding(
        await tenantAccess(context, user.agentId),
        { tenantId },
        {
          repoId: context.ref.repoId,
          accountId: user.agentId,
          homeId: user.ownerId,
        },
      ),
  );

/** What giving a key to such an agent is refused with. */
const CANT: Readonly<Record<Reach.KeyRefusal, string>> = {
  agent: "agent-ended",
  stopped: "agent-stopped",
  repository: "agent-no-access",
};

/** Whether the agent was cut off entirely since it was given this: restoring it doesn't give it back. */
const isOver = (user: Keys.UserVal, endedAt: number | null): boolean =>
  endedAt !== null && user.givenAt <= endedAt;

const CUT_OFF: Readonly<Record<Reach.KeyRefusal, string>> = {
  agent: "this agent, or one above it, was cut off, or its access has ended",
  stopped: "this agent is stopped, and can use it again once it's started",
  repository: "this agent doesn't have access to the key's repository",
};

/** 422 `not-below`: a key an agent saved goes only to agents whose chain includes it. */
const notBelow = (): HttpError =>
  refusal(
    422,
    "not-below",
    "A key an agent saved goes only to agents below it: never to itself, an agent beside or above it, or another's",
  );

/** 422 `agent-saved`: an agent's key never reaches workflows or the mirror, whoever gives it. */
const agentsKeyRefused = (to: "workflows" | "mirror"): HttpError =>
  refusal(
    422,
    "agent-saved",
    "A key an agent saved goes only to agents below it, never to this repository's " +
      to,
  );

/**
 * Who may give `key` to `agentId`: a person's key, only a person (403 sign-in-needed for an agent); an agent's
 * key, only the agent that saved it (403 `not-saver`), or once it has retired whoever may change it: those above
 * it, or a person who administers the repository (the saver's home, 1). An agent never to itself (422
 * `not-below`). Answers whose chain must hold whom, which is the payer's Tenant's to say (admit): the agent
 * giving it; null for a person.
 */
async function requireGiver(
  context: Keys.Context,
  key: Keys.Val,
  giver: Writer,
  admin: boolean,
  agentId: number,
): Promise<number | null> {
  if (key.saverHome === null) {
    if (giver.kind === "agent") throw signInNeeded(PERSONS_KEY);
    return null;
  }
  if (giver.id !== key.savedBy) {
    const saver = await saverOf(context, key, giver.id);
    const instead = saver.above || (giver.kind === "person" && admin);
    if (!saver.retired || !instead)
      throw new HttpError({
        status: 403,
        type: "not-saver",
        message:
          "A key an agent saved is given only by that agent, or once it has retired by those above it and the people who administer this repository",
      });
  }
  if (giver.kind === "person") return null;
  if (agentId === giver.id) throw notBelow();
  return giver.id;
}

/**
 * Before an agent is given a key: 422 when it may not use one here now (the payer's Tenant, 1), or isn't
 * below the agent giving it, `giver`, now (422 `not-below`); then its home hears of it first (1), so its list
 * of where the agent has keys is never one short.
 */
async function admit(
  context: Keys.Context,
  tenantId: number,
  user: { readonly agentId: number; readonly ownerId: number },
  giver: number | null,
): Promise<void> {
  const stands = await standing(context, tenantId, user);
  if (!stands.may)
    throw new HttpError({
      status: 422,
      type: CANT[stands.why],
      message: "It can't use this key: " + CUT_OFF[stands.why],
    });
  if (giver !== null && !stands.chain.includes(giver)) throw notBelow();
  await TenantClient.noteAgentKeys(
    await tenantAccess(context, user.agentId),
    { tenantId: user.ownerId },
    user.agentId,
    context.ref.repoId,
  );
}

/**
 * PUT /keys/:number/users/:agentId: let an agent use the key, until a time or until it's taken away.
 * Again, it replaces what it had. 422 for an agent that couldn't use it, so the page never lists one
 * whose every use would fail. Who may: requireGiver; below the agent that gives it: admit.
 */
async function give(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.GiveBody,
  now: number,
): Promise<Keys.View> {
  const { context } = access;
  const { sql } = context;
  const giver = writerOf(access, body);
  const givenBy = giver.id;
  if (body.until !== null && body.until <= now)
    throw invalid("until: a time still to come");
  const held = KeysSql.selectKey(sql, ref);
  if (held === undefined) throw notFound();
  const above = await requireGiver(context, held, giver, body.admin, agentId);
  await admit(
    context,
    body.tenantId,
    { agentId, ownerId: body.ownerId },
    above,
  );
  return write(access, body, now, () => {
    const key = KeysSql.selectKey(sql, ref);
    if (key === undefined) throw notFound();
    // A new value meanwhile, from someone else: whose key it is now decides who gives it, and to whom.
    if (key.savedBy !== held.savedBy || key.saverHome !== held.saverHome)
      throw changedMeanwhile();
    const at = { number: ref.number, agentId, fromId: 0 };
    if (
      KeysSql.selectUser(sql, at) === undefined &&
      KeysSql.selectUsers(sql, ref).length >= Keys.MAX_USERS
    )
      throw refusal(
        422,
        "users-full",
        "At most " + String(Keys.MAX_USERS) + " agents a key",
      );
    KeysSql.upsertUser(sql, {
      ...at,
      ownerId: body.ownerId,
      givenBy,
      givenAt: now,
      until: body.until,
      mayPassOn: false,
    });
    return viewOf(context, key, KeysSql.selectUsers(sql, ref));
  });
}

/**
 * PUT /keys/:number/workflows: a trusted plan's CI job may use it, from its next start. Repo lets only someone
 * who may give a key give this (requireChosen), as for an agent.
 */
function giveWorkflows(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.WorkflowsBody,
  now: number,
): Keys.View {
  const { context } = access;
  const { sql } = context;
  const givenBy = actingFor(access);
  if (body.until !== null && body.until <= now)
    throw invalid("until: a time still to come");
  return write(access, body, now, () => {
    const key = KeysSql.selectKey(sql, ref);
    if (key === undefined) throw notFound();
    if (key.saverHome !== null) throw agentsKeyRefused("workflows");
    KeysSql.putWorkflows(sql, {
      number: ref.number,
      givenBy,
      givenAt: now,
      until: body.until,
    });
    return viewOf(context, key, KeysSql.selectUsers(sql, ref));
  });
}

/** DELETE /keys/:number/workflows: a running job's next request with it is refused, and no job starts with it. */
function takeWorkflows(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.Write,
  now: number,
): void {
  const { context } = access;
  if (
    !write(access, body, now, () => KeysSql.deleteWorkflows(context.sql, ref))
  )
    throw notFound();
}

/**
 * PUT /keys/:number/mirror: the repository's mirror may push with it, from its next push. Repo lets only someone
 * who may give a key give this (requireChosen), as for an agent. Given again, it's the new giver's.
 */
function giveMirror(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.MirrorBody,
  now: number,
): Keys.View {
  const { context } = access;
  const { sql } = context;
  const givenBy = actingFor(access);
  return write(access, body, now, () => {
    const key = KeysSql.selectKey(sql, ref);
    if (key === undefined) throw notFound();
    if (key.saverHome !== null) throw agentsKeyRefused("mirror");
    KeysSql.putMirror(sql, { number: ref.number, givenBy, givenAt: now });
    return viewOf(context, key, KeysSql.selectUsers(sql, ref));
  });
}

/** DELETE /keys/:number/mirror: the mirror's next request with it is refused, and no push starts with it. */
function takeMirror(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.Write,
  now: number,
): void {
  const { context } = access;
  if (!write(access, body, now, () => KeysSql.deleteMirror(context.sql, ref)))
    throw notFound();
}

/**
 * GET /mirror/:name, from Repo's mirror as it's set up and as each push starts: this repository's key `name`, as
 * a stand-in takes it, and who gave it to the mirror; both null unless it's given to the mirror now.
 */
function mirrorKey(
  access: Keys.ContextAccess,
  name: string,
): Keys.MirrorKeyAnswer {
  const { context } = access;
  const { sql } = context;
  const key = KeysSql.selectKeys(sql).find((k) => k.name === name);
  const given =
    key === undefined
      ? undefined
      : KeysSql.selectMirror(sql, key.number).get(key.number);
  return key === undefined || given === undefined
    ? { key: null, givenBy: null }
    : { key: heldOf(context, key), givenBy: given.givenBy };
}

/** DELETE /keys/:number/users/:agentId: its next request with the key is refused. */
function takeAway(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.Write,
  now: number,
): void {
  const { context } = access;
  const taken = write(access, body, now, () =>
    KeysSql.deleteUser(context.sql, { ...ref, agentId }),
  );
  if (!taken) throw notFound();
}

/** GET /agents/:agentId, from its home: what it was given here, whether or not it may use it now. */
function givenTo(
  access: Keys.ContextAccess,
  agentId: number,
  now: number,
): readonly Keys.Given[] {
  const { context } = access;
  const lastSent = KeysSql.selectAgentLastSent(context.sql, agentId);
  return KeysSql.selectUsesOf(context.sql, agentId, now, Keys.MAX_KEYS).flatMap(
    (user) => {
      const key = KeysSql.selectKey(context.sql, user);
      return key === undefined
        ? []
        : [
            {
              key: idOf(context, key.number),
              number: key.number,
              name: key.name,
              hosts: key.place.hosts,
              givenBy: user.givenBy,
              givenAt: user.givenAt,
              until: user.until,
              lastUsedAt: lastSent.get(key.number) ?? null,
            },
          ];
    },
  );
}

/**
 * GET /held, from the engine as it starts the agent's container: what the agent may use now, so each can
 * have a stand-in there. It's never taken as leave: every use is asked again. One call to the Tenant,
 * and none for an agent given nothing.
 */
async function held(access: Keys.ContextAccess): Promise<Keys.HeldAnswer> {
  const { context } = access;
  const { sql } = context;
  const agentId = actingFor(access);
  const given = (): readonly Keys.UserVal[] =>
    KeysSql.selectUsesOf(sql, agentId, Date.now(), Keys.MAX_HELD + 1);
  const owner = KeysSql.selectOwner(sql);
  const [first] = given();
  if (owner === undefined || first === undefined)
    return { keys: [], more: false };
  const stands = await standing(context, owner.tenantId, first);
  if (!stands.may) return { keys: [], more: false };
  const users = given().filter((user) => !isOver(user, stands.endedAt));
  return {
    keys: users.slice(0, Keys.MAX_HELD).flatMap((user) => {
      const key = KeysSql.selectKey(sql, user);
      return key === undefined
        ? []
        : [
            {
              key: idOf(context, key.number),
              name: key.name,
              shape: key.shape,
              hosts: key.place.hosts,
            },
          ];
    }),
    more: users.length > Keys.MAX_HELD,
  };
}

const refused = (message: string): Keys.UseVerdict => ({ may: false, message });

const headerText = (h: KeyPlace.Header): string =>
  h.how === "bare" ? h.header : h.header + " (" + h.how + ")";

/** Why a request may not carry the key, in words that name where it may go: its users may know that. */
function misplaced(
  key: Keys.Val,
  request: KeyPlace.Request,
  why: KeyPlace.Refusal,
): string {
  const { hosts, headers, calls } = key.place;
  switch (why) {
    case "host":
      return key.name + " goes only to " + hosts.join(", ");
    case "header":
      return key.name + " goes only in " + headers.map(headerText).join(" or ");
    case "method":
    case "path":
      return (
        key.name +
        " isn't for " +
        request.method +
        " " +
        request.path +
        (calls === null
          ? ""
          : ". It's for " +
            calls.map((c) => c.method + " " + c.path).join(", "))
      );
  }
}

/**
 * POST /use: may each of these requests of an agent's carry its key now, and the key, sealed. The engine asks
 * before every request that would carry one and keeps no answer. One call to the Tenant at most, whatever
 * the number of uses, keys or agents; none when the rows here already refuse them all. A Tenant that can't be
 * asked is an error, so none of the requests goes anywhere.
 */
async function use(
  access: Keys.ContextAccess,
  body: Keys.UseBody,
): Promise<Keys.UseAnswer> {
  const answer = await answerUses(access, body);
  record(
    access.context,
    { kind: "agent", id: actingFor(access) },
    body.uses,
    answer,
    Date.now(),
  );
  return answer;
}

/**
 * Why a use was refused, as the record keeps it: never the path asked for, which can carry a credential of its
 * own (key-place.ts, KeyCall), and every holder of secrets:write reads the record. The agent was told the
 * whole of it; the record says only which part of the request the key's place didn't take.
 */
function recordedWhy(key: Keys.Val, asked: Keys.Use, message: string): string {
  const verdict = KeyPlace.judge(key.place, asked);
  if (verdict.may || message !== misplaced(key, asked, verdict.why))
    return message;
  return verdict.why === "method" || verdict.why === "path"
    ? key.name + " isn't for this call"
    : message;
}

/**
 * Write each answer in the record of use, sent or refused, for a key that's here: one about a key that
 * isn't says nothing anybody could read. Its row is the hour's, by who, host and call.
 */
function record(
  context: Keys.Context,
  by: Keys.UsedBy,
  uses: readonly Keys.Use[],
  { answers }: Keys.UseAnswer,
  now: number,
): void {
  const { sql, storage } = context;
  const records: Keys.UseRecord[] = [];
  uses.forEach((asked, i) => {
    const answer = answers[i];
    const id = KeyPlace.parseKeyId(asked.key);
    if (
      answer === undefined ||
      id === undefined ||
      id.scope !== Keys.keysName(context.ref)
    )
      return;
    const key = KeysSql.selectKey(sql, { number: id.number });
    if (key === undefined) return;
    // The place's name for the call when one took it, else only the method: never the path.
    const verdict = answer.may ? KeyPlace.judge(key.place, asked) : undefined;
    records.push({
      number: id.number,
      by,
      host: asked.host,
      call: (verdict?.may === true ? verdict.call : null) ?? asked.method,
      why: answer.may ? null : recordedWhy(key, asked, answer.message),
    });
  });
  if (records.length > 0)
    storage.transactionSync(() => {
      KeysSql.recordUses(sql, records, now, now - Keys.KEEP_USED_MS);
    });
}

/** GET /keys/:number/uses?after=: the record of one key, latest first, a page at a time. */
function used(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  after: string | null,
): Keys.UsedAnswer {
  const { sql } = access.context;
  if (KeysSql.selectKey(sql, ref) === undefined) throw notFound();
  const parts = after === null ? null : /^(\d{1,16})\.(\d{1,16})$/.exec(after);
  if (parts === null && after !== null)
    throw invalid("after: a page's end, as the last page gave it");
  const rows = KeysSql.selectUsed(
    sql,
    ref,
    parts === null ? null : { at: Number(parts[1]), row: Number(parts[2]) },
    Keys.USED_PAGE + 1,
  );
  const page = rows.slice(0, Keys.USED_PAGE);
  const end = page.at(-1)?.cursor;
  return {
    uses: page.map((r) => r.used),
    after:
      rows.length > Keys.USED_PAGE && end !== undefined
        ? String(end.at) + "." + String(end.row)
        : null,
  };
}

async function answerUses(
  access: Keys.ContextAccess,
  { uses }: Keys.UseBody,
): Promise<Keys.UseAnswer> {
  const { context } = access;
  const { sql } = context;
  const agentId = actingFor(access);
  // One answer for a key that's gone and one that was never this agent's: it learns of neither.
  const none = refused(
    "this key was removed, or this agent may not use it any more",
  );
  const given = (
    asked: Keys.Use,
  ): { key: Keys.Val; user: Keys.UserVal } | undefined => {
    const id = KeyPlace.parseKeyId(asked.key);
    if (id === undefined || id.scope !== Keys.keysName(context.ref))
      return undefined;
    const key = KeysSql.selectKey(sql, { number: id.number });
    const user = KeysSql.selectUser(sql, {
      number: id.number,
      agentId,
      fromId: 0,
    });
    return key === undefined ||
      user === undefined ||
      (user.until !== null && user.until <= Date.now())
      ? undefined
      : { key, user };
  };
  const before = uses.map(given);
  const owner = KeysSql.selectOwner(sql);
  // An agent has one owner, so one home to ask, whichever of its uses says where.
  const asker = before.find((held) => held !== undefined)?.user;
  if (asker === undefined || owner === undefined)
    return { answers: uses.map(() => none) };
  const stands = await standing(context, owner.tenantId, asker);
  if (!stands.may) {
    const cut = refused(CUT_OFF[stands.why]);
    return { answers: before.map((held) => (held === undefined ? none : cut)) };
  }
  const moved = KeysSql.selectOwner(sql)?.generation !== owner.generation;
  return {
    answers: uses.map((asked, i) => {
      const was = before[i]?.user;
      const now = given(asked);
      if (
        moved ||
        was === undefined ||
        now === undefined ||
        was.ownerId !== asker.ownerId ||
        isOver(was, stands.endedAt)
      )
        return none;
      const verdict = KeyPlace.judge(now.key.place, asked);
      return verdict.may
        ? verdictOf(now.key)
        : refused(misplaced(now.key, asked, verdict.why));
    }),
  };
}

/** A use allowed: the box, sealed to the engine, and what it was bound to. */
const verdictOf = (key: Keys.Val): Keys.UseVerdict => ({
  may: true,
  box: key.box,
  where: { hosts: key.place.hosts, headers: key.place.headers },
  ...(key.sealedAs === undefined ? {} : { sealedAs: key.sealedAs }),
});

/** A key as a container's stand-in for it needs it: never its value. */
const heldOf = (context: Keys.Context, key: Keys.Val): Keys.Held => ({
  key: idOf(context, key.number),
  name: key.name,
  shape: key.shape,
  hosts: key.place.hosts,
});

/**
 * PUT /jobs/:jobId, as Repo's ci/pump starts a job of a trusted plan: the saved keys a person gave to
 * workflows that its workflow names (all of those for `names: null`), less those a workflow secret of the
 * same name already gives it, which win and are answered as `shadowed`. A key given only to agents reaches no
 * job. Written whether or not any is named, so a repeat is the same. Not an entry in the audit log:
 * it follows from who may push the workflow, which is recorded there, and the run records the job.
 */
function startJob(
  access: Keys.ContextAccess,
  jobId: number,
  body: Keys.JobBody,
  now: number,
): Keys.JobAnswer {
  const { context } = access;
  const { sql } = context;
  const secrets = new Set(body.secrets);
  const named = (name: string): boolean =>
    body.names === null || body.names.includes(name);
  // Only keys a person gave to workflows, still: a key given to one agent reaches no workflow.
  const given = KeysSql.selectWorkflows(sql);
  const live = (number: number): boolean => {
    const row = given.get(number);
    return row !== undefined && (row.until === null || row.until > now);
  };
  const saved = KeysSql.selectKeys(sql).filter(
    (key) => live(key.number) && named(key.name),
  );
  const keys = saved
    .filter((key) => !secrets.has(key.name))
    .slice(0, Keys.MAX_HELD);
  context.storage.transactionSync(() => {
    KeysSql.putJob(
      sql,
      jobId,
      body.endsAt,
      keys.map((key) => key.number),
      now,
    );
  });
  return {
    keys: keys.map((key) => heldOf(context, key)),
    shadowed: saved
      .filter((key) => secrets.has(key.name))
      .map((key) => key.name),
  };
}

/** DELETE /jobs/:jobId: the job is over or stopped, and its next use fails. */
function endJob(access: Keys.ContextAccess, jobId: number): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    KeysSql.deleteJob(context.sql, jobId);
  });
}

/**
 * POST /use for a CI job's container: each use alone, judged by the job's row as it is now (still there,
 * not past its end, naming the key) and by where the key may go. No Tenant is asked: Repo decided the job
 * may have them when it started it.
 */
function jobUse(
  access: Keys.ContextAccess,
  body: Keys.JobUseBody,
  now: number,
): Keys.UseAnswer {
  const answer = answerJobUses(access, body, now);
  record(access.context, { kind: "job", id: body.job }, body.uses, answer, now);
  return answer;
}

function answerJobUses(
  access: Keys.ContextAccess,
  { job, uses }: Keys.JobUseBody,
  now: number,
): Keys.UseAnswer {
  const { context } = access;
  const { sql } = context;
  const mine = KeysSql.selectJobKeys(sql, job, now);
  const none = refused("this job may not use this key, or has ended");
  return {
    answers: uses.map((asked) => {
      const id = KeyPlace.parseKeyId(asked.key);
      if (
        id === undefined ||
        id.scope !== Keys.keysName(context.ref) ||
        !mine.has(id.number)
      )
        return none;
      const key = KeysSql.selectKey(sql, { number: id.number });
      if (key === undefined) return none;
      const verdict = KeyPlace.judge(key.place, asked);
      return verdict.may
        ? verdictOf(key)
        : refused(misplaced(key, asked, verdict.why));
    }),
  };
}

/**
 * POST /use for the repository's mirror (the engine's `mirror-key` claim): each use alone, answered only for a
 * key of this object's own repository that's given to the mirror as it's asked, and by where the key may go. A
 * key of another repository's is never answered here, whatever its id says. No Tenant is asked: Repo's
 * mirror checked who set it up as the push started, and taking the key away refuses the next request.
 */
function mirrorUse(
  access: Keys.ContextAccess,
  body: Keys.MirrorUseBody,
  now: number,
): Keys.UseAnswer {
  const { context } = access;
  const answer = answerMirrorUses(access, body);
  record(
    context,
    { kind: "mirror", id: context.ref.repoId },
    body.uses,
    answer,
    now,
  );
  return answer;
}

function answerMirrorUses(
  access: Keys.ContextAccess,
  { mirror, uses }: Keys.MirrorUseBody,
): Keys.UseAnswer {
  const { context } = access;
  const { sql } = context;
  const given = KeysSql.selectMirror(sql);
  const none = refused("this key isn't given to this repository's mirror");
  return {
    answers: uses.map((asked) => {
      const id = KeyPlace.parseKeyId(asked.key);
      if (
        // Another repository's mirror: never this one's keys, whatever object it reached.
        mirror !== context.ref.repoId ||
        id === undefined ||
        id.scope !== Keys.keysName(context.ref) ||
        !given.has(id.number)
      )
        return none;
      const key = KeysSql.selectKey(sql, { number: id.number });
      if (key === undefined) return none;
      const { hosts, headers } = key.place;
      const verdict = KeyPlace.judge(key.place, asked);
      return verdict.may
        ? { may: true, box: key.box, where: { hosts, headers } }
        : refused(misplaced(key, asked, verdict.why));
    }),
  };
}

/**
 * POST /asks: the agent the claim is for asks for a key it lacks. One open ask an agent and name (asked again,
 * it replaces the last), at most MAX_ASKS here. 409 when it may use a key of that name already.
 */
function ask(
  access: Keys.ContextAccess,
  body: Keys.AskBody & Keys.Owner,
  now: number,
): Keys.Asked {
  const { context } = access;
  const { sql, storage } = context;
  const agentId = actingFor(access);
  requireElsewhere(context, body.where);
  return storage.transactionSync(() => {
    settle(context, body, now);
    const held = KeysSql.selectKeys(sql).find((k) => k.name === body.name);
    if (
      held !== undefined &&
      KeysSql.selectUser(sql, { number: held.number, agentId, fromId: 0 }) !==
        undefined
    )
      throw refusal(409, "has-it", "It may use " + body.name + " here already");
    const again = KeysSql.hasAsk(sql, agentId, body.name);
    if (!again && KeysSql.countAsksBy(sql, agentId) >= Keys.MAX_AGENT_ASKS)
      throw refusal(
        422,
        "asks-full",
        "This agent has " +
          String(Keys.MAX_AGENT_ASKS) +
          " asks waiting here already: ask again once one is answered",
      );
    if (!again && KeysSql.countAsks(sql) >= Keys.MAX_ASKS)
      throw refusal(
        422,
        "asks-full",
        "This repository has " +
          String(Keys.MAX_ASKS) +
          " asks waiting already: ask again once one is answered",
      );
    const asked = KeysSql.putAsk(sql, {
      agentId,
      ownerId: body.ownerId,
      name: body.name,
      place: body.where,
      why: body.why,
      askedAt: now,
    });
    return {
      ask: asked,
      again,
      // A person's key of that name: they're the first to ask. An agent's is given only by that agent.
      saver:
        held !== undefined && held.saverHome === null ? held.savedBy : null,
    };
  });
}

/** PUT /asks/:id/told: who Repo told of the ask, kept so its answer settles their lines. */
function told(
  access: Keys.ContextAccess,
  id: number,
  people: readonly Keys.Told[],
): void {
  const { sql, storage } = access.context;
  storage.transactionSync(() => {
    if (KeysSql.selectAsk(sql, id) === undefined) throw notFound();
    KeysSql.setTold(sql, id, people.slice(0, Keys.MAX_TOLD));
  });
}

/** An ask with what githost knows of its name, so a person isn't led to send a key where it doesn't go. */
function askView(asked: Keys.Ask): Keys.AskView {
  const known = KNOWN_KEYS.find((k) => k.name === asked.name);
  return {
    ...asked,
    usual:
      known === undefined
        ? null
        : { service: known.service, hosts: known.where.hosts },
    usualHosts:
      known !== undefined &&
      asked.place.hosts.every((host) => known.where.hosts.includes(host)),
  };
}

/** GET /asks: what agents have asked for, oldest first. */
function asks(access: Keys.ContextAccess): Keys.AsksAnswer {
  return { asks: KeysSql.selectAsks(access.context.sql).map(askView) };
}

/** DELETE /asks/:id: declined; the agent's next ask for it is a new one. The ask as it stood, for Repo to tell. */
function decline(access: Keys.ContextAccess, id: number): Keys.Ask {
  const { context } = access;
  const gone = context.storage.transactionSync(() =>
    KeysSql.deleteAsk(context.sql, id),
  );
  if (gone === undefined) throw notFound();
  return gone;
}

/**
 * PUT /asks/:id: a person answers an ask by giving the agent the key. A key of that name saved already is
 * given as it is, and `value` is refused (its own page changes it). Otherwise `value` saves it, at `where`,
 * which the person says (never the ask's alone), and the agent's use comes with it in the same write, so neither is ever there without the
 * other. Either way the ask goes.
 */
async function answer(
  access: Keys.ContextAccess,
  id: number,
  body: Keys.AnswerBody,
  now: number,
): Promise<Keys.Answered> {
  const { context } = access;
  const { sql, storage } = context;
  const by = actingFor(access);
  if (writerOf(access, body).kind !== "person")
    throw signInNeeded("A person answers an agent's ask");
  if (body.until !== null && body.until <= now)
    throw invalid("until: a time still to come");
  const asked = KeysSql.selectAsk(sql, id);
  if (asked === undefined) throw notFound();
  const user = { agentId: asked.agentId, ownerId: asked.ownerId };
  const held = KeysSql.selectKeys(sql).find((k) => k.name === asked.name);
  if (held !== undefined) {
    if (body.value !== null)
      throw refusal(
        409,
        "name-taken",
        "There's already a key called " +
          asked.name +
          " here: give that one, or change it on its page",
      );
    const view = await give(
      access,
      { number: held.number },
      asked.agentId,
      { ...body, ownerId: asked.ownerId },
      now,
    );
    storage.transactionSync(() => KeysSql.deleteAsk(sql, id));
    return { key: view, ask: asked };
  }
  if (body.value === null)
    throw refusal(
      422,
      "key-needed",
      "No key called " + asked.name + " is saved here: paste it to give it",
    );
  const value = body.value;
  // Where a person's key goes is theirs to say as they give it: the ask's place is the agent's, and a
  // familiar name can come with an address that isn't the service's. The page may fill it in from the ask;
  // the person sends it.
  const where = body.where;
  if (where === null)
    throw invalid(
      "where: where this key may go, said by you; the ask's is only the agent's suggestion",
    );
  requireElsewhere(context, where);
  // Sent on despite looking like another service's key: said in the key's audit entry, as the person's choice.
  const despite = looksElsewhere(value, where);
  if (despite !== undefined && !body.sure) throw looksRefused(despite, where);
  requireRoomFor(sql, asked.name);
  await admit(context, body.tenantId, user, null);
  const number = storage.transactionSync(() => {
    settle(context, body, now);
    return KeysSql.takeNumber(sql);
  });
  const box = await seal(context, number, where, value);
  return write(access, body, now, () => {
    requireRoomFor(sql, asked.name);
    if (KeysSql.selectAsk(sql, id) === undefined) throw notFound();
    const key = KeysSql.insertKey(
      sql,
      {
        number,
        name: asked.name,
        about: asked.why,
        box,
        place: where,
        shape: keyShapeOf(value, where.hosts),
        savedBy: by,
        savedAt: now,
        // A person's answer (Repo's requireChosen): their key.
        saverHome: null,
      },
      despite?.service ?? null,
    );
    KeysSql.upsertUser(sql, {
      number,
      agentId: asked.agentId,
      fromId: 0,
      ownerId: asked.ownerId,
      givenBy: by,
      givenAt: now,
      until: body.until,
      mayPassOn: false,
    });
    KeysSql.deleteAsk(sql, id);
    return {
      key: viewOf(context, key, KeysSql.selectUsers(sql, { number })),
      ask: asked,
    };
  });
}

export {
  answer,
  ask,
  asks,
  decline,
  told,
  used,
  change,
  endJob,
  jobUse,
  startJob,
  give,
  giveWorkflows,
  giveMirror,
  givenTo,
  held,
  list,
  mirrorKey,
  mirrorUse,
  moved,
  purged,
  remove,
  save,
  takeAway,
  takeWorkflows,
  takeMirror,
  use,
  view,
  write,
  actingFor,
};
