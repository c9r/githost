// The codespaces aspect's operations, in the keys object of one level (codespaces.ts). Who may is decided
// before a call arrives (Repo for a repository's, auth for an account's), on the claim the route accepts;
// what's checked here is GitHub's: names, caps, sizes, and a sealed value opened only with this level's key.
//
// - A value arrives in clear over HTTPS, or sealed to this level's public key as `gh secret set --app
//   codespaces` seals one (libsodium's sealed box, ci-secrets-ops.ts). It's opened here and at once sealed to
//   the engine's keys ring, bound to this level, its id and the secret's name, in the same call. Only the box
//   is kept; the clear value is never stored, logged or answered.
// - The public key's private half is sealed under DATA_KEYS for this level and id alone (its own HKDF use), so
//   a value sealed to one level's key never opens at another.
import { HttpError } from "@githost/lib/http-error";
import * as KeyPlace from "@githost/lib/key-place";
import { canSeal, sealBox } from "@githost/lib/sealed-box";
import { keyShapeOf } from "@githost/lib/known-keys";
import {
  nameAt,
  newSecretDefaults,
  secretName,
} from "@githost/lib/secret-names";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import nacl from "tweetnacl";
import { b64, sealOpen, unb64 } from "../ci/ci-secrets-ops.ts";
import type { Env } from "../cloudflare.ts";
import { openSecret, sealSecret } from "../webhooks/webhooks-seal.ts";
import * as Codespaces from "./codespaces.ts";
import * as CodespacesClaudeOps from "./codespaces-claude-ops.ts";
import * as CodespacesSql from "./codespaces-sql.ts";

interface Context {
  readonly env: Pick<Env, "DATA_KEYS" | "KEYS_PUBLIC_KEYS">;
  readonly storage: Pick<DurableObjectStorage, "transactionSync">;
  readonly sql: SqlStorage;
  readonly scope: Codespaces.Scope;
}

const encoder = new TextEncoder();

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};
const notFound = (what: string): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: what + " not found",
  });
};
const unavailable = (message: string): never => {
  throw new HttpError({ status: 503, type: "unavailable", message });
};

const isActions = (scope: Codespaces.Scope): boolean =>
  scope.kind === "account" && scope.actions === true;

/** A name as GitHub takes it (lib's secret-names.ts), upper-cased: how a kept secret is found, read or deleted. */
function nameOf(raw: string): string {
  const named = secretName(raw);
  return "refused" in named ? invalid(named.refused) : named.name;
}

/**
 * A name a value may be set under at this level: lib's one rule for a Codespaces secret, GitHub's and none a
 * machine reads for something else. Only a PUT with a value asks it, so a secret kept under a name an earlier
 * rule let by can still be read, changed in its selection and deleted. An account's object doesn't know a
 * person's from an organization's, so it checks as a person's; auth, which does, refuses the login at an
 * organization before a call arrives.
 */
function settableName(name: string, scope: Codespaces.Scope): void {
  const at = isActions(scope)
    ? nameAt(name, "actions", "organization")
    : nameAt(
        name,
        "codespaces",
        scope.kind === "repository" ? "repository" : "user",
      );
  if ("refused" in at) invalid(at.refused);
}

/** This level's own use of DATA_KEYS: an account's key never opens as a repository's, nor one id's as another's. */
const keyUse = (scope: Codespaces.Scope): string =>
  "githost codespaces key v1 " +
  scope.kind +
  (isActions(scope) ? " actions" : "");
const scopeId = (scope: Codespaces.Scope): number =>
  scope.kind === "repository" ? scope.repoId : scope.accountId;

/**
 * GET public-key: this level's libsodium public key, made on first use. A kept pair whose private half no
 * longer opens (DATA_KEYS rotated past it) is replaced, so a value sealed to the old one is refused by its key_id.
 */
