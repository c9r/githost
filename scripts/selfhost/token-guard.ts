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

import { execFile } from "node:child_process";
import { callTool, type Checked } from "./live-check.ts";

/** How long the guard keeps asking after the last upload: the objects' five minutes and a margin. */
export const CHANGEOVER_MS = 6 * 60_000;

/** How often it asks while it watches. */
export const GUARD_EVERY_MS = 15_000;

/** Failures in a row that roll the deploy back: one is a blip, two in 15 s aren't. */
export const GUARD_FAILURES = 2;

/**
 * Asks in a row that say nothing about sign-in (a spent request limit) before the guard stops waiting for a
 * real answer: two minutes at its pace. It then says so, loudly, and doesn't roll back.
 */
export const GUARD_UNSURE = 8;

/**
 * Whether a failed ask says nothing about sign-in: the instance limited the requests (429). Every account
 * answering that isn't every token refused, and rolling back for it would put a healthy deploy back. What
 * December 17's fault answered, 404 to every token, is still a failure.
 */
export const unsure = (c: Checked): boolean =>
  !c.ok && (c.alone === true || /^HTTP 429\b/.test(c.detail));

/**
 * The deploying agent's ask, with a second account as witness. One account in trouble (suspended, its token
 * revoked, its object faulty) answers just as December 17's fault did, when every account answered 404. So when the
 * deploying account fails, the witness is asked: if it signs in, the failure is that account's alone and counts
 * neither way; if it fails too, it's everyone's. Without a witness, the deploying account's failure is taken for
 * everyone's.
 */
