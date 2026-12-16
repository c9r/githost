// The keys Domain's ops: saving a key and where it may go, giving an agent its use, taking it away, and
// the engine's question on every request that would carry one.
//
// Who may: Repo decides who may manage a repository's keys (keys-http.ts) and says who they are. What an
// agent may do is asked of the repository's payer's Tenant at every use and kept by nobody, so a use
// taken away, a grant narrowed or an agent cut off holds from the next request.
//
// Interleaving: each await here (a seal, the Tenant) lets other requests in. What was read before one is
// read again after it, and the write or the answer follows in the same synchronous stretch.
import { HttpError } from "@githost/lib/http-error";
import * as KeyPlace from "@githost/lib/key-place";
import { canSeal, sealBox } from "@githost/lib/sealed-box";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Reach from "../tenant/reach/reach.ts";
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

const userView = (user: Keys.UserVal): Keys.UserView => ({
  agentId: user.agentId,
  ownerId: user.ownerId,
  fromId: user.fromId === 0 ? null : user.fromId,
  givenBy: user.givenBy,
  givenAt: user.givenAt,
  until: user.until,
  mayPassOn: user.mayPassOn,
});

const viewOf = (
  context: Keys.Context,
  key: Keys.Val,
  users: readonly Keys.UserVal[],
): Keys.View => ({
  id: idOf(context, key.number),
  number: key.number,
  name: key.name,
  about: key.about,
  where: key.place,
  version: key.version,
  savedBy: key.savedBy,
  savedAt: key.savedAt,
  changedBy: key.changedBy,
  changedAt: key.changedAt,
  users: users.map(userView),
});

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
 * Whose the repository is, as Repo just said it. When it has changed hands since, every use here ends:
 * whoever has it now chose none of the agents given its keys, and that holds if it comes back too.
 * False when Repo said it before a transfer this object has already heard of.
 */
function settled(context: Keys.Context, owner: Keys.Owner): boolean {
  const { sql } = context;
  const held = KeysSql.selectOwner(sql);
  if (held !== undefined && owner.generation <= held.generation)
    return owner.generation === held.generation;
  if (held !== undefined) KeysSql.deleteUsers(sql);
  KeysSql.putOwner(sql, owner);
  return true;
}

/** Before any write: one sent before the repository changed hands is the last owner's, so it's refused. */
function settle(context: Keys.Context, owner: Keys.Owner): void {
  if (!settled(context, owner))
    throw refusal(
      409,
      "repo-moved",
      "This repository changed hands meanwhile: look again",
    );
}

/** PUT /owner, from Repo at each transfer. One that has no keys has nothing to end. */
function moved(access: Keys.ContextAccess, owner: Keys.Owner): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    if (KeysSql.selectOwner(context.sql) !== undefined) settled(context, owner);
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
  const own = new URL(context.env.PUBLIC_ORIGIN).hostname;
  if (place.hosts.some((host) => host === own || host.endsWith("." + own)))
    throw new HttpError({
      status: 422,
      type: "own-address",
      message: "githost doesn't send keys to itself",
    });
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
        users: first.map(userView),
        userCount: first[0]?.count ?? 0,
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

/** POST /keys: a new key, which nobody may use yet. 409 when the name is taken. */
async function save(
  access: Keys.ContextAccess,
  body: Keys.SaveBody,
  now: number,
): Promise<Keys.View> {
  const { context } = access;
  const { sql, storage } = context;
  const by = actingFor(access);
  requireElsewhere(context, body.where);
  const judge = (): void => {
    if (KeysSql.hasName(sql, body.name))
      throw refusal(
        409,
        "name-taken",
        "There's already a key called " + body.name + " here",
      );
    if (KeysSql.countKeys(sql) >= Keys.MAX_KEYS)
      throw refusal(
        422,
        "keys-full",
        "At most " + String(Keys.MAX_KEYS) + " keys a repository",
      );
  };
  judge();
  const number = storage.transactionSync(() => {
    settle(context, body);
    return KeysSql.takeNumber(sql);
  });
  const box = await seal(context, number, body.where, body.value);
  return storage.transactionSync(() => {
    settle(context, body);
    judge();
    const key = KeysSql.insertKey(sql, {
      number,
      name: body.name,
      about: body.about,
      box,
      place: body.where,
      savedBy: by,
      savedAt: now,
    });
    return viewOf(context, key, []);
  });
}

const changedMeanwhile = (): HttpError =>
  refusal(
    409,
    "key-changed",
    "This key has changed since you looked at it: look again",
  );

/**
 * PUT /keys/:number: another key under the same name, another place for it, or what it's for. Its users stay. A
 * place that takes more than before takes the key again, so nobody gets someone else's key by sending it
 * somewhere that shows it: always for a new host or header, which the box is bound to, and for more
 * requests unless it's whoever saved it.
 */
