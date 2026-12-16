// One `pnpm selfhost` at a time in a checkout. Each builds the Workers for its own instance into the
// same folders, and a deploy uploads what's there: a second run, even a --plan, would put one
// instance's Workers up under the other's deploy.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Is that process still there? One we may not signal is. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Take the checkout until this process exits. Null when it's ours, or who has it: `what` as the
 * other run gave it. A lock whose process is gone is taken over.
 */
export function takeCheckout(file: string, what: string): string | null {
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++)
    try {
      writeFileSync(file, `${String(process.pid)} ${what}`, { flag: "wx" });
      process.on("exit", () => rmSync(file, { force: true }));
      return null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const [pid = "", ...other] = readFileSync(file, "utf8").split(" ");
      if (running(Number(pid))) return other.join(" ");
      rmSync(file, { force: true });
    }
  return "another run";
}