export function witnessed(
  ask: () => Promise<Checked>,
  witness: (() => Promise<Checked>) | undefined,
): () => Promise<Checked> {
  return async () => {
    const c = await ask();
    if (c.ok || unsure(c) || witness === undefined) return c;
    const w = await witness();
    return w.ok
      ? {
          ...c,
          alone: true,
          detail: `${c.detail}; the witness account signs in, so it's this account alone`,
        }
      : c;
  };
}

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
  // The login is said, so whoever deploys sees whose sign-in guards it.
  return { name, ok: true, detail: `200, signed in as ${login}` };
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
 * once, and again after `everyMs` only if that failed. An ask that's `unsure` counts neither way: it asks
 * again, until GUARD_UNSURE of them in a row, when it gives up saying so and answers undefined.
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
  let unsureInARow = 0;
  for (;;) {
    const c = await ports.probe();
    if (unsure(c)) {
      unsureInARow += 1;
      ports.say(
        `  sign-in can't be told (${unsureInARow} in a row): ${c.name}, ${c.detail}`,
      );
      if (unsureInARow >= GUARD_UNSURE) {
        ports.say(
          "  !! the instance kept limiting the guard's requests: sign-in is UNCHECKED, and nothing rolls back for it. Sign in yourself now.",
        );
        return undefined;
      }
      await wait(options.everyMs);
      continue;
    }
    unsureInARow = 0;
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
 * How to put `uploaded` back by hand: the commands, the last uploaded first, and the Workers no command
 * covers, since they have no one earlier version (they served two, or weren't live).
 */
export function wayBack(uploaded: readonly Before[]): {
  readonly goBack: readonly (readonly string[])[];
  readonly leftOut: readonly string[];
} {
  const goBack: string[][] = [];
  const leftOut: string[] = [];
  for (const b of [...uploaded].reverse())
    if (b.version === undefined) leftOut.push(b.worker);
    else goBack.push(rollbackArgs(b.worker, b.version));
  return { goBack, leftOut };
}

/** What a rollback did: a line to report for each Worker, and which went back and which didn't. */
export interface RolledBack {
  readonly lines: readonly string[];
  readonly wentBack: readonly string[];
  readonly stayed: readonly string[];
}

/**
 * Why a deploy was rolled back, for its record. Any Worker still on the deploy comes first: the record
 * keeps 300 characters (deploy-record.ts), and that's what an administrator has to act on.
 */
export function rolledBackWhy(
  cause: string,
  { wentBack, stayed }: Pick<RolledBack, "wentBack" | "stayed">,
): string {
  if (stayed.length === 0)
    return `${cause}, so ${wentBack.join(", ")} went back.`;
  const still = `NOT rolled back, still on this deploy: ${stayed.join(", ")}.`;
  return wentBack.length === 0
    ? `${still} ${cause}.`
    : `${still} ${cause}, so ${wentBack.join(", ")} went back.`;
}

/** Why a Worker stays on the deploy: the migrations it applies that the code before can't follow. */
export const staysWhy = (migrations: readonly string[]): string =>
  migrations.length === 0
    ? "the commit it served before can't be read, so what the code there would make of the data now isn't known"
    : `it applies ${migrations.join(", ")}, and the code before would run on data they changed`;

/**
 * What a deploy says before uploading about the Workers a rollback would leave on it. When sign-in's own Worker
 * is one of them, the guard can't mend a sign-in this deploy breaks, so it says so before anything goes up.
 */
export function staysWarnings(
  stays: ReadonlyMap<string, readonly string[]>,
  auth: string,
): string[] {
  const lines = [...stays].map(
    ([worker, migrations]) =>
      `!! ${worker} can't go back once it's uploaded: ${staysWhy(migrations)}`,
  );
  if (stays.has(auth))
    lines.push(
      `!! ${auth} is where sign-in lives, and nothing will put it back: if this deploy breaks sign-in, only a fix forward mends it. Before going on, judge each of its migrations above: one that earlier code reads as before goes in config/rollback-floor.ts's readable, saying why`,
    );
  else if (stays.size > 0)
    lines.push(
      "!! if sign-in breaks, only the other Workers go back by themselves: have whoever can fix it forward at hand",
    );
  return lines;
}

/**
 * Puts each uploaded Worker back on its earlier version, the last uploaded first, except those in `stays`
 * (ref.ts cantGoBack). The others going back without them is what every deploy has for minutes, while its Workers
 * go up one by one.
 */
export async function rollBack(
  uploaded: readonly Before[],
  run: (
    args: string[],
  ) => Promise<{ readonly code: number | null; readonly said: string }>,
  stays: ReadonlyMap<string, readonly string[]> = new Map(),
): Promise<RolledBack> {
  const lines: string[] = [];
  const wentBack: string[] = [];
  const stayed: string[] = [];
  for (const b of [...uploaded].reverse()) {
    const kept = stays.get(b.worker);
    if (kept !== undefined) {
      stayed.push(b.worker);
      lines.push(
        `${b.worker}: NOT rolled back, still on this deploy: ${staysWhy(kept)}`,
      );
      continue;
    }
    if (b.version === undefined) {
      stayed.push(b.worker);
      lines.push(
        `${b.worker}: NOT rolled back, still on this deploy: no one earlier version is known, because it served two when the deploy began, or wasn't live. If it served two, put it back by hand: cf workers deployments list --worker ${b.worker} shows them`,
      );
      continue;
    }
    const r = await run(rollbackArgs(b.worker, b.version));
    (r.code === 0 ? wentBack : stayed).push(b.worker);
    lines.push(
      r.code === 0
        ? `${b.worker}: back on ${b.version}`
        : `${b.worker}: NOT rolled back (${r.said.trim().split("\n").at(-1) ?? "refused"}); do it by hand: cf ${rollbackArgs(b.worker, b.version).join(" ")}`,
    );
  }
  return { lines, wentBack, stayed };
}

/**
 * After a rollback that left Workers on the deploy: whether the others going back was the cure, and what to
 * do. Undefined when every Worker went back.
 */
export async function afterPartial(
  { stayed }: Pick<RolledBack, "stayed">,
  ask: () => Promise<Checked | undefined>,
): Promise<string | undefined> {
  if (stayed.length === 0) return undefined;
  const failing = await ask();
  return failing === undefined
    ? `Sign-in works again, with ${stayed.join(", ")} still on this deploy. Deploy a fix, so every Worker is on one version.`
    : [
        `!! SIGN-IN IS STILL BROKEN (${failing.name}, ${failing.detail}), and ${stayed.join(", ")} can't go back by itself.`,
        "!! People and agents may be locked out now. Tell whoever can fix it, by a way that doesn't need this instance.",
        "Fix forward: deploy a commit that mends it. Going back by hand can damage what's stored.",
      ].join("\n");
}

/** The repository the sealed calls read: any the deploying agent may read. */
export const SEALED_REPO = "githost/program";

/**
 * Sealed calls, one through each Worker that checks a seal: MCP `whoami` (gh-mcp, gh-auth), MCP
 * `read_file` of a repository (gh-mcp to gh-repo), and `git ls-remote` with git's own credential
 * (gh-git to gh-repo). On 2026-12-17 at 11:08 a deploy built from a plan's instance.json gave
 * gh-repo another key set: whoami still answered while every repository call and git fetch was
 * refused, "The seal's signature doesn't verify". `/api/v3/user` alone saw nothing. Any commit
 * answers: through a changeover both are live.
 */
export async function checkSealed(
  host: string,
  token: string,
  ports: {
    tool: typeof callTool;
    lsRemote: (url: string) => Promise<{ ok: boolean; detail: string }>;
  } = { tool: callTool, lsRemote: gitLsRemote },
): Promise<Checked> {
  const who = await ports.tool(host, token, "whoami", {});
  if (!who.ok) return { name: "MCP whoami", ok: false, detail: who.detail };
  const read = await ports.tool(host, token, "read_file", {
    repo: SEALED_REPO,
    path: "README.md",
    end_line: 1,
  });
  if (!read.ok)
    return {
      name: `MCP read_file ${SEALED_REPO}`,
      ok: false,
      detail: read.detail,
    };
  const ls = await ports.lsRemote(`https://${host}/${SEALED_REPO}`);
  if (!ls.ok)
    return {
      name: `git ls-remote ${SEALED_REPO}`,
      ok: false,
      detail: ls.detail,
    };
  return {
    name: "sealed calls",
    ok: true,
    detail: "whoami, read_file, ls-remote",
  };
}

/** `git ls-remote <url> HEAD` with git's own credential for the host, within 30 s. */
export function gitLsRemote(
  url: string,
): Promise<{ ok: boolean; detail: string }> {
  return new Promise((done) => {
    execFile(
      "git",
      ["ls-remote", url, "HEAD"],
      { timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (error, _stdout, stderr) => {
        const said = stderr.trim().slice(0, 200);
        done(
          error === null
            ? { ok: true, detail: "answered" }
            : { ok: false, detail: said !== "" ? said : error.message },
        );
      },
    );
  });
}
/** Sign-in and a sealed call, in that order: the first that fails is the answer. */
export async function checkSignedIn(
  host: string,
  token: string,
  checks: {
    user: (host: string, token: string) => Promise<Checked>;
    sealed: (host: string, token: string) => Promise<Checked>;
  } = { user: checkUser, sealed: checkSealed },
): Promise<Checked> {
  const u = await checks.user(host, token);
  return u.ok ? checks.sealed(host, token) : u;
}
