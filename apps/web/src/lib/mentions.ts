// Whom the texts of one write mention together, before anyone is looked up: a review is told once for
// its summary and every line comment in it. Pure, so the tests share it.
import { candidates } from "@githost/rest/bodies";

export interface Named {
  /** People and agents, by login, to find in the directory. */
  readonly logins: readonly string[];
  /** The repository owner's teams, by slug: Repo finds their members. */
  readonly teams: readonly string[];
}

/** The logins and teams `texts` name in repository `full`, each once. */
export function namedIn(
  full: string,
  texts: readonly (string | undefined)[],
): Named {
  const found = texts.map((t) => candidates(t ?? "", full));
  return {
    logins: [...new Set(found.flatMap((c) => c.logins))],
    teams: [...new Set(found.flatMap((c) => c.teams))],
  };
}
