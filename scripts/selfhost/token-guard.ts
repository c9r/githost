// The deploy's guard on sign-in: a real token keeps answering `GET /api/v3/user` 200, through the
// public edge, after each Worker's upload and through the changeover after the last; if it stops, the
// deploy puts every Worker it uploaded back on the version it served before, by itself.
//
// Why: on 2026-12-17 the d7b01266f deploy made every Account object answer 404 (it read a column its
// own migration hadn't added yet), so every token, the owner's, devices' and agents', read as
// bad_credentials from 04:31 until a person rolled gh-auth back at 04:38. The end check saw it, but
// it retries for ten minutes and never rolls back. Durable Objects keep their earlier code for up to
// five minutes after an upload (Cloudflare's deferred code updates), so a fault that only the new
// objects have shows late: the guard keeps asking through that window, not only once per upload.
//
// The token is the deploying agent's own (live-check.ts gitToken), held in memory for the requests
// only: never printed, logged or written.

import type { Checked } from "./live-check.ts";

/** How long the guard keeps asking after the last upload: the objects' five minutes and a margin. */
export const CHANGEOVER_MS = 6 * 60_000;

/** How often it asks while it watches. */
export const GUARD_EVERY_MS = 15_000;

/** Failures in a row that roll the deploy back: one is a blip, two in 15 s aren't. */
export const GUARD_FAILURES = 2;

/** One ask: `GET https://<host>/api/v3/user` with the token, which must answer 200 and a login. */
export async function checkUser(host: string, token: string): Promise<Checked> {
  const name = "GET /api/v3/user";
  let r: Response;
  try {
    r = await fetch(`https://${host}/api/v3/user`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": "githost-selfhost-guard",
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return { name, ok: false, detail: `no answer: ${String(error)}` };
  }
  const body = await r.text();
  if (r.status !== 200)
    return {
      name,
      ok: false,
      detail: `HTTP ${r.status}: ${body.slice(0, 200)}`,
    };
  let login: unknown;
  try {
    const parsed: unknown = JSON.parse(body);
    login =
      typeof parsed === "object" && parsed !== null && "login" in parsed
        ? parsed.login
        : undefined;
  } catch {
    return { name, ok: false, detail: `200, not JSON: ${body.slice(0, 200)}` };
  }
  if (typeof login !== "string" || login === "")
    return { name, ok: false, detail: "200 without a login" };
  return { name, ok: true, detail: `200 as ${login}` };
}

export interface GuardPorts {
  readonly probe: () => Promise<Checked>;
  readonly say: (line: string) => void;
  readonly now?: (() => number) | undefined;
  readonly wait?: ((ms: number) => Promise<void>) | undefined;
}

/**
 * Asks until `forMs` has passed (at least once), and answers the failing check once
 * GUARD_FAILURES asks in a row have failed, or undefined when sign-in held. With `forMs` 0 it asks
 * once, and again after `everyMs` only if that failed.
 */
export async function guardSignIn(
  ports: GuardPorts,
  options: { readonly forMs: number; readonly everyMs: number },
): Promise<Checked | undefined> {
  const now = ports.now ?? Date.now;
  const wait =
    ports.wait ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const end = now() + options.forMs;
  let inARow = 0;
  for (;;) {
    const c = await ports.probe();
    if (c.ok) {
      inARow = 0;
      if (now() >= end) return undefined;
    } else {
      inARow += 1;
      ports.say(
        `  sign-in failed (${inARow} in a row): ${c.name}, ${c.detail}`,
      );
      if (inARow >= GUARD_FAILURES) return c;
    }
    await wait(options.everyMs);
  }
}

/** A Worker and the version it served before this deploy, or undefined when it wasn't live. */
export interface Before {
  readonly worker: string;
  readonly version: string | undefined;
}

/** The arguments that put `worker` back wholly on `version`, its objects at once. */
export function rollbackArgs(worker: string, version: string): string[] {
  return [
    "workers",
    "deployments",
    "create",
    "--worker",
    worker,
    "--strategy",
    "percentage",
    "--versions",
    JSON.stringify([{ version_id: version, percentage: 100 }]),
    // Back at once: the earlier code is the one known to work, and waiting five minutes for active
    // objects to adopt it is five more minutes of the outage.
    "--durable-objects-code-update-mode",
    "immediate",
    // Our own deploy, so a secret it changed doesn't make the way back refused.
    "--bypass-deployment-checks",
  ];
}

/**
 * Puts each uploaded Worker back on its earlier version, the last uploaded first. Answers the lines
 * to report: what went back, and what couldn't.
 */
export async function rollBack(
  uploaded: readonly Before[],
  run: (
    args: string[],
  ) => Promise<{ readonly code: number | null; readonly said: string }>,
): Promise<string[]> {
  const lines: string[] = [];
  for (const b of [...uploaded].reverse()) {
    if (b.version === undefined) {
      lines.push(
        `${b.worker}: wasn't live before this deploy, so left as it is`,
      );
      continue;
    }
    const r = await run(rollbackArgs(b.worker, b.version));
    lines.push(
      r.code === 0
        ? `${b.worker}: back on ${b.version}`
        : `${b.worker}: NOT rolled back (${r.said.trim().split("\n").at(-1) ?? "refused"}); do it by hand: cf ${rollbackArgs(b.worker, b.version).join(" ")}`,
    );
  }
  return lines;
}
