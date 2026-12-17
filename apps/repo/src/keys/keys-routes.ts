// The keys Domain's routes, within its object `r<repoId>`, and Repo's at `/keys`, which decide who may and
// pass the call on.
import { principal, service, type Route } from "@githost/lib/route-table";

const MANAGE = service(["repo"], "keys");
/** Repo's export, for the administrator taking it (export-ops.ts): the only reads that carry boxes out. */
const EXPORT = service(["repo"], "keys-export");
/** Repo's restore, for the administrator restoring (restore-ops.ts): the only writes of `sealed_as`. */
const RESTORE = service(["repo"], "keys-restore");

const KEYS_ROUTES: readonly Route[] = [
  {
    aspect: "keys",
    method: "POST",
    path: "/asks",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "The agent the claim is for asks for a key: Keys.AskBody and whose the repository is. 201 Keys.Asked; asked again, it replaces the last. 409 has-it, 422 asks-full.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/asks",
    accepts: [MANAGE],
    subrequests: 0,
    summary: "What agents have asked for, oldest first: Keys.AsksAnswer.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/asks/:id(\\d+)",
    accepts: [MANAGE],
    subrequests: 2,
    summary:
      "Answer an ask (Keys.AnswerBody): the key saved, with value, and the agent given it in one write, or the one saved already given. The payer's Tenant (1) and the agent's home (1). Keys.Answered.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/asks/:id(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    summary: "Decline an ask: the ask as it stood, Keys.Ask, for Repo to tell.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/asks/:id(\\d+)/told",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "Who Repo told of an ask, [{id, login, chain}] (at most Keys.MAX_TOLD), so its answer settles their lines. 204.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/:number(\\d+)/uses",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "The record of use, latest first, a page of Keys.USED_PAGE (?after= from the last page): Keys.UsedAnswer.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/owner",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "At a transfer: Keys.Owner. Every use given before it ends; an older one than was heard is a no-op. 204.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/",
    accepts: [MANAGE],
    subrequests: 0,
    summary: "At the repository's purge: everything here, for good. 204.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "Every key here, with the first few who may use each: Keys.Answer. Never a key.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/keys",
    accepts: [MANAGE],
    subrequests: 0,
    summary: "Save a key and where it may go: Keys.SaveBody, 201 Keys.View.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/:number(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    summary: "One key: Keys.View.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)",
    accepts: [MANAGE],
    subrequests: 1,
    summary:
      "Another value, another place, or what it's for: Keys.ChangeBody. 409 key-changed when it isn't at the version named; 422 key-needed when it would go further without the key. An agent's key, changed by other than its saver or a person who administers the repository: its saver's home says whether they're above it (1), 403 not-above; a person's key by an agent, 403 sign-in-needed.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    summary: "Forget the key and everyone's use of it. 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/workflows",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "Let the repository's workflows use the key: a trusted plan's CI job, from its next start. Keys.WorkflowsBody; Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/workflows",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "Take it away from workflows: a running job's next use fails, and no job starts with it. 204; 404 when it wasn't given.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/mirror",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "Let the repository's mirror push with the key, through the engine's key door: Keys.MirrorBody (the write alone; who gives it is its actor). Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/mirror",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "Take it away from the mirror: its next use fails, and no push starts with it. 204; 404 when it wasn't given.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/mirror/:name",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "For Repo's mirror: this repository's key :name as a stand-in takes it, and who gave it to the mirror: Keys.MirrorKeyAnswer, both null unless it's given to the mirror now. Never a key.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/users/:agentId(\\d+)",
    accepts: [MANAGE],
    subrequests: 3,
    summary:
      "Let an agent use the key: Keys.GiveBody. 422 agent-stopped, agent-ended or agent-no-access when the Tenant (1) says it couldn't; for an agent's key, 403 not-saver from any other giver, unless its saver has retired and the giver may change it (the saver's home, 1), and 422 not-below when an agent gives it to one whose chain, by the Tenant, doesn't include the giver. Its home notes the repository first (1).",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/users/:agentId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    summary: "Take the use away: the next one fails. 204.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/agents/:agentId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "What one agent was given here and hasn't run out: Keys.Given[], at most one a key. Not whether it may use them now. For its home's list of all it has.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/held",
    accepts: [service(["engine"], "key")],
    subrequests: 1,
    summary:
      "The keys this agent may use now, for its container's stand-ins: Keys.HeldAnswer. Asks the Tenant (1); a key an agent saved only while this one is below it.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/use",
    // The engine names the agent from how it started the container, never from what the container says.
    accepts: [
      service(["engine"], "key"),
      service(["engine"], "job-key"),
      service(["engine"], "mirror-key"),
    ],
    subrequests: 1,
    summary:
      "May each of these requests of an agent's (at most 32) carry its key now: Keys.UseBody to Keys.UseAnswer, in order. Asks the Tenant once (1), whose chain for the agent must include the saver of a key an agent saved. On the engine's job-key claim, a CI job's: Keys.JobUseBody, judged by the job's row here, with no call. On its mirror-key claim, the repository's mirror's: Keys.MirrorUseBody, only this repository's keys given to the mirror, with no call.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/jobs/:jobId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "As Repo's ci/pump starts a trusted plan's job: Keys.JobBody. Keys.JobAnswer: the keys given to workflows that its workflow names, less any a workflow secret of that name shadows (named in `shadowed`), at most 32. The job may use them until endsAt or DELETE. Repeating it is the same.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/jobs/:jobId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    summary:
      "The job is over or stopped: its next use fails. 204, also when there was no such job.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/export/keys",
    accepts: [EXPORT],
    subrequests: 0,
    summary:
      "A repository's export (program#364): every key by number, its box still sealed, with its giving to workflows: Keys.ExportedKeys, accounts by id.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/export/users",
    accepts: [EXPORT],
    subrequests: 0,
    summary:
      "A page of the givings to agents, of Keys.EXPORT_PAGE (?after= the last page's next): Keys.ExportedPage of Keys.ExportedUser, accounts by id.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/export/used",
    accepts: [EXPORT],
    subrequests: 0,
    summary:
      "A page of the record of use, of Keys.EXPORT_PAGE (?after= the last page's next): Keys.ExportedPage of Keys.ExportedUse.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/restore/keys",
    accepts: [RESTORE],
    subrequests: 0,
    summary:
      "Keys.RestoreKeysBody: an export's keys, each sealed_as `r<source>.<number>`, audited as restored by the administrator. Keys.RestoredAnswer; 409 keys-here when this repository has keys saved of its own.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/restore/users",
    accepts: [RESTORE],
    subrequests: 0,
    summary:
      "Keys.RestoreUsersBody: givings of keys restored here; any other's skipped. Keys.RestoredAnswer.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/restore/used",
    accepts: [RESTORE],
    subrequests: 0,
    summary:
      "Keys.RestoreUsedBody: the record of use of keys restored here; any other's skipped. Keys.RestoredAnswer.",
  },
];

