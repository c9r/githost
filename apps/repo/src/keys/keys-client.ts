// The keys Domain's typed client (backend-client): one function a route, each one subrequest. Repo's calls
// take its own `keys` claim for whoever it let in; `use` takes the engine's `key` claim for the agent.
import type * as Audit from "@githost/lib/audit";
import {
  type DomainResponse,
  type DomainStub,
  fetchDomain,
  formatAuthorization,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import * as Keys from "./keys.ts";

interface KeysAccess {
  readonly KeysDomain: { getByName(name: string): DomainStub };
  readonly token: string;
}

async function call(
  access: KeysAccess,
  home: Keys.Home,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const response = await fetchDomain(
    access.KeysDomain.getByName(Keys.keysName(home)),
    "https://keys.local" + path,
    {
      method,
      headers: {
        ...formatAuthorization(access.token),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/** At a transfer: whose the repository is now. Every use given before it ends. */
async function moved(
  access: KeysAccess,
  home: Keys.Home,
  owner: Keys.Owner,
  cause: Audit.Cause | null,
): Promise<void> {
  await call(access, home, "PUT", "/owner", { ...owner, cause });
}

/** As a trusted plan's job starts: what it may use, by the names its workflow uses. */
const startJob = async (
  access: KeysAccess,
  home: Keys.Home,
  jobId: number,
  body: Keys.JobBody,
): Promise<Keys.JobAnswer> =>
  (
    await call(access, home, "PUT", "/jobs/" + String(jobId), body)
  ).json<Keys.JobAnswer>();

/** As the job ends or is stopped: its next use fails. */
async function endJob(
  access: KeysAccess,
  home: Keys.Home,
  jobId: number,
): Promise<void> {
  await call(access, home, "DELETE", "/jobs/" + String(jobId));
}

/** At the repository's purge: every key, for good. */
async function forget(
  access: KeysAccess,
  home: Keys.Home,
  cause: Audit.Cause | null,
): Promise<void> {
  await call(access, home, "DELETE", "/", { cause });
}

const keyPath = (ref: Keys.Ref): string => "/keys/" + String(ref.number);

const list = async (
  access: KeysAccess,
  home: Keys.Home,
): Promise<Keys.Answer> =>
  (await call(access, home, "GET", "/keys")).json<Keys.Answer>();

const view = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
): Promise<Keys.View> =>
  (await call(access, home, "GET", keyPath(ref))).json<Keys.View>();

/** POST /asks, for the agent the claim is for. */
const ask = async (
  access: KeysAccess,
  home: Keys.Home,
  body: Keys.AskBody & Keys.Owner,
): Promise<Keys.Asked> =>
  (await call(access, home, "POST", "/asks", body)).json<Keys.Asked>();

/** PUT /asks/:id/told. */
async function told(
  access: KeysAccess,
  home: Keys.Home,
  id: number,
  people: readonly Keys.Told[],
): Promise<void> {
  await call(access, home, "PUT", "/asks/" + String(id) + "/told", {
    told: people,
  });
}

const asks = async (
  access: KeysAccess,
  home: Keys.Home,
): Promise<Keys.AsksAnswer> =>
  (await call(access, home, "GET", "/asks")).json<Keys.AsksAnswer>();

const answer = async (
  access: KeysAccess,
  home: Keys.Home,
  id: number,
  body: Keys.AnswerBody,
): Promise<Keys.Answered> =>
  (
    await call(access, home, "PUT", "/asks/" + String(id), body)
  ).json<Keys.Answered>();

/** DELETE /asks/:id: the ask as it stood. */
const decline = async (
  access: KeysAccess,
  home: Keys.Home,
  id: number,
): Promise<Keys.Ask> =>
  (await call(access, home, "DELETE", "/asks/" + String(id))).json<Keys.Ask>();

/** GET /keys/:number/uses?after=: the record of use, a page. */
const used = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  after: string | null,
): Promise<Keys.UsedAnswer> =>
  (
    await call(
      access,
      home,
      "GET",
      keyPath(ref) +
        "/uses" +
        (after === null ? "" : "?after=" + encodeURIComponent(after)),
    )
  ).json<Keys.UsedAnswer>();

const save = async (
  access: KeysAccess,
  home: Keys.Home,
  body: Keys.SaveBody,
): Promise<Keys.View> =>
  (await call(access, home, "POST", "/keys", body)).json<Keys.View>();

const change = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.ChangeBody,
): Promise<Keys.View> =>
  (await call(access, home, "PUT", keyPath(ref), body)).json<Keys.View>();

async function remove(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.Write,
): Promise<void> {
  await call(access, home, "DELETE", keyPath(ref), body);
}

const give = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.GiveBody,
): Promise<Keys.View> =>
  (
    await call(
      access,
      home,
      "PUT",
      keyPath(ref) + "/users/" + String(agentId),
      body,
    )
  ).json<Keys.View>();

/** Let the repository's workflows use it. */
const giveWorkflows = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.WorkflowsBody,
): Promise<Keys.View> =>
  (
    await call(access, home, "PUT", keyPath(ref) + "/workflows", body)
  ).json<Keys.View>();

