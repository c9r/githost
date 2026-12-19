// The Workers' uploads, one after another. They're one system, so a deploy that stops partway
// leaves an instance on two versions: what can be tried again is, and what can't says exactly where
// things stand.
import { errorCodes, said, type CfResult, type Deploy } from "./cf.ts";
import type { Checked } from "./live-check.ts";
import { afterPartial, rolledBackWhy, type RolledBack } from "./token-guard.ts";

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
  /**
   * After each upload: the failing check if sign-in stopped working (token-guard.ts), undefined
   * if it held. Left out, nothing is asked.
   */
  guard?: ((d: Deploy) => Promise<Checked | undefined>) | undefined;
  /** Put these back on the versions they served before, the last first; answers what happened. */
  rollBack?: ((uploaded: readonly Deploy[]) => Promise<RolledBack>) | undefined;
}

/** Where a deploy that didn't finish left the instance. */
export interface Stopped {
  /** What to tell the operator. */
  message: string;
  /** The guard put what had gone up back (true), or the deploy stopped partway, on two versions. */
  rolledBack: boolean;
  /** One sentence on why, for the instance's deploy record. */
  why: string;
}

/** Deploy each in turn. Undefined when all are up; otherwise where things were left. */
export async function deployInOrder(
  deploys: readonly Deploy[],
  ports: DeployPorts,
): Promise<Stopped | undefined> {
  const names = (from: number, to?: number): string => {
    const some = deploys.slice(from, to).map((x) => x.worker);
    return some.length > 0 ? some.join(", ") : "none";
  };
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
      const message = [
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
      return {
        message,
        rolledBack: false,
        why: `Stopped partway: ${d.worker}'s upload failed, so ${names(0, i)} ${i === 1 ? "is" : "are"} on the new version and ${names(i + 1)} on the old.`,
      };
    }
    const failing = await ports.guard?.(d);
    // Said when it holds too, so a guard that ran reads differently from one that didn't.
    if (ports.guard !== undefined && failing === undefined)
      ports.say(`  ${d.worker}: sign-in held after its upload`);
    if (failing !== undefined) {
      const uploaded = deploys.slice(0, i + 1);
      const back =
        ports.rollBack !== undefined
          ? await ports.rollBack(uploaded)
          : {
              lines: ["nothing rolled back: this deploy has no way back"],
              wentBack: [],
              stayed: uploaded.map((u) => u.worker),
            };
      const after = await afterPartial(back, async () => ports.guard?.(d));
      const message = [
        `sign-in stopped working after ${d.worker}'s upload: ${failing.name}, ${failing.detail}`,
        "Rolling back, the last uploaded first:",
        ...back.lines.map((l) => `  ${l}`),
        ...(after === undefined ? [] : [after]),
        `Never uploaded: ${names(i + 1)}.`,
        ...(back.wentBack.length === 0
          ? []
          : [
              "Tell whoever answers for this instance now: code that went back may show what newer code keeps private, and may store again what newer migrations cleared.",
            ]),
        "Find why this commit refuses tokens before deploying it again.",
      ].join("\n");
      return {
        message,
        rolledBack: ports.rollBack !== undefined,
        why: rolledBackWhy(
          `Sign-in stopped working after ${d.worker}'s upload (${failing.name}, ${failing.detail})`,
          back,
        ),
      };
    }
  }
  return undefined;
}
