// Repo's `/keys`: who may manage this repository's keys, then the call passed on to its keys object. Like
// a secret's, every route takes secrets:write. Three things more:
//
// - Saving a key, giving an agent one, and changing a key or where it may go, take a person who chose to:
//   signed in to githost, or on a token they made while signed in (the claim's `madeSignedIn`), whether it
//   names secrets:write or is full. A person chose to make a token that may set secrets, and answers for
//   where they put it. A token an agent made, one made with another token, or a connector's is delegated
//   authority, and nobody delegating work to an agent chose to let it hand their keys on, or send them
//   somewhere else.
// - Or an agent on its own credential (its token or its session; never a CI job's token, nor a service
//   acting for it), whose grant has secrets:write here: a value it holds it may save, and give only below
//   itself (program projects/keys/notebooks/deploy-keys.md). Which key it may give or change is the keys
//   object's to say, by who saved it: a person's key stays a person's (keys-ops.ts).
// - Giving a key to the repository's workflows or its mirror, and answering an ask, take a person who chose to.
// - Removing a key, and taking a use away, take whatever may manage secrets, since they only make things safer.
//
// The routes by name (`/keys/named/:name`, api's `/api/repos/:owner/:repo/keys/:name`) are the same calls
// for programs: the name is found in the list, then the number's route is taken. A value may come sealed
// to the repository's public key, as `gh secret set` seals one; it's opened here, as a workflow secret
// is, and only the plain value goes on to the keys object, in the call that keeps it.
import * as Audit from "@githost/lib/audit";
import { isOwnAgentToken } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import * as CiSecretsOps from "../ci/ci-secrets-ops.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import { can } from "../repo/can.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { readObject, type Json } from "../tenant/tenant-parse.ts";
import * as Keys from "./keys.ts";
import * as AsksTell from "./keys-asks-tell.ts";
import * as KeysClient from "./keys-client.ts";
import * as KeysParse from "./keys-parse.ts";
import { REPO_KEYS_ROUTES } from "./keys-routes.ts";

/** 403 unless the caller is a person who chose to: signed in, or on a token they made signed in. */
function requireChosen(access: Repo.ContextAccess): void {
  const { claims } = access;
  const who =
    claims?.kind === "service" && claims.acting.kind === "on"
      ? claims.acting.claims
      : claims;
  if (
    who?.kind === "user" &&
    (who.credential.kind === "signed-in" ||
      (who.credential.kind === "token" && who.credential.madeSignedIn === true))
  )
    return;
  throw new HttpError({
    status: 403,
    type: "sign-in-needed",
    message:
      "This takes a person signed in to githost, or a token they made while signed in: not an agent's, nor one made with another token. For a script, make one in Settings → Tokens while signed in, or sign in by device (`gh auth login`, or POST /login/device/code) and approve it in your browser.",
  });
}

/**
 * 403 unless the caller is a person who chose to (requireChosen), or an agent on its own token (lib's
 * isOwnAgentToken: a token it was given, its session's, or that session's browser):
 * not a job's token, nor a service acting for someone, which aren't an agent's own principal here.
 */
function requireSaver(access: Repo.ContextAccess): void {
  const { claims } = access;
  const who =
    claims?.kind === "service" && claims.acting.kind === "on"
      ? claims.acting.claims
      : claims;
  if (who?.kind === "agent" && isOwnAgentToken(who)) return;
  requireChosen(access);
}

/**
 * A body's value: in clear over HTTPS, or sealed to the repository's public key and opened here; never repeated in
 * an error. A saved key is githost's own API, which agents save to, so it takes a value in clear; GitHub's secrets
 * API takes only the sealed form (ci-secrets-ops.ts parseSecretPut).
 */
