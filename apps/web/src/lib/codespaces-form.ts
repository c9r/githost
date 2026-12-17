// The Codespaces secrets pages' form: what was typed (never the value), what's wrong with it by field, and
// the POST that saves or deletes. The three levels' pages share it (components/codespaces/Secrets.astro).
// A refused value isn't sent back: the form asks for it again, and says so.
import { HttpError } from "@githost/lib/http-error";
import type * as KeyPlace from "@githost/lib/key-place";
import type * as Codespaces from "@githost/repo/codespaces";
import {
  listSecrets,
  putSecret,
  removeSecret,
  reposNamed,
  selectedRepos,
  SUBSCRIPTION_NAMES,
  type Level,
  type Secret,
  type SecretChange,
} from "./codespaces";
import { formText } from "./form";
import {
  EMPTY_KEY,
  readTyped,
  readWhere,
  typedOf,
  type KeyProblems,
  type KeyTyped,
} from "./keys-form";
import type { Services } from "./services/request";

/** A form's fields as typed, with the value left out. */
export interface SecretTyped {
  /** The secret being changed; undefined: a new one. */
  readonly was: string | undefined;
  readonly name: string;
  readonly visibility: Codespaces.Visibility;
  /** Repositories, one to a line (account levels). */
  readonly repos: string;
  /** Whether it may go only to certain addresses, and which. */
  readonly limited: boolean;
  readonly where: KeyTyped;
}

/** What's wrong, by field; `form` for what belongs to no one field. */
export type SecretProblems = KeyProblems & {
  value?: string;
  repos?: string;
  form?: string;
};

