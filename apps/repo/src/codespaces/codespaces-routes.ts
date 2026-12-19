// The codespaces aspect's routes, within the keys object of a level (codespaces.ts). Who may is decided
// before a call arrives: Repo for a repository's object (`r<id>`), on its own `codespaces` claim; auth for an
// account's (`a<id>`), on a `codespaces` claim for that account, which api carries. KeysDomain refuses a
// claim from the other one, and auth's for another account. A start's read takes api's `codespaces-start`,
// which api makes only from auth's answer about the agent the engine named.
import { principal, service, type Route } from "@githost/lib/route-table";

const MANAGE = [
  service(["repo"], "codespaces"),
  service(["auth"], "codespaces"),
  // auth's, for a person's own account: every secret there is "selected", as on GitHub.
  service(["auth"], "codespaces-user"),
];
const NAME = ":name";
/** Repo's export and restore of its own repository, for the administrator doing it (export/export-keys.ts). */
const EXPORT = service(["repo"], "keys-export");
const RESTORE = service(["repo"], "keys-restore");

const CODESPACES_ROUTES: readonly Route[] = [
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/public-key",
    accepts: MANAGE,
    subrequests: 0,
    summary:
      "GitHub's public-key: this level's libsodium key, made on first use. Codespaces.PublicKey.",
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets",
    accepts: MANAGE,
    subrequests: 0,
    summary:
      "A page of this level's secrets (?limit&offset), never a value: Codespaces.Secrets.",
  },
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/start",
    accepts: [
      service(["api"], "codespaces-start"),
      // An organization's Actions secrets (`o<id>`), for a job in StartQuery's repository: boxes under DATA_KEYS.
      service(["repo"], "actions-job"),
    ],
    subrequests: 0,
    summary:
      "What applies to a start in Codespaces.StartQuery's repository: Codespaces.StartAnswer, boxes sealed to the engine, none for a secret with a place.",
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets/" + NAME,
    accepts: MANAGE,
    subrequests: 0,
    summary: "One secret, never its value: Codespaces.SecretVal.",
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME,
    accepts: MANAGE,
    subrequests: 0,
    summary:
      "Codespaces.PutBody: its value sealed to the engine and kept, with visibility, selection and place. Codespaces.PutAnswer.",
  },
  {
    aspect: "codespaces",
    method: "DELETE",
    path: "/codespaces/secrets/" + NAME,
    accepts: MANAGE,
    subrequests: 0,
    summary: "Forget it, with its selection. 204; 404 when there's none.",
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets/" + NAME + "/repositories",
    accepts: MANAGE,
    subrequests: 0,
    summary:
      "An account-level secret's selected repositories (?limit&offset): Codespaces.Selected.",
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME + "/repositories",
    accepts: MANAGE,
    subrequests: 0,
    summary: "Exactly these repositories, {repoIds}. 204.",
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME + "/repositories/:repoId(\\d+)",
    accepts: MANAGE,
    subrequests: 0,
    summary: "Add one repository. 204.",
  },
  {
    aspect: "codespaces",
    method: "DELETE",
    path: "/codespaces/secrets/" + NAME + "/repositories/:repoId(\\d+)",
    accepts: MANAGE,
    subrequests: 0,
    summary: "Remove one repository. 204.",
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/export",
    accepts: [EXPORT],
    subrequests: 0,
    summary:
      "A repository's level only: a page of its secrets for its export, by name (?after= the last page's next), each box still sealed: Codespaces.ExportedSecrets. Rows: ≤ 40 R, 0 W.",
  },
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/restore",
    accepts: [RESTORE],
    subrequests: 0,
    summary:
      "A repository's level only, Codespaces.RestoreSecretsBody: a page of an export's secrets, each kept as sealed for the exported repository. Codespaces.RestoredSecrets; 409 secrets-here for a name this repository has set itself.",
  },
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/use",
    accepts: [service(["api"], "codespaces-start")],
    subrequests: 0,
    summary:
      "The key door's ask for one use of a held-back secret by one start, Codespaces.UseQuery: Codespaces.UseAnswer, its box and place while it still applies to that start and is still held back. Rows: ≤ 3 R (the secret, and one probe each of the repository and agent selections), 0 W.",
    rows: { read: 3, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/agents/:agentId(\\d+)",
    accepts: MANAGE,
    subrequests: 0,
    summary:
      "The secrets at this level the agent uses, whatever their repositories: Codespaces.AgentSecrets (access.md §5's sentence; never more than it has, at making). Rows: ≤ 101 R, 0 W.",
  },
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/agents/:agentId(\\d+)/select",
    accepts: [service(["auth"], "codespaces-user")],
    subrequests: 0,
    summary:
      "A person's own account only: give a newly made agent each named secret, {names} (a secret already for all their agents needs nothing). 204; 404 for a name that isn't there, giving none. Rows: ≤ 2 R and ≤ 4 W per name.",
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets/" + NAME + "/agents",
    accepts: [service(["auth"], "codespaces-user")],
    subrequests: 0,
    summary:
      "A person's own secret's selected agents (?limit&offset): Codespaces.SelectedAgents.",
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME + "/agents",
    accepts: [service(["auth"], "codespaces-user")],
    subrequests: 0,
    summary:
      "A person's own secret: exactly these agents, {agentIds}, and the secret for those selected. 204.",
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME + "/agents/:agentId(\\d+)",
    accepts: [service(["auth"], "codespaces-user")],
    subrequests: 0,
    summary: "A person's own secret: add one agent. 204.",
  },
  {
    aspect: "codespaces",
    method: "DELETE",
    path: "/codespaces/secrets/" + NAME + "/agents/:agentId(\\d+)",
    accepts: [service(["auth"], "codespaces-user")],
    subrequests: 0,
    summary: "A person's own secret: remove one agent. 204.",
  },
];

/** Repo's front for a repository's secrets (codespaces-repo-http.ts): can() (1), and the keys object (1). */
const REPO_CODESPACES_ROUTES: readonly Route[] = [
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/may-write",
    accepts: [service(["api"], "codespaces-start")],
    subrequests: 1,
    summary:
      "As an agent's container starts: may the claim's agent write here as it stands ({ownerId, chain}: can(contents:write) for it, its chain capping its role, 1)? {may}. Only then does its start get this repository's Codespaces secrets, and its organization's, as GitHub gives them only to those with write access.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/public-key",
    accepts: [principal],
    subrequests: 2,
    summary:
      "The repository's Codespaces public key (secrets:write): Codespaces.PublicKey.",
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets",
    accepts: [principal],
    subrequests: 2,
    summary:
      "A page of the repository's Codespaces secrets (secrets:write; ?limit&offset), never a value.",
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets/" + NAME,
    accepts: [principal],
    subrequests: 2,
    summary: "One secret (secrets:write), never its value.",
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME,
    accepts: [principal],
    subrequests: 2,
    summary:
      "Set one (codespaces-secrets:admin, a person who chose to): {encrypted_value, key_id} or {value}, and githost's `where`. Without the value, `where` may only narrow or hold back: 422 `value-needed`. Codespaces.PutAnswer; 201 when new.",
  },
  {
    aspect: "codespaces",
    method: "DELETE",
    path: "/codespaces/secrets/" + NAME,
    accepts: [principal],
    subrequests: 2,
    summary:
      "Forget one (codespaces-secrets:admin, a person who chose to). 204.",
  },
];

export { CODESPACES_ROUTES, REPO_CODESPACES_ROUTES };