async function plainValue(
  context: Repo.Context,
  body: Json,
): Promise<string | undefined> {
  if (body["encrypted_value"] === undefined && body["value"] === undefined)
    return undefined;
  if (body["encrypted_value"] === undefined) {
    const value = body["value"];
    if (typeof value !== "string")
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "value must be a string",
      });
    return value;
  }
  return await CiSecretsOps.openSecretPut(
    context,
    CiSecretsOps.parseSecretPut(body),
  );
}

/** The record with each job's run beside it: read here, from the repository's own CI, at no call. */
function withRuns(
  context: Repo.Context,
  answer: Keys.UsedAnswer,
): Keys.RunsUsedAnswer {
  const { sql, entity } = context;
  const runs = new Map<number, Keys.UsedRun | null>();
  const runOf = (jobId: number): Keys.UsedRun | null => {
    if (!runs.has(jobId)) {
      const check = CiRunsSql.selectJob(sql, entity.repoId, jobId);
      const run =
        check?.runId == null
          ? undefined
          : CiRunsSql.selectRun(sql, entity.repoId, check.runId);
      runs.set(
        jobId,
        run === undefined ? null : { id: run.runId, number: run.runNumber },
      );
    }
    return runs.get(jobId) ?? null;
  };
  return {
    uses: answer.uses.map((u) => ({
      ...u,
      run: u.by.kind === "job" ? runOf(u.by.id) : null,
    })),
    after: answer.after,
  };
}