export interface SecretForm {
  readonly typed: SecretTyped;
  readonly problems: SecretProblems;
  /** How many repositories it's for when there are more than the form names (account levels). */
  readonly more: number;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What a new secret's form starts with. */
export const newForm = (level: Level): SecretForm => ({
  typed: {
    was: undefined,
    name: "",
    visibility:
      level.kind === "organization"
        ? "private"
        : level.kind === "user"
          ? "selected"
          : "all",
    repos: "",
    limited: false,
    where: EMPTY_KEY,
  },
  problems: {},
  more: 0,
});

/** The form to change `secret`: what it has now, with its repositories named (2 or 3 calls at an account's level). */
export async function changeForm(
  s: Services,
  level: Level,
  secret: Secret,
): Promise<SecretForm> {
  const repos =
    level.kind === "user" ||
    (level.kind === "organization" && secret.visibility === "selected")
      ? await selectedRepos(s, level, secret.name)
      : undefined;
  return {
    typed: {
      was: secret.name,
      name: secret.name,
      visibility: secret.visibility,
      repos: repos?.names.join("\n") ?? "",
      limited: secret.place !== undefined,
      where: secret.place === undefined ? EMPTY_KEY : typedOf(secret.place),
    },
    problems: {},
    more:
      repos === undefined
        ? 0
        : Math.max(0, repos.totalCount - repos.names.length),
  };
}

/** What a POST came to: back to the list, with what happened; or the form again, with why. */
export type SecretPosted =
  | { readonly redirect: string }
  | { readonly form: SecretForm; readonly status: number }
  | { readonly failed: string };

const sentence = (m: string): string => {
  const t = m.replace(/\.$/, "");
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}.`;
};

/** A level's words for whom it reaches, for a refusal of who may. */
const notYours = (level: Level): string =>
  level.kind === "user"
    ? "Only you can change your secrets, signed in yourself: not an agent, nor a token."
    : level.kind === "organization"
      ? `Only ${level.login}’s owners can change its secrets.`
      : `Only people who can manage ${level.name}’s secrets can change them, signed in themselves.`;

/** The save and delete actions. `held`: the level's secrets as listed, to tell a new name from a change. */
export async function secretsPost(
  s: Services,
  level: Level,
  here: string,
  posted: FormData,
  held: readonly Secret[],
): Promise<SecretPosted> {
  const action = formText(posted, "action");
  const was = formText(posted, "was").trim();
  if (action === "delete") {
    try {
      await removeSecret(s, level, was);
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      return {
        failed: e.status === 403 ? notYours(level) : sentence(e.message),
      };
    }
    return {
      redirect: `${here}?${new URLSearchParams({ done: `${was} is deleted. Agents that start from now on don’t get it.` })}`,
    };
  }
  const name = (was === "" ? formText(posted, "name") : was)
    .trim()
    .toUpperCase();
  const visibilityText = formText(posted, "visibility");
  const visibility: Codespaces.Visibility =
    visibilityText === "all" ||
    visibilityText === "private" ||
    visibilityText === "selected"
      ? visibilityText
      : "all";
  const typed: SecretTyped = {
    was: was === "" ? undefined : was,
    name,
    visibility,
    repos: formText(posted, "repos").trim(),
    limited: formText(posted, "limited") === "1",
    where: readTyped(posted),
  };
  // A form sends a textarea's line breaks as CRLF; a key or a file is meant with LF.
  const value = formText(posted, "value").replace(/\r\n/g, "\n");
  const problems: SecretProblems = {};
  if (typed.was === undefined) {
    if (!NAME.test(name))
      problems.name =
        "Use letters, digits and underscores, and don’t start with a digit.";
    else if (name.startsWith("GITHUB_"))
      problems.name = "Names that start with GITHUB_ are GitHub’s.";
    else if (held.some((x) => x.name === name))
      problems.name = `${name} is here already. Update it to change its value.`;
    else if (SUBSCRIPTION_NAMES.includes(name) && level.kind !== "user")
      problems.name = `${name} holds a Claude subscriber’s sign-in, so it’s kept only at a person’s own account, in your settings.`;
    if (value === "") problems.value = "Give it a value.";
  }
  let place: KeyPlace.Place | null | undefined;
  if (typed.limited) {
    const where = readWhere(typed.where);
    if ("problems" in where) Object.assign(problems, where.problems);
    else place = where.place;
  } else place = typed.was === undefined ? undefined : null;
  let selected: readonly number[] | undefined;
  const lines = typed.repos
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  // A person's secret is only for the repositories named (none: no machine gets it); an organization's says which.
  const choosing = level.kind === "user" || visibility === "selected";
  if (
    level.kind !== "repository" &&
    choosing &&
    Object.keys(problems).length === 0
  ) {
    if (level.kind === "organization" && lines.length === 0)
      problems.repos =
        "Name at least one repository, or choose another option.";
    else {
      const named = await reposNamed(s, level, lines);
      if ("missing" in named)
        problems.repos = `${named.missing.join(", ")} ${named.missing.length === 1 ? "isn’t a repository" : "aren’t repositories"} ${level.kind === "organization" ? `of ${level.login}` : "here"}. Give each as owner/name.`;
      else selected = named.ids;
    }
  }
  // A value typed isn't sent back with the form, so it's asked for again beside its field.
  const again = (status: number) => {
    if (value !== "" && problems.value === undefined)
      problems.value =
        "Give the value again: githost doesn’t send a secret back.";
    return { form: { typed, problems, more: 0 }, status };
  };
  if (Object.keys(problems).length > 0) return again(422);
  const change: SecretChange = {
    ...(value === "" ? {} : { value }),
    ...(place === undefined ? {} : { place }),
    ...(level.kind === "organization"
      ? { visibility }
      : level.kind === "user"
        ? { visibility: "selected" as const }
        : {}),
    ...(selected === undefined ? {} : { selected }),
  };
  try {
    await putSecret(s, level, name, change);
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    problems.form = e.status === 403 ? notYours(level) : sentence(e.message);
    return again(e.status);
  }
  return {
    redirect: `${here}?${new URLSearchParams({ done: `${name} is saved. Agents get it from their next start.` })}`,
  };
}

/** The list, and a secret by name for its form (the list's one call answers both). */
export async function secretsOf(
  s: Services,
  level: Level,
): Promise<readonly Secret[]> {
  return (await listSecrets(s, level)).secrets;
}