async function publicKey(context: Context): Promise<Codespaces.PublicKey> {
  const { sql, env, scope } = context;
  if (env.DATA_KEYS === "")
    unavailable("this instance has no DATA_KEYS, so it can't keep secrets");
  const had = CodespacesSql.selectKey(sql);
  if (
    had !== undefined &&
    (await openSecret(
      env.DATA_KEYS,
      scopeId(scope),
      had.privateKey,
      keyUse(scope),
    )) !== null
  )
    return { keyId: had.keyId, key: had.publicKey };
  const pair = nacl.box.keyPair();
  const privateKey = await sealSecret(
    env.DATA_KEYS,
    scopeId(scope),
    b64(pair.secretKey),
    keyUse(scope),
  );
  const keyId = String(
    crypto
      .getRandomValues(new Uint32Array(2))
      .reduce((a, x) => a * 2 ** 32 + x, 0) % 1e16,
  ).padStart(16, "1");
  return context.storage.transactionSync(() => {
    // Another call made one meanwhile: that one stands.
    const now = CodespacesSql.selectKey(sql);
    if (now !== undefined && now.privateKey !== had?.privateKey)
      return { keyId: now.keyId, key: now.publicKey };
    CodespacesSql.putKey(sql, {
      keyId,
      publicKey: b64(pair.publicKey),
      privateKey,
    });
    return { keyId, key: b64(pair.publicKey) };
  });
}

/** The clear value a PUT carries, opened with this level's private key when it came sealed. Never repeated in an error. */
async function clearOf(
  context: Context,
  value: Codespaces.ValueIn,
): Promise<string> {
  if ("value" in value) return value.value;
  const { sql, env, scope } = context;
  const pair = CodespacesSql.selectKey(sql);
  if (pair === undefined || pair.keyId !== value.keyId)
    return invalid(
      "key_id is not this level's current public key; fetch codespaces/secrets/public-key",
    );
  const sk = await openSecret(
    env.DATA_KEYS,
    scopeId(scope),
    pair.privateKey,
    keyUse(scope),
  );
  const skBytes = sk === null ? undefined : unb64(sk);
  if (skBytes === undefined)
    return unavailable("this level's secrets key doesn't open with DATA_KEYS");
  const c = unb64(value.encrypted);
  const pk = unb64(pair.publicKey);
  const m =
    c !== undefined && pk !== undefined ? sealOpen(c, pk, skBytes) : undefined;
  if (m === undefined)
    return invalid(
      "encrypted_value is not a sealed box for this level's public key",
    );
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      m,
    );
  } catch {
    return invalid("the decrypted secret is not UTF-8");
  }
}

/**
 * The Remote Control login is handed whole to the one machine that holds its lease (codespaces-claude-ops.ts), for
 * an agent Remote Control is on for. A choice of agents, or a place, kept on the secret would change nothing, so
 * it's refused rather than shown as if it did.
 */
function chosenPerAgent(name: string): void {
  if (name === Codespaces.LOGIN_NAME)
    invalid(
      name +
        " goes to the agents Remote Control is on for, and whole: turn Remote Control on or off on each agent's page",
    );
}

const tooManyAgents = (): never =>
  invalid(
    "a secret is selected for at most " +
      String(Codespaces.MAX_SELECTED_AGENTS) +
      " agents",
  );

/**
 * A held-back secret's place, changed without its value: only to the same or less. A new host, header or call, or
 * no place at all (the value goes into machines), takes the value again, as a saved key's does (keys-ops.ts change).
 */
function requireNarrower(
  held: KeyPlace.Place | null,
  next: KeyPlace.Place | null,
): void {
  if (held === null || (next !== null && KeyPlace.isWithin(held, next))) return;
  throw new HttpError({
    status: 422,
    type: "value-needed",
    message:
      next === null
        ? "This secret is held back: to let its value into machines, set the value again with this change"
        : "This sends a held-back secret somewhere new: set its value again with this change",
  });
}

/**
 * PUT secrets/:name: the value sealed to the engine and kept, with its visibility, selections and place.
 * `personal`: the claim is for a person's own account (auth's `codespaces-user`), the one level where a secret
 * says which of its person's agents use it. A new secret starts as lib's newSecretDefaults say (access.md §5).
 */
