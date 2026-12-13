// Wait for a quieter machine before a gate or battery starts. Many agents share this machine, and
// when its load is high, gates slow each other and their timings mean nothing (the large push
// ranged 8–68 s with load alone). While the 1-minute load average is above GATE_MAX_LOAD
// (default 30), wait, re-checking every 15 s and saying so. GATE_NO_WAIT=1 skips the wait: for
// the landing-lock holder, and for suites a gate starts itself (their load is the gate's own).
// Node built-ins only.
import { loadavg } from "node:os";

export async function waitForLoad(
  say = (s: string): void => console.error(s),
): Promise<void> {
  if (process.env.GATE_NO_WAIT === "1") return;
  const max = Number(process.env.GATE_MAX_LOAD ?? 30);
  const t0 = Date.now();
  for (let load = loadavg()[0]; load > max; load = loadavg()[0]) {
    say(
      `load ${load.toFixed(0)} > ${max}: waiting (re-check in 15 s; GATE_NO_WAIT=1 skips)`,
    );
    await new Promise((r) => setTimeout(r, 15_000));
  }
  if (Date.now() - t0 > 1000)
    say(
      `load ${loadavg()[0].toFixed(0)} ≤ ${max} after ${Math.round((Date.now() - t0) / 1000)} s: starting`,
    );
}
