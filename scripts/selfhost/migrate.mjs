// The post-deploy sync: POST /-/setup/migrate with this run's SETUP_TOKEN until it answers
// "pending": 0 (apps/gateway/src/setup/migrate.ts, src/mirror-sync.ts). Each call does one bounded
// page of work (D1 copies, index backfills), so a large instance takes many calls, and SETUP_TOKEN
// lives 30 minutes. When the token runs out first, the command stops and says to rerun: the rerun
// deploys the same version again with a fresh token and carries on where this one stopped.
// Node built-ins only.

/** The sync didn't finish in this run's token lifetime. Not a failure: rerunning continues it. */
export class StillFilling extends Error {
  constructor(pending, why) {
    super(
      `the instance is still filling its indexes${pending ? ` (${pending} left)` : ""}; rerun \`pnpm selfhost\` to continue (${why}).\n` +
        "  It's deployed and serving. Until a run reports them complete, lists and searches can show partial results.",
    );
    this.pending = pending;
  }
}

/** A refusal before the first page is the new version not being live yet; after it, the token's end. */
const MARGIN_MS = 60_000;

/**
 * Returns the last answer's per-store entries once pending is 0. Throws StillFilling when the token
 * has (nearly) expired, and Error when the host doesn't answer for `waitMs` in a row.
 */
export async function migrate(origin, token, { expiresAt, waitMs = 5 * 60_000, fetch: f = fetch, now = Date.now, sleep, say = () => {} } = {}) {
  sleep ??= (ms) => new Promise((r) => setTimeout(r, ms));
  let pages = 0;
  let pending = null;
  let failingSince = null;
  for (;;) {
    if (expiresAt && now() > expiresAt - MARGIN_MS) throw new StillFilling(pending, "this run's setup token expires");
    let r;
    try {
      r = await f(`${origin}/-/setup/migrate`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    } catch (e) {
      r = { ok: false, status: 0, text: async () => String(e.cause?.code ?? e.message) };
    }
    if (r.ok) {
      const j = await r.json();
      pages++;
      failingSince = null;
      pending = j.pending;
      if (j.pending === 0) return Object.entries(j).filter(([k]) => k !== "pending");
      if (pages % 10 === 0) say(`  ${j.pending} still to fill…`);
      continue;
    }
    // After a page succeeded, a 404 means this token no longer opens the route: it expired, or a
    // newer run replaced it. Either way, the next run continues.
    if (pages > 0 && r.status === 404) throw new StillFilling(pending, "the setup route stopped accepting this run's token");
    // Not reachable yet (a new custom domain's DNS and certificate take a few minutes), the new
    // version not serving everywhere yet (404 until the new SETUP_TOKEN is live), or a blip.
    failingSince ??= now();
    if (now() - failingSince > waitMs)
      throw new Error(
        `${origin}/-/setup/migrate answered ${r.status} ${await r.text()} for ${Math.round(waitMs / 60_000)} minutes. Check that the hostname resolves (docs/SELFHOST.md, "Troubleshooting"), then rerun \`pnpm selfhost\`.`,
      );
    say(`  waiting for ${origin} (${r.status || (await r.text())})…`);
    await sleep(10_000);
  }
}