async function putSecret(
  context: Context,
  rawName: string,
  body: Codespaces.PutBody,
  now: number,
  personal = false,
): Promise<Codespaces.PutAnswer> {
  const { sql, env, scope } = context;
  const name = nameOf(rawName);
  if (
    !personal &&
    (body.agents !== undefined || body.selectedAgents !== undefined)
  )
    invalid(
      "only a person's own secret says which of their agents use it; an organization's and a repository's follow repository roles",
    );
  if (
    body.agents !== undefined ||
    body.selectedAgents !== undefined ||
    (body.place !== undefined && body.place !== null)
  )
    chosenPerAgent(name);
  if (
    body.selectedAgents !== undefined &&
    body.selectedAgents.length > Codespaces.MAX_SELECTED_AGENTS
  )
    tooManyAgents();
  // A job gets the value itself, so a secret that says where it may go would be told something untrue.
  if (isActions(scope) && body.place !== undefined && body.place !== null)
    invalid("an Actions secret can't be held back: a job reads its value");
  // So no name starts one held back either: jobs would never get it, and nothing would say so.
  const starts = isActions(scope)
    ? undefined
    : newSecretDefaults(name, personal);
  let box: string | undefined;
  let shape: Codespaces.StandInShape | undefined;
  if (body.value !== undefined) {
    settableName(name, scope);
    const clear = await clearOf(context, body.value);
    // What a stand-in for it looks like, should it be held back: read now, the one time the value is clear
    // here, for the hosts it goes to or would by default.
    shape = keyShapeOf(clear, [
      ...(body.place?.hosts ?? []),
      ...(CodespacesSql.selectSecret(sql, name)?.place?.hosts ?? []),
      ...(starts?.place?.hosts ?? []),
    ]);
    if (encoder.encode(clear).length > Codespaces.MAX_SECRET_BYTES)
      invalid(
        "a secret is at most " + String(Codespaces.MAX_SECRET_BYTES) + " bytes",
      );
    if (isActions(scope))
      // An organization's Actions secret: the repository's CI opens it for a job (CiSecretsOps.secretsFor).
      box = await sealSecret(
        env.DATA_KEYS,
        scopeId(scope),
        clear,
        Codespaces.ACTIONS_USE,
      );
    else {
      if (!canSeal(env.KEYS_PUBLIC_KEYS))
        unavailable(
          "this instance has no KEYS_PUBLIC_KEYS, so it can't keep codespace secrets",
        );
      box = await sealBox(
        env.KEYS_PUBLIC_KEYS,
        Codespaces.boxContext(scope, name),
        clear,
      );
    }
  }
  if (
    body.selected !== undefined &&
    body.selected.length > Codespaces.MAX_SELECTED
  )
    invalid(
      "a secret is selected for at most " +
        String(Codespaces.MAX_SELECTED) +
        " repositories",
    );
  return context.storage.transactionSync(() => {
    const had = CodespacesSql.selectSecret(sql, name);
    if (had === undefined && box === undefined) notFound("secret");
    if (box === undefined && had !== undefined && body.place !== undefined)
      requireNarrower(had.place, body.place);
    if (
      had === undefined &&
      CodespacesSql.countSecrets(sql) >= Codespaces.MAX_SECRETS
    )
      invalid(
        "at most " + String(Codespaces.MAX_SECRETS) + " secrets at one level",
      );
    const visibility: Codespaces.Visibility =
      scope.kind === "repository"
        ? "all"
        : (body.visibility ??
          (body.selected !== undefined ? "selected" : had?.visibility) ??
          "all");
    const defaults = had === undefined ? starts : undefined;
    const agents: Codespaces.Agents = !personal
      ? "all"
      : (body.agents ??
        (body.selectedAgents !== undefined ? "selected" : had?.agents) ??
        defaults?.agents ??
        "selected");
    CodespacesSql.putSecret(sql, {
      name,
      box,
      place:
        body.place !== undefined
          ? body.place
          : had !== undefined
            ? had.place
            : (defaults?.place ?? null),
      visibility,
      agents,
      shape,
      now,
      by: body.by,
    });
    if (scope.kind === "account" && body.selected !== undefined)
      CodespacesSql.setSelected(sql, name, body.selected);
    if (body.selectedAgents !== undefined)
      CodespacesSql.setSelectedAgents(sql, name, body.selectedAgents);
    const secret = CodespacesSql.selectSecret(sql, name);
    if (secret === undefined) throw new Error("codespaces: a put kept nothing");
    return { created: had === undefined, secret };
  });
}

function getSecret(context: Context, rawName: string): Codespaces.SecretVal {
  return (
    CodespacesSql.selectSecret(context.sql, nameOf(rawName)) ??
    notFound("secret")
  );
}

