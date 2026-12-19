// RunnerDomain, retired: one runner Container per dispatch, before each job had its own (JobDomain).
// It's kept for one release only because Cloudflare retires a Durable Object class in two steps:
// first no Worker binds it (a repo from before jobs-apart still does, until it's replaced), then its
// definer declares it deleted. So this release still exports it, and the next one replaces it with a
// `deleted` tombstone in config/workers.ts (`retired`).
//
// It does nothing. A dispatch or cancel from an older repo gets 422, which that repo's runner port
// takes as final, so it stops asking; and a Container an old dispatch left running is ended.
import { DurableObject } from "cloudflare:workers";
import type { EngineEnv } from "./cloudflare.ts";
import { meterRows } from "@githost/lib/row-meter";

export class RunnerDomain extends DurableObject<EngineEnv> {
  constructor(ctx: RunnerDomain["ctx"], env: EngineEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() => this.end());
  }

  /** An old runner's call home: nothing keeps its Container now. */
  heard(): void {}

  override async fetch(req: Request): Promise<Response> {
    await req.body?.cancel();
    return Response.json(
      {
        message:
          "githost changed how CI jobs run: each job has a Container of its own. Re-run it.",
      },
      { status: 422 },
    );
  }

  override async alarm(): Promise<void> {
    await this.end();
  }

  private async end(): Promise<void> {
    const { container } = this.ctx;
    if (container?.running === true) await container.destroy();
    await this.ctx.storage.deleteAll();
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(RunnerDomain);
