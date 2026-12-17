// The codespaces aspect's routes, within the keys object of a level (codespaces.ts). Who may is decided
// before a call arrives: Repo for a repository's object (`r<id>`), on its own `codespaces` claim; auth for an
// account's (`a<id>`), on a `codespaces` claim for that account, which api carries. KeysDomain refuses a
// claim from the other one, and auth's for another account. A start's read takes api's `codespaces-start`,
// which api makes only from auth's answer about the agent the engine named.
import { service, type Route } from "@githost/lib/route-table";

const MANAGE = [
  service(["repo"], "codespaces"),
  service(["auth"], "codespaces"),
];
const NAME = ":name([A-Za-z_][A-Za-z0-9_]{0,254})";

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
    accepts: [service(["api"], "codespaces-start")],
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
];

export { CODESPACES_ROUTES };