async function routeKeys(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    REPO_KEYS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  if (route.method === "POST" && route.path === "/keys/asks")
    return await askFor(access, request);
  const { subject, role } = await can(access, "secrets:write");
  if (subject.accountId === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A key is managed by someone with an account",
    });
  const { env, entity } = access.context;
  const keys: KeysClient.Access = {
    KeysDomain: env.KeysDomain,
    token: await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "keys", for: subject.accountId },
      rid: crypto.randomUUID(),
    }),
  };
  const home = { repoId: entity.repoId };
  const by: Keys.Write = {
    tenantId: entity.tenantId,
    generation: entity.generation,
    actor: Audit.actorOf(openedOf(access)),
  };
  const agentId = Number(params["agentId"]);
  const name = params["name"];
  // A person who administers the repository may change a key an agent saved, and give it once that agent retires.
  const admin = role === "admin";
  if (name !== undefined)
    return await byName(
      access,
      keys,
      home,
      by,
      admin,
      name,
      agentId,
      route,
      request,
    );
  const ref = { number: Number(params["number"]) };
  switch (route.method + " " + route.path) {
    case "GET /keys":
      return json(await KeysClient.list(keys, home));
    case "POST /keys": {
      requireSaver(access);
      const body = KeysParse.readSave(await readObject(request));
      return json(await KeysClient.save(keys, home, { ...body, ...by }), 201);
    }
    case "GET /keys/:number(\\d+)":
      return json(await KeysClient.view(keys, home, ref));
    case "GET /keys/asks":
      return json(await KeysClient.asks(keys, home));
    case "PUT /keys/asks/:id(\\d+)": {
      requireChosen(access);
      const body = await readObject(request);
      const answered = KeysParse.readAnswer({
        ...body,
        value: (await plainValue(access.context, body)) ?? null,
      });
      const done = await KeysClient.answer(keys, home, Number(params["id"]), {
        ...answered,
        ...by,
        admin,
      });
      await AsksTell.tellAnswered(
        access,
        await askAt(access),
        done.ask,
        answererOf(subject.accountId, subject.login),
        true,
        Date.now(),
      );
      return json(done.key);
    }
    case "DELETE /keys/asks/:id(\\d+)": {
      const gone = await KeysClient.decline(keys, home, Number(params["id"]));
      await AsksTell.tellAnswered(
        access,
        await askAt(access),
        gone,
        answererOf(subject.accountId, subject.login),
        false,
        Date.now(),
      );
      return new Response(null, { status: 204 });
    }
    case "GET /keys/:number(\\d+)/uses":
      return json(
        withRuns(
          access.context,
          await KeysClient.used(keys, home, ref, url.searchParams.get("after")),
        ),
      );
    case "PUT /keys/:number(\\d+)": {
      requireSaver(access);
      const body = KeysParse.readChange(await readObject(request));
      return json(
        await KeysClient.change(keys, home, ref, {
          ...body,
          ...by,
          admin,
        }),
      );
    }
    case "DELETE /keys/:number(\\d+)":
      await KeysClient.remove(keys, home, ref, by);
      return new Response(null, { status: 204 });
    case "PUT /keys/:number(\\d+)/workflows": {
      requireChosen(access);
      const body = KeysParse.readWorkflows(await readObject(request));
      return json(
        await KeysClient.giveWorkflows(keys, home, ref, { ...body, ...by }),
      );
    }
    case "DELETE /keys/:number(\\d+)/workflows":
      await KeysClient.takeWorkflows(keys, home, ref, by);
      return new Response(null, { status: 204 });
    case "PUT /keys/:number(\\d+)/mirror":
      requireChosen(access);
      return json(await KeysClient.giveMirror(keys, home, ref, by));
    case "DELETE /keys/:number(\\d+)/mirror":
      await KeysClient.takeMirror(keys, home, ref, by);
      return new Response(null, { status: 204 });
    case "PUT /keys/:number(\\d+)/users/:agentId(\\d+)": {
      requireSaver(access);
      const body = KeysParse.readGive(await readObject(request));
      return json(
        await KeysClient.give(keys, home, ref, agentId, {
          ...body,
          ...by,
          admin,
        }),
      );
    }
    case "DELETE /keys/:number(\\d+)/users/:agentId(\\d+)":
      await KeysClient.takeAway(keys, home, ref, agentId, by);
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

/**
 * POST /keys/asks: an agent with a role here asks for a key it lacks. Only an agent: a person saves one. It needs
 * no secrets:write, since asking gives it nothing; a person's answer does.
 */
async function askFor(
  access: Repo.ContextAccess,
  request: Request,
): Promise<Response> {
  const { subject, inside } = await can(access, "contents:read");
  if (
    !inside ||
    subject.kind !== "agent" ||
    subject.accountId === null ||
    subject.ownerId === null
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "An agent with a role in this repository asks for a key; a person saves one",
    });
  const { env, entity, ports } = access.context;
  const body = KeysParse.readAsk(await readObject(request));
  const keys: KeysClient.Access = {
    KeysDomain: env.KeysDomain,
    token: await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "keys", for: subject.accountId },
      rid: crypto.randomUUID(),
    }),
  };
  const home = { repoId: entity.repoId };
  const asked = await KeysClient.ask(keys, home, {
    ...body,
    ownerId: subject.ownerId,
    tenantId: entity.tenantId,
    generation: entity.generation,
  });
  const answer = (told: readonly Keys.Told[]): Response => {
    const { told: _kept, ...ask } = asked.ask;
    // Only those told who answer for the agent: never who was checked, nor a saver off its chain, since asking
    // needs no more than a role inside, and a key's name and saver are secrets:write's to read.
    return json(
      {
        ...ask,
        reached: told.filter((t) => t.chain).map((t) => t.login),
      },
      201,
    );
  };
  // Open already: its line went out when it was asked first.
  if (asked.again) return answer(asked.ask.told);
  const hearers = await ports.directory.askHearers(
    entity.ownerId,
    subject.accountId,
    Keys.MAX_TOLD,
    asked.saver,
  );
  const told = await AsksTell.tellAsk(
    access,
    atOf(access, hearers.owner),
    asked.ask,
    subject.login ?? "An agent",
    [
      ...(hearers.saver === null
        ? []
        : [
            {
              ...hearers.saver,
              // On the chain too: the agent may hear it was them.
              chain: hearers.people.some((p) => p.id === hearers.saver?.id),
            },
          ]),
      ...hearers.people.map((p) => ({ ...p, chain: true })),
    ],
    Date.now(),
  );
  if (told.length > 0) await KeysClient.told(keys, home, asked.ask.id, told);
  return answer(told);
}

