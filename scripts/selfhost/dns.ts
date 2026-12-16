// The hostnames an instance takes, before its first deploy: `cf deploy` gives a Worker its custom
// domain by replacing whatever DNS record the name has, without asking. On an operator's own zone
// that could be their website.

export interface DnsRecord {
  readonly name: string;
  readonly type: string;
  readonly content?: string | undefined;
}

/** The types that answer a web request, which a custom domain replaces. MX, TXT and the rest stay. */
const SERVING = new Set(["A", "AAAA", "CNAME"]);

/** What already answers at `hosts`, one line each; empty when they're free. */
export async function takenHosts(
  hosts: readonly string[],
  records: (name: string) => Promise<readonly DnsRecord[]>,
): Promise<string[]> {
  const taken: string[] = [];
  for (const host of hosts)
    for (const r of await records(host))
      if (r.name === host && SERVING.has(r.type))
        taken.push(`${r.name} ${r.type} ${r.content ?? ""}`.trim());
  return taken;
}