function listSecrets(
  context: Context,
  limit: number,
  offset: number,
): Codespaces.Secrets {
  return {
    totalCount: CodespacesSql.countSecrets(context.sql),
    secrets: CodespacesSql.selectSecrets(context.sql, limit, offset),
  };
}

function deleteSecret(context: Context, rawName: string): void {
  const name = nameOf(rawName);
  const gone = context.storage.transactionSync(() => {
    // A login's lease goes with it: its holder hears `gone` at its next call.
    CodespacesClaudeOps.forget(context.sql, name);
    return CodespacesSql.deleteSecret(context.sql, name);
  });
  if (!gone) notFound("secret");
}

/** An account-level secret's own name, or 404: selection is an account level's only. */
function accountSecret(context: Context, rawName: string): string {
  if (context.scope.kind !== "account") notFound("secret");
  const name = nameOf(rawName);
  if (CodespacesSql.selectSecret(context.sql, name) === undefined)
    notFound("secret");
  return name;
}

function listSelected(
  context: Context,
  rawName: string,
  limit: number,
  offset: number,
): Codespaces.Selected {
  const name = accountSecret(context, rawName);
  return {
    totalCount: CodespacesSql.countSelected(context.sql, name),
    repoIds: CodespacesSql.selectSelected(context.sql, name, limit, offset),
  };
}

/** PUT …/repositories: exactly these. Only a "selected" secret's list counts, as on GitHub, but any may be set. */
function setSelected(
  context: Context,
  rawName: string,
  repoIds: readonly number[],
): void {
  if (repoIds.length > Codespaces.MAX_SELECTED)
    invalid(
      "a secret is selected for at most " +
        String(Codespaces.MAX_SELECTED) +
        " repositories",
    );
  const name = accountSecret(context, rawName);
  context.storage.transactionSync(() =>
    CodespacesSql.setSelected(context.sql, name, repoIds),
  );
}

function addSelected(context: Context, rawName: string, repoId: number): void {
  const name = accountSecret(context, rawName);
  context.storage.transactionSync(() => {
    if (
      CodespacesSql.countSelected(context.sql, name) >= Codespaces.MAX_SELECTED
    )
      invalid(
        "a secret is selected for at most " +
          String(Codespaces.MAX_SELECTED) +
          " repositories",
      );
    CodespacesSql.addSelected(context.sql, name, repoId);
  });
}

function removeSelected(
  context: Context,
  rawName: string,
  repoId: number,
): void {
  const name = accountSecret(context, rawName);
  CodespacesSql.removeSelected(context.sql, name, repoId);
}

/** What applies to a start in the query's repository, for its agent: boxes, or for a secret with a place, none. */
function forStart(
  context: Context,
  query: Codespaces.StartQuery,
): Codespaces.StartAnswer {
  return {
    secrets: CodespacesSql.selectForStart(
      context.sql,
      query.repoId,
      query.private,
      query.agentId ?? null,
      Codespaces.MAX_SECRETS,
    ),
  };
}

/**
 * The key door's ask for one use of a held-back secret by one start: its box and place while it still applies
 * to that start by the start's own rule (forStart's) and is still held back. A secret deleted, deselected for
 * the repository or the agent, or no longer held back, is refused from that moment: the door's cache is the
 * only delay (MECHANISMS.md §9, "revoked within seconds").
 */
function useFor(
  context: Context,
  query: Codespaces.UseQuery,
): Codespaces.UseAnswer {
  const name = nameOf(query.name);
  const found = CodespacesSql.selectApplying(
    context.sql,
    name,
    query.repoId,
    query.private,
    query.agentId ?? null,
  );
  if (found === undefined)
    return {
      may: false,
      message:
        name +
        " isn't given to this machine any more: it was deleted, or no longer selected for this repository or agent",
    };
  if (found.place === null)
    return {
      may: false,
      message:
        name +
        " isn't held back any more: it reaches a machine as its value, from the machine's next start",
    };
  return {
    may: true,
    box: found.box,
    place: found.place,
    ...(found.sealedAs === null ? {} : { sealedAs: found.sealedAs }),
  };
}