/** Where an ask's lines point: the repository, by its owner's login (`owner`; its id when not found). */
function atOf(
  access: Repo.ContextAccess,
  owner: string | null,
): AsksTell.AskAt {
  const { entity } = access.context;
  return {
    repo: {
      repoId: entity.repoId,
      tenantId: entity.tenantId,
      visibility: entity.visibility,
    },
    fullName: (owner ?? String(entity.ownerId)) + "/" + entity.name,
  };
}

/** atOf, the owner's login read (one D1 read). */
async function askAt(access: Repo.ContextAccess): Promise<AsksTell.AskAt> {
  const { entity, ports } = access.context;
  const logins = await ports.directory.logins([entity.ownerId]);
  return atOf(access, logins.get(entity.ownerId) ?? null);
}

/** Who answered, as the agent hears it: a person, by their login. */
const answererOf = (
  accountId: number,
  login: string | null,
): { readonly accountId: number; readonly login: string } => ({
  accountId,
  login: login ?? "a person",
});

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** The routes by name: the key found in the list (1), then its number's call (1). */
async function byName(
  access: Repo.ContextAccess,
  keys: KeysClient.Access,
  home: Keys.Home,
  by: Keys.Write,
  admin: boolean,
  name: string,
  agentId: number,
  route: { readonly method: string; readonly path: string },
  request: Request,
): Promise<Response> {
  const { context } = access;
  const listed = (await KeysClient.list(keys, home)).keys.find(
    (key) => key.name === name,
  );
  const ref = listed === undefined ? undefined : { number: listed.number };
  const users = route.path.endsWith("/users/:agentId(\\d+)");
  const workflows = route.path.endsWith("/workflows");
  const mirror = route.path.endsWith("/mirror");
  switch (route.method) {
    case "GET":
      if (ref === undefined) throw notFound();
      if (route.path.endsWith("/uses"))
        return json(
          withRuns(
            context,
            await KeysClient.used(
              keys,
              home,
              ref,
              new URL(request.url).searchParams.get("after"),
            ),
          ),
        );
      return json(await KeysClient.view(keys, home, ref));
    case "PUT": {
      if (workflows || mirror) requireChosen(access);
      else requireSaver(access);
      const body = await readObject(request);
      if (workflows) {
        if (ref === undefined) throw notFound();
        const given = KeysParse.readWorkflows(body);
        return json(
          await KeysClient.giveWorkflows(keys, home, ref, { ...given, ...by }),
        );
      }
      if (mirror) {
        if (ref === undefined) throw notFound();
        return json(await KeysClient.giveMirror(keys, home, ref, by));
      }
      if (users) {
        if (ref === undefined) throw notFound();
        const given = KeysParse.readGive(body);
        return json(
          await KeysClient.give(keys, home, ref, agentId, {
            ...given,
            ...by,
            admin,
          }),
        );
      }
      const value = await plainValue(context, body);
      if (listed === undefined || ref === undefined) {
        const saved = KeysParse.readSave({ ...body, name, value });
        return json(
          await KeysClient.save(keys, home, { ...saved, ...by }),
          201,
        );
      }
      const changed = KeysParse.readChange({
        ...body,
        version: listed.version,
        value: value ?? null,
      });
      return json(
        await KeysClient.change(keys, home, ref, { ...changed, ...by, admin }),
      );
    }
    case "DELETE":
      if (ref === undefined) throw notFound();
      if (workflows) await KeysClient.takeWorkflows(keys, home, ref, by);
      else if (mirror) await KeysClient.takeMirror(keys, home, ref, by);
      else if (users) await KeysClient.takeAway(keys, home, ref, agentId, by);
      else await KeysClient.remove(keys, home, ref, by);
      return new Response(null, { status: 204 });
    default:
      throw notFound();
  }
}

export { requireChosen, requireSaver, routeKeys };
