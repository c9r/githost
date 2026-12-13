// The engine in production: a Cloudflare Container driven by a Durable Object (the Durable
// Object Container API, `ctx.container`). One instance per repository (`getByName(repo)`), so
// each repository's pack cache stays warm on one container's disk. Locally there is no ENGINE
// binding; the engine is a native process at ENGINE_URL (scripts/serve.ts), behind the same
// HTTP interface. See ARCHITECTURE.md, "Engine interface", and docs/selfhost/deploy.md.
//
// The container has no internet access. Its only way out is http://gateway.internal, which
// the runtime routes to EngineEgress below: the gateway's /internal/packs routes, served with
// this Worker's R2 binding, one R2 call per request.

import { CEILINGS } from "./ceilings";
import {
  budgetEntryPoints,
  CountedDurableObject,
  CountedEntrypoint,
} from "./counted";
import { loopbackFetcher } from "./loopback";
import {
  classFor,
  countOf,
  engineClasses,
  type EngineClass,
  type EngineSize,
  grown,
  NEEDS_OBJECTS,
  withLimit,
} from "./engine-size";
import type { Env } from "./env";
import { internal } from "./internal";
import { engineIdleMs } from "./plans/plans-config";

/** Where the engine listens inside the container (Dockerfile: --listen 0.0.0.0:8080). */
const PORT = 8080;
/** The host the engine calls for R2 (its --gateway). */
export const EGRESS_HOST = "gateway.internal";
// Idle time before the container sleeps (ENGINE_IDLE_MS; default 2 minutes); its disk cache
// refills from R2 on the next start. Prewarming (prewarm.ts) starts it before a person waits.

export class Engine extends CountedDurableObject<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    budgetEntryPoints(this, CEILINGS.Engine);
  }

  private starting: Promise<void> | null = null;

  /** The largest size this repository has been said to have (engine-size.ts). */
  private size(): EngineSize {
    return this.ctx.storage.kv.get<EngineSize>("size") ?? {};
  }

  /** The class the running container was started as: kept, since the container outlives this object. */
  private running(): EngineClass {
    const started = this.ctx.storage.kv.get<string>("instance");
    const classes = engineClasses(this.env);
    return classes.find((c) => c.instance === started) ?? classFor({}, classes);
  }

  private container(): Container {
    const c = this.ctx.container;
    if (c === undefined)
      throw new Error(
        "Engine: no container (this class only runs with a containers config)",
      );
    return c;
  }

  private async start(): Promise<void> {
    const c = this.container();
    if (!c.running) {
      const egress = loopbackFetcher(
        this.ctx.exports,
        "EngineEgress",
        "Engine",
      );
      await c.interceptOutboundHttp(EGRESS_HOST, egress);
      const image = c.images.engine;
      // Sized by the repository's objects and bytes (engine-size.ts); the largest when unknown.
      const cls = classFor(this.size(), engineClasses(this.env));
      this.ctx.storage.kv.put("instance", cls.instance);
      c.start({
        ...(image !== undefined ? { image } : {}),
        instance: cls.instance,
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
    const known = this.size();
    const size = grown(known, req.headers);
    if (size.objects !== known.objects || size.bytes !== known.bytes)
      this.ctx.storage.kv.put("size", size);
    if (!this.container().running) this.starting = null;
    this.starting ??= this.start().catch((e) => {
      this.starting = null;
      throw e;
    });
    await this.starting;
    const res = await this.container()
      .getTcpPort(PORT)
      .fetch(
        new Request(req, { headers: withLimit(req.headers, this.running()) }),
      );
    const needs = countOf(res.headers.get(NEEDS_OBJECTS));
    if (needs === undefined) return res;
    // A push past this class's limit, refused before it was indexed: keep the count it needs and
    // stop the container, so the client's next push starts the class that holds it.
    const body = await res.arrayBuffer();
    const now = this.size();
    this.ctx.storage.kv.put("size", {
      ...now,
      objects: Math.max(needs, now.objects ?? 0),
    });
    this.starting = null;
    await this.container().destroy();
    return new Response(body, res);
  }
}

/** The container's egress: the gateway's /internal/packs routes, with this Worker's R2. */
export class EngineEgress extends CountedEntrypoint<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    budgetEntryPoints(this, CEILINGS.EngineEgress);
  }

  override async fetch(req: Request): Promise<Response> {
    return internal(req, this.env, new URL(req.url));
  }
}