/** Repo's own, for people: `can()` (at most 1), then the keys object (1). */
const REPO_KEYS_ROUTES: readonly Route[] = [
  {
    aspect: "keys",
    method: "POST",
    path: "/keys/asks",
    accepts: [principal],
    subrequests: 9,
    summary:
      "An agent with a role here asks for a key it lacks: {name, where, why}. 201 the ask, with `reached`: the logins of those told (key-asks.md). can() (1), the keys object (1), the directory (1), canNow for at most 3 people (3), a delivery to at most 2 (2), and who was told kept (1).",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/asks",
    accepts: [principal],
    subrequests: 2,
    summary: "What agents have asked for (secrets:write): Keys.AsksAnswer.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/asks/:id(\\d+)",
    accepts: [principal],
    subrequests: 6,
    summary:
      "Answer an ask (secrets:write, a person who chose to): {value?, where?, until?}. Keys.View. can() (1), the keys object (1), the owner's login (1), the agent told (1), and each person told settled (2).",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/asks/:id(\\d+)",
    accepts: [principal],
    subrequests: 6,
    summary:
      "Decline an ask (secrets:write). 204. can() (1), the keys object (1), the owner's login (1), the agent told (1), and each person told settled (2).",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys",
    accepts: [principal],
    subrequests: 2,
    summary: "The repository's keys (secrets:write): Keys.Answer.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/keys",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Save a key (secrets:write, a person who chose to, or an agent on its own token: keys-http.ts): {name, about?, value, where, sure?}. 201 Keys.View; nobody may use it yet.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/:number(\\d+)",
    accepts: [principal],
    subrequests: 2,
    summary: "One key (secrets:write): Keys.View.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Change a key or where it may go (secrets:write, a person who chose to; for an agent's key, its saver, those above it, or a person who administers the repository): {version, about?, value?, where?, sure?}.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)",
    accepts: [principal],
    subrequests: 2,
    summary: "Remove a key (secrets:write). 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/workflows",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Let the repository's workflows use a key (secrets:write, a person who chose to): {until?}. Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/workflows",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Take a key away from the repository's workflows (secrets:write). 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/mirror",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Let the repository's mirror push with a key (secrets:write, a person who chose to): {}. Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/mirror",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Take a key away from the repository's mirror (secrets:write). 204; 404 when it wasn't given.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/users/:agentId(\\d+)",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Let an agent use a key (secrets:write, a person who chose to; for an agent's key, the agent that saved it, to an agent below it, or once it has retired whoever may change it): {ownerId, until?}.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/users/:agentId(\\d+)",
    accepts: [principal],
    subrequests: 2,
    summary: "Take an agent's use of a key away (secrets:write). 204.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/:number(\\d+)/uses",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Who used a key and when (secrets:write): Keys.UsedAnswer, latest first; ?after= for the next page.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/named/:name/uses",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Who used a key and when, by its name (secrets:write): Keys.UsedAnswer.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/named/:name",
    accepts: [principal],
    subrequests: 3,
    summary: "One key by its name (secrets:write): Keys.View.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/named/:name",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Save a key by its name, or change the one of that name (secrets:write, a person who chose to, or an agent on its own token: keys-http.ts): {value, or encrypted_value and key_id sealed to the repository's public key; where (a new key's place, or another); about?; sure?}. 201 Keys.View when new, else 200. A value that doesn't open is 422, and never kept.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/named/:name",
    accepts: [principal],
    subrequests: 3,
    summary: "Remove a key by its name (secrets:write). 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/named/:name/workflows",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Let the repository's workflows use a key, by its name (secrets:write, a person who chose to): {until?}. Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/named/:name/workflows",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Take a key away from the repository's workflows, by its name (secrets:write). 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/named/:name/mirror",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Let the repository's mirror push with a key, by its name (secrets:write, a person who chose to): {}. Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/named/:name/mirror",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Take a key away from the repository's mirror, by its name (secrets:write). 204; 404 when it wasn't given.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/named/:name/users/:agentId(\\d+)",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Let an agent use a key, by its name (secrets:write, a person who chose to; for an agent's key, the agent that saved it, to an agent below it, or once it has retired whoever may change it): {ownerId, until?}. Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/named/:name/users/:agentId(\\d+)",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Take an agent's use of a key away, by its name (secrets:write). 204.",
  },
];

export { KEYS_ROUTES, REPO_KEYS_ROUTES };