/** The secrets at this level an agent uses (access.md §5's sentence; "never more than it has" at making). */
function forAgent(context: Context, agentId: number): Codespaces.AgentSecrets {
  return { secrets: CodespacesSql.selectForAgent(context.sql, agentId) };
}

/**
 * A person's own secret, by name, or 404: only there does a secret say which agents use it. `personal` is
 * the claim's say (auth's `codespaces-user`), since an account's object doesn't know a person's from an
 * organization's.
 */
function personalSecret(
  context: Context,
  rawName: string,
  personal: boolean,
): string {
  if (!personal) notFound("secret");
  return accountSecret(context, rawName);
}

function listSelectedAgents(
  context: Context,
  rawName: string,
  personal: boolean,
  limit: number,
  offset: number,
): Codespaces.SelectedAgents {
  const name = personalSecret(context, rawName, personal);
  if (name === Codespaces.LOGIN_NAME) return { totalCount: 0, agentIds: [] };
  return {
    totalCount: CodespacesSql.countSelectedAgents(context.sql, name),
    agentIds: CodespacesSql.selectSelectedAgents(
      context.sql,
      name,
      limit,
      offset,
    ),
  };
}

/** PUT …/agents: exactly these, and the secret "selected" (a list given is a list that counts). */
function setSelectedAgents(
  context: Context,
  rawName: string,
  personal: boolean,
  agentIds: readonly number[],
): void {
  if (agentIds.length > Codespaces.MAX_SELECTED_AGENTS) tooManyAgents();
  const name = personalSecret(context, rawName, personal);
  chosenPerAgent(name);
  context.storage.transactionSync(() => {
    CodespacesSql.setSelectedAgents(context.sql, name, agentIds);
    context.sql.exec(
      "UPDATE codespaces_secrets SET agents = 'selected' WHERE name = ?",
      name,
    );
  });
}

function addSelectedAgent(
  context: Context,
  rawName: string,
  personal: boolean,
  agentId: number,
): void {
  const name = personalSecret(context, rawName, personal);
  chosenPerAgent(name);
  context.storage.transactionSync(() => {
    if (
      CodespacesSql.countSelectedAgents(context.sql, name) >=
      Codespaces.MAX_SELECTED_AGENTS
    )
      tooManyAgents();
    CodespacesSql.addSelectedAgent(context.sql, name, agentId);
  });
}

function removeSelectedAgent(
  context: Context,
  rawName: string,
  personal: boolean,
  agentId: number,
): void {
  const name = personalSecret(context, rawName, personal);
  chosenPerAgent(name);
  CodespacesSql.removeSelectedAgent(context.sql, name, agentId);
}

/**
 * POST /codespaces/agents/:agentId/select: give a newly made agent each named secret of its person's
 * (access-set's one call at an agent's making, after "never more than it has" was checked against its
 * maker's forAgent). A secret already "all" needs nothing; one missing is 404, and nothing is given.
 */
function selectAgent(
  context: Context,
  personal: boolean,
  agentId: number,
  rawNames: readonly string[],
): void {
  if (!personal) notFound("secret");
  if (rawNames.length > Codespaces.MAX_SECRETS)
    invalid("at most " + String(Codespaces.MAX_SECRETS) + " names");
  const names = [...new Set(rawNames.map(nameOf))];
  context.storage.transactionSync(() => {
    for (const name of names) {
      const had = CodespacesSql.selectSecret(context.sql, name);
      if (had === undefined) notFound("secret " + name);
      if (had?.agents === "selected")
        CodespacesSql.addSelectedAgent(context.sql, name, agentId);
    }
  });
}

/** A place as a body gives it: absent, null to clear, or one lib's KeyPlace reads. 422 otherwise. */
function placeIn(raw: unknown): KeyPlace.Place | null | undefined {
  if (raw === undefined || raw === null) return raw;
  const place = KeyPlace.readPlace(raw);
  return typeof place === "string" ? invalid("where: " + place) : place;
}

export type { Context };
export {
  addSelected,
  addSelectedAgent,
  forAgent,
  listSelectedAgents,
  removeSelectedAgent,
  selectAgent,
  setSelectedAgents,
  useFor,
  deleteSecret,
  forStart,
  getSecret,
  listSecrets,
  listSelected,
  nameOf,
  placeIn,
  publicKey,
  putSecret,
  removeSelected,
  setSelected,
};