/** Take it away from the repository's workflows. */
async function takeWorkflows(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.Write,
): Promise<void> {
  await call(access, home, "DELETE", keyPath(ref) + "/workflows", body);
}

/** Let the repository's mirror push with it. */
const giveMirror = async (
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.MirrorBody,
): Promise<Keys.View> =>
  (
    await call(access, home, "PUT", keyPath(ref) + "/mirror", body)
  ).json<Keys.View>();

/** Take it away from the repository's mirror. */
async function takeMirror(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  body: Keys.Write,
): Promise<void> {
  await call(access, home, "DELETE", keyPath(ref) + "/mirror", body);
}

/** For Repo's mirror: the key `name` as a stand-in takes it, and who gave it to the mirror; nulls unless given now. */
const mirrorKey = async (
  access: KeysAccess,
  home: Keys.Home,
  name: string,
): Promise<Keys.MirrorKeyAnswer> =>
  (
    await call(access, home, "GET", "/mirror/" + encodeURIComponent(name))
  ).json<Keys.MirrorKeyAnswer>();

async function takeAway(
  access: KeysAccess,
  home: Keys.Home,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.Write,
): Promise<void> {
  await call(
    access,
    home,
    "DELETE",
    keyPath(ref) + "/users/" + String(agentId),
    body,
  );
}

/** Every key `agentId` was given here: for its home, which says who may read it. */
const givenTo = async (
  access: KeysAccess,
  home: Keys.Home,
  agentId: number,
): Promise<readonly Keys.Given[]> =>
  (await call(access, home, "GET", "/agents/" + String(agentId))).json<
    readonly Keys.Given[]
  >();

const held = async (
  access: KeysAccess,
  home: Keys.Home,
): Promise<Keys.HeldAnswer> =>
  (await call(access, home, "GET", "/held")).json<Keys.HeldAnswer>();

const use = async (
  access: KeysAccess,
  home: Keys.Home,
  body: Keys.UseBody,
): Promise<Keys.UseAnswer> =>
  (await call(access, home, "POST", "/use", body)).json<Keys.UseAnswer>();

/** A repository's export (program#364), on Repo's `keys-export` claim: every key, its box still sealed. */
const exportKeys = async (
  access: KeysAccess,
  home: Keys.Home,
): Promise<Keys.ExportedKeys<number>> =>
  (await call(access, home, "GET", "/export/keys")).json<
    Keys.ExportedKeys<number>
  >();

const afterQuery = (after: string | null): string =>
  after === null ? "" : "?after=" + encodeURIComponent(after);

/** A page of the givings to agents. */
const exportUsers = async (
  access: KeysAccess,
  home: Keys.Home,
  after: string | null,
): Promise<Keys.ExportedPage<Keys.ExportedUser<number>>> =>
  (await call(access, home, "GET", "/export/users" + afterQuery(after))).json<
    Keys.ExportedPage<Keys.ExportedUser<number>>
  >();

/** A page of the record of use. */
const exportUsed = async (
  access: KeysAccess,
  home: Keys.Home,
  after: string | null,
): Promise<Keys.ExportedPage<Keys.ExportedUse<number>>> =>
  (await call(access, home, "GET", "/export/used" + afterQuery(after))).json<
    Keys.ExportedPage<Keys.ExportedUse<number>>
  >();

/**
 * A restore's rows as Repo sends them: its logins found as ids, and the rest as the backup had it, which
 * the keys object reads with care (keys-parse.ts).
 */
type Rows = readonly Readonly<Record<string, unknown>>[];

/** A restore's keys (program#364), on Repo's `keys-restore` claim. */
const restoreKeys = async (
  access: KeysAccess,
  home: Keys.Home,
  body: Omit<Keys.RestoreKeysBody, "keys"> & { readonly keys: Rows },
): Promise<Keys.RestoredAnswer> =>
  (
    await call(access, home, "POST", "/restore/keys", body)
  ).json<Keys.RestoredAnswer>();

const restoreUsers = async (
  access: KeysAccess,
  home: Keys.Home,
  body: Omit<Keys.RestoreUsersBody, "users"> & { readonly users: Rows },
): Promise<Keys.RestoredAnswer> =>
  (
    await call(access, home, "POST", "/restore/users", body)
  ).json<Keys.RestoredAnswer>();

const restoreUsed = async (
  access: KeysAccess,
  home: Keys.Home,
  body: { readonly used: Rows },
): Promise<Keys.RestoredAnswer> =>
  (
    await call(access, home, "POST", "/restore/used", body)
  ).json<Keys.RestoredAnswer>();

export type { KeysAccess as Access };
export {
  exportKeys,
  exportUsed,
  exportUsers,
  restoreKeys,
  restoreUsed,
  restoreUsers,
  answer,
  ask,
  asks,
  decline,
  told,
  change,
  endJob,
  forget,
  give,
  giveWorkflows,
  giveMirror,
  givenTo,
  held,
  list,
  mirrorKey,
  moved,
  remove,
  save,
  startJob,
  takeAway,
  takeWorkflows,
  takeMirror,
  use,
  used,
  view,
};
