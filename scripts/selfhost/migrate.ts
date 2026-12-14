// The post-deploy sync: POST /-/setup/migrate with this run's SETUP_TOKEN until it answers
// "pending": 0 (apps/gateway/src/setup/migrate.ts, src/mirror-sync.ts). Each call does one bounded
// page of work (D1 copies, index backfills), so a large instance takes many calls, and SETUP_TOKEN
// lives 30 minutes. When the token runs out first, the command stops and says to rerun: the rerun
// deploys the same version again with a fresh token and carries on where this one stopped.
// Node built-ins only.

/** The sync didn't finish in this run's token lifetime. Not a failure: rerunning continues it. */
export class StillFilling extends Error {
  pending: number | null;
  constructor(pending: number | null, why: string) {
    super(
      `the instance is still filling its indexes${pending !== null && pending !== 0 ? ` (${pending} left)` : ""}; rerun \`pnpm selfhost\` to continue (${why}).\n` +
        "  It's deployed and serving. Until a run reports them complete, lists and searches can show partial results.",
    );
    this.pending = pending;
  }
}

/** What POST /-/setup/migrate answers: the pages still to do, and each store's entry. */
interface SetupAnswer {
  pending: number;
  [store: string]: unknown;
}

/** The part of a fetch response `migrate` reads (the stand-in for a failed request has no body to parse). */
type Reply = Pick<Response, "ok" | "status" | "text"> &
  Partial<Pick<Response, "json">>;

export interface MigrateOptions {
  expiresAt?: number | undefined;
  waitMs?: number;
  fetch?: (
    url: string,
    init: { method: string; headers: Record<string, string> },
  ) => Promise<Reply>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  say?: (line: string) => void;
}

/** A refusal before the first page is the new version not being live yet; after it, the token's end. */
const MARGIN_MS = 60_000;

/**
 * Returns the last answer's per-store entries once pending is 0. Throws StillFilling when the token
 * has (nearly) expired, and Error when the host doesn't answer for `waitMs` in a row.
 */
export async function migrate(
  origin: string,
  token: string,
  {
    expiresAt,
    waitMs = 5 * 60_000,
    fetch: f = fetch,
    now = Date.now,
    sleep,
    say = () => {},
  }: MigrateOptions = {},
): Promise<[string, unknown][]> {
  sleep ??= (ms) => new Promise((r) => setTimeout(r, ms));
  let pages = 0;
  let pending: number | null = null;
  let failingSince: number | null = null;
  for (;;) {
    if (expiresAt !== undefined && now() > expiresAt - MARGIN_MS)
      throw new StillFilling(pending, "this run's setup token expires");
    let r: Reply;
    try {
      r = await f(`${origin}/-/setup/migrate`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      r = {
        ok: false,
        status: 0,
        text: async () => String(err.cause?.code ?? err.message),
      };
    }
    if (r.ok) {
      const j = (await r.json!()) as SetupAnswer;
      pages++;
      failingSince = null;
      pending = j.pending;
      if (j.pending === 0)
        return Object.entries(j).filter(([k]) => k !== "pending");
      if (pages % 10 === 0) say(`  ${j.pending} still to fill…`);
      continue;
    }
    // After a page succeeded, a 404 means this token no longer opens the route: it expired, or a
    // newer run replaced it. Either way, the next run continues.
    if (pages > 0 && r.status === 404)
      throw new StillFilling(
        pending,
        "the setup route stopped accepting this run's token",
      );
    // Not reachable yet (a new custom domain's DNS and certificate take a few minutes), the new
    // version not serving everywhere yet (404 until the new SETUP_TOKEN is live), or a blip.
    failingSince ??= now();
    if (now() - failingSince > waitMs)
      throw new Error(
        `${origin}/-/setup/migrate answered ${r.status} ${await r.text()} for ${Math.round(waitMs / 60_000)} minutes. Check that the hostname resolves (docs/using/troubleshooting.md, "Running your own instance"), then rerun \`pnpm selfhost\`.`,
      );
    say(
      `  waiting for ${origin} (${r.status !== 0 ? r.status : await r.text()})…`,
    );
    await sleep(10_000);
  }
}
