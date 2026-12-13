// The engine in production: a Cloudflare Container driven by a Durable Object (the Durable
// Object Container API, `ctx.container`). One instance per repository (`getByName(repo)`), so
// each repository's pack cache stays warm on one container's disk. Locally there is no ENGINE
// binding; the engine is a native process at ENGINE_URL (scripts/serve.ts), behind the same
// HTTP interface. See ARCHITECTURE.md, "Engine interface", and docs/selfhost/deploy.md.
//
// The container has no internet access. Its only way out is http://gateway.internal, which
// the runtime routes to EngineEgress below: the gateway's /internal/packs routes, served with
// this Worker's R2 binding, one R2 call per request.

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { internal } from "./internal";
import { engineIdleMs } from "./plans/plans-config";

/** Where the engine listens inside the container (Dockerfile: --listen 0.0.0.0:8080). */
const PORT = 8080;
/** The host the engine calls for R2 (its --gateway). */
export const EGRESS_HOST = "gateway.internal";
/** 1 vCPU, 6 GiB memory, 12 GB disk. */
const INSTANCE = "standard-2";
// Idle time before the container sleeps (ENGINE_IDLE_MS; default 30 minutes); its disk cache
// refills from R2 on the next start. Prewarming (prewarm.ts) starts it before a person waits.

export class Engine extends DurableObject<Env> {
  private starting: Promise<void> | null = null;

  private container(): Container {
    const c = this.ctx.container;
    if (!c)
      throw new Error(
        "Engine: no container (this class only runs with a containers config)",
      );
    return c;
  }

  private async start(): Promise<void> {
    const c = this.container();
    if (!c.running) {
      const loopback = (
        this.ctx.exports as unknown as Record<
          string,
          Fetcher | ((o: { props: object }) => Fetcher)
        >
      ).EngineEgress;
      const egress =
        typeof loopback === "function" ? loopback({ props: {} }) : loopback;
      if (!egress) throw new Error("Engine: no EngineEgress in ctx.exports");
      await c.interceptOutboundHttp(EGRESS_HOST, egress);
      const image = c.images.engine;
      c.start({
        ...(image !== undefined ? { image } : {}),
        instance: INSTANCE,
        enableInternet: false,
        env: { GITHOST_INTERNAL_SECRET: this.env.INTERNAL_SECRET ?? "" },
      });
      await c.setInactivityTimeout(engineIdleMs(this.env));
    }
    // Ready when the engine answers /health.
    for (let i = 0; i < 300; i++) {
      try {
        const r = await c.getTcpPort(PORT).fetch("http://engine/health");
        if (r.ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("Engine: container did not become healthy");
  }

  override async fetch(req: Request): Promise<Response> {
    if (!this.container().running) this.starting = null;
    this.starting ??= this.start().catch((e) => {
      this.starting = null;
      throw e;
    });
    await this.starting;
    return this.container().getTcpPort(PORT).fetch(req);
  }
}

/** The container's egress: the gateway's /internal/packs routes, with this Worker's R2. */
export class EngineEgress extends WorkerEntrypoint<Env> {
  override async fetch(req: Request): Promise<Response> {
    return internal(req, this.env, new URL(req.url));
  }
}
