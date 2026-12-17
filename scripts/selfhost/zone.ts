// Which of the zones a sign-in reaches holds a hostname: the longest whose name ends it, so
// git.example.co.uk is in example.co.uk, and code.team.example.com in team.example.com where
// that's a zone of its own.

export interface Zone {
  readonly id: string;
  readonly name: string;
  readonly account: { readonly id: string };
}

/** Every zone name `host` could be in, longest first: itself and each parent of two labels or more. */
export function zoneNames(host: string): string[] {
  const labels = host.split(".");
  return labels.slice(0, -1).map((_, i) => labels.slice(i).join("."));
}

/** The zone holding `host`: the first of its possible names that `find` has. */
export async function zoneOf(
  host: string,
  find: (name: string) => Promise<readonly Zone[]>,
): Promise<Zone | undefined> {
  for (const name of zoneNames(host)) {
    const zone = (await find(name)).find((z) => z.name === name);
    if (zone !== undefined) return zone;
  }
  return undefined;
}
