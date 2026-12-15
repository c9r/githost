// The Workers' uploads, one after another. They're one system, so a deploy that stops partway
// leaves an instance on two versions: what can be tried again is, and what can't says exactly where
// things stand.
import { errorCodes, said, type CfResult, type Deploy } from "./cf.ts";

/**
 * Did Cloudflare refuse the sign-in? `cf` renews its sign-in (an hour long) as a command starts,
 * and one that lapses while that command uploads is refused: code 10000, a 401. The next command
 * renews it.
 */
export function isSignInRefused(r: CfResult): boolean {
  return (
    r.code !== 0 &&
    (errorCodes(r).includes(10000) || /\b401 Unauthorized\b/.test(said(r)))
  );
}

export interface DeployPorts {
  deploy(d: Deploy): Promise<CfResult>;
  say(line: string): void;
  /** Keep one deploy's whole output; answers where. */
  keep(worker: string, r: CfResult): string;
}

/** Deploy each in turn. Null when all are up; otherwise what to tell the operator. */
export async function deployInOrder(
  deploys: readonly Deploy[],
  ports: DeployPorts,
): Promise<string | null> {
  for (const [i, d] of deploys.entries()) {
    ports.say(`  cf deploy ${d.worker}`);
    let r = await ports.deploy(d);
    let log = ports.keep(d.worker, r);
    if (isSignInRefused(r)) {
      ports.say(
        `  ${d.worker}: the sign-in was refused; once more with it renewed`,
      );
      r = await ports.deploy(d);
      log = ports.keep(d.worker, r);
    }
    if (r.code !== 0) {
      const names = (from: number, to?: number): string => {
        const some = deploys.slice(from, to).map((x) => x.worker);
        return some.length > 0 ? some.join(", ") : "none";
      };
      return [
        `cf deploy ${d.worker} failed; its log: ${log}`,
        said(r),
        "",
        `On this version: ${names(0, i)}.`,
        `Not confirmed: ${d.worker}. Still as before: ${names(i + 1)}.`,
        "The databases already have this version's tables, under the Workers still as before too.",
        isSignInRefused(r)
          ? "Run the same command again to finish: every Worker is deployed again, and what is already up goes up again unchanged."
          : "Fix what's reported above first: the same upload would be refused again. Then run the same command, which deploys every Worker again.",
      ].join("\n");
    }
  }
  return null;
}