async function change(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.ChangeBody,
  now: number,
): Promise<Keys.View> {
  const { context } = access;
  const { sql, storage } = context;
  const by = actingFor(access);
  const held = KeysSql.selectKey(sql, ref);
  if (held === undefined) throw notFound();
  if (held.version !== body.version) throw changedMeanwhile();
  const place = body.where ?? held.place;
  requireElsewhere(context, place);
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
        message:
          "This lets the key go further than before, so paste the key again with it",
      });
  }
  const box =
    body.value === null
      ? held.box
      : await seal(context, ref.number, place, body.value);
  return storage.transactionSync(() => {
    settle(context, body);
    const current = KeysSql.selectKey(sql, ref);
    if (current === undefined) throw notFound();
    if (current.version !== body.version) throw changedMeanwhile();
    const key = KeysSql.updateKey(sql, {
      ...current,
      about: body.about ?? current.about,
      box,
      place,
      ...(body.value === null ? {} : { savedBy: by, savedAt: now }),
      // Only what decides where the key goes: its page says who to ask about that.
      ...(body.value === null && body.where === null
        ? {}
        : { changedBy: by, changedAt: now }),
    });
    return viewOf(context, key, KeysSql.selectUsers(sql, ref));
  });
}

/** DELETE /keys/:number: the key and everyone's use of it. The next request with it is refused. */
function remove(access: Keys.ContextAccess, ref: Keys.Ref): void {
  const { sql, storage } = access.context;
  if (!storage.transactionSync(() => KeysSql.deleteKey(sql, ref)))
    throw notFound();
}

/** What the repository's payer's Tenant says the agent may do here now (1, and at most 1 more there). */
async function standing(
  context: Keys.Context,
  tenantId: number,
  user: { readonly agentId: number; readonly ownerId: number },
): Promise<Reach.KeyStanding> {
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "authorize", for: user.agentId },
    rid: crypto.randomUUID(),
  });
  return await TenantClient.keyStanding(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId },
    {
      repoId: context.ref.repoId,
      accountId: user.agentId,
      homeId: user.ownerId,
    },
  );
}

const CUT_OFF: Readonly<Record<Reach.KeyRefusal, string>> = {
  agent:
    "this agent, or one above it, was stopped or cut off, or its access has ended",
  repository: "this agent doesn't have access to the key's repository",
};

/**
 * PUT /keys/:number/users/:agentId: let an agent use the key, until a time or until it's taken away.
 * Again, it replaces what it had. 422 for an agent that couldn't use it, so the page never lists one
 * whose every use would fail.
 */
async function give(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.GiveBody,
  now: number,
): Promise<Keys.View> {
  const { context } = access;
  const { sql, storage } = context;
  const givenBy = actingFor(access);
  if (body.until !== null && body.until <= now)
    throw invalid("until: a time still to come");
  if (KeysSql.selectKey(sql, ref) === undefined) throw notFound();
  const user = { agentId, ownerId: body.ownerId };
  const stands = await standing(context, body.tenantId, user);
  if (!stands.may)
    throw new HttpError({
      status: 422,
      type: stands.why === "agent" ? "agent-stopped" : "agent-no-access",
      message: "It can't use this key: " + CUT_OFF[stands.why],
    });
  return storage.transactionSync(() => {
    settle(context, body);
    const key = KeysSql.selectKey(sql, ref);
    if (key === undefined) throw notFound();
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

/** DELETE /keys/:number/users/:agentId: its next request with the key is refused. */
function takeAway(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
): void {
  if (!KeysSql.deleteUser(access.context.sql, { ...ref, agentId }))
    throw notFound();
}

const refused = (message: string): Keys.UseAnswer => ({ may: false, message });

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
 * POST /use: may this agent's request carry this key now, and the key, sealed. The engine asks before
 * every request that would carry one and keeps no answer. One call to the Tenant, whatever the number of
 * keys, agents or uses; none when the rows here already refuse it. A Tenant that can't be asked is an
 * error, so the request goes nowhere.
 */
async function use(
  access: Keys.ContextAccess,
  body: Keys.UseBody,
): Promise<Keys.UseAnswer> {
  const { context } = access;
  const { sql } = context;
  const agentId = actingFor(access);
  const id = KeyPlace.parseKeyId(body.key);
  // One answer for a key that's gone and one that was never this agent's: it learns of neither.
  const none = refused(
    "this key was removed, or this agent may not use it any more",
  );
  if (id === undefined || id.scope !== Keys.keysName(context.ref)) return none;
  const given = (): { key: Keys.Val; user: Keys.UserVal } | undefined => {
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
  const before = given();
  const owner = KeysSql.selectOwner(sql);
  if (before === undefined || owner === undefined) return none;
  const stands = await standing(context, owner.tenantId, before.user);
  if (!stands.may) return refused(CUT_OFF[stands.why]);
  const now = given();
  if (
    now === undefined ||
    KeysSql.selectOwner(sql)?.generation !== owner.generation
  )
    return none;
  const verdict = KeyPlace.judge(now.key.place, body);
  if (!verdict.may) return refused(misplaced(now.key, body, verdict.why));
  const { hosts, headers } = now.key.place;
  return { may: true, box: now.key.box, where: { hosts, headers } };
}

export { change, give, list, moved, remove, save, takeAway, use, view };
