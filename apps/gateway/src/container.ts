// The engine in production: a Cloudflare Container driven by a Durable Object (the Durable
// Object Container API, `ctx.container`). One instance per repository (`getByName(repo)`), so
// each repository's pack cache stays warm on one container's disk. Locally there is no EngineDomain
// binding; the engine is a native process at ENGINE_URL (scripts/serve.ts), behind the same
// HTTP interface. See ARCHITECTURE.md, "Engine interface", and docs/selfhost/deploy.md.
//
// The container has no internet access. Its only way out is http://gateway.internal, which
// the runtime routes to EngineEgress below: the gateway's /internal/packs routes, served with
// this Worker's R2 binding, one R2 call per request.

import type { Container, Fetcher } from "@cloudflare/workers-types";
import { CEILINGS } from "./ceilings";
import { readyOrRefused, StartOnce, type StartPlan } from "./container-start";
import { engineInbound, engineProxyKey } from "./engine-auth";
import {
  budgetEntryPoints,
  CountedDurableObject,
  CountedEntrypoint,
} from "./counted";
import { loopbackFetcher } from "./loopback";
import {
  classFor,
  outgrown,
  countOf,
  engineClasses,
  type EngineClass,
  type EngineSize,
  counting,
  grown,
  NEEDS_OBJECTS,
  Quiesce,
  restartAfter,
  untilRead,
  withLimit,
} from "./engine-size";
import type { Env } from "./env";
import { internal } from "./internal";
import { engineIdleMs } from "./plans/plans-config";

/** Where the engine listens inside the container (Dockerfile: --listen 0.0.0.0:8080). */
const PORT = 8080;
/** How long a stop (engine-size.ts) waits for calls in flight before it cuts them off. */
const STOP_WAIT_MS = 60_000;
/** The host the engine calls for R2 (its --gateway). */
export const EGRESS_HOST = "gateway.internal";
// Idle time before the container sleeps (ENGINE_IDLE_MS; default 2 minutes); its disk cache
// refills from R2 on the next start. Prewarming (prewarm.ts) starts it before a person waits.

export class Engine extends CountedDurableObject<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    budgetEntryPoints(this, CEILINGS.Engine);
  }

  private readonly starts = new StartOnce();
  /** Requests in flight, and a stop waiting for them (engine-size.ts). */
  private readonly quiesce = new Quiesce();
  private stopping: Promise<void> | null = null;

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

  /** How this repository's engine starts: sized by its objects and bytes (engine-size.ts). */
  private plan(): StartPlan<Fetcher> {
    const c = this.container();
    return {
      name: "Engine",
      host: EGRESS_HOST,
      egress: () => loopbackFetcher(this.ctx.exports, "EngineEgress", "Engine"),
      options: async () => {
        const image = c.images.engine;
        // The largest class when the size is unknown.
        const cls = classFor(this.size(), engineClasses(this.env));
        this.ctx.storage.kv.put("instance", cls.instance);
        this.ctx.storage.kv.put("ingested", 0);
        return {
          ...(image !== undefined ? { image } : {}),
          instance: cls.instance,
          enableInternet: false,
          // Keys derived from INTERNAL_SECRET, never the secret: the engine parses anyone's packs
          // (engine-auth.ts). Its calls back to /internal carry each call's egress token instead.
          env: {
            GITHOST_ENGINE_SECRET: await engineInbound(this.env),
            GITHOST_PROXY_KEY: await engineProxyKey(this.env),
          },
        };
      },
      idleMs: engineIdleMs(this.env),
      healthy: async () =>
        (await c.getTcpPort(PORT).fetch("http://engine/health")).ok,
      tries: 300,
      waitMs: 100,
    };
  }

  override async fetch(req: Request): Promise<Response> {
    const known = this.size();
    const size = grown(known, req.headers);
    if (size.objects !== known.objects || size.bytes !== known.bytes)
      this.ctx.storage.kv.put("size", size);
    // Past the running class's limits (its disk, by bytes): stop it once no call is using it, and
    // this call starts the class that holds the repository.
    if (this.container().running && outgrown(this.running(), size)) this.stop();
    // A stop in progress (a restart): wait for it, and start the next container after it.
    while (this.stopping !== null) await this.stopping;
    // One start, however many calls arrive while the engine comes up (container-start.ts); a start
    // the platform refuses is a 503 with Retry-After.
    const refused = await readyOrRefused(
      this.starts,
      this.container(),
      this.plan(),
    );
    if (refused !== undefined) return refused;
    this.quiesce.begin();
    let res: Response;
    try {
      res = await this.container()
        .getTcpPort(PORT)
        .fetch(
          new Request(req, {
            headers: withLimit(req.headers, this.running()),
            body: this.pushBody(req),
          }),
        );
    } catch (e) {
      this.ended();
      throw e;
    }
    const needs = countOf(res.headers.get(NEEDS_OBJECTS));
    if (needs !== undefined) {
      // A push past this class's limit, refused before it was indexed: keep the count it needs
      // and stop the container once no other call is using it, so the next start, normally the
      // client's "push again", is the class that holds it.
      const body = await res.arrayBuffer();
      const now = this.size();
      this.ctx.storage.kv.put("size", {
        ...now,
        objects: Math.max(needs, now.objects ?? 0),
      });
      this.stop();
      this.ended();
      return new Response(body, res);
    }
    if (res.body === null) {
      this.ended();
      return res;
    }
    // The call is in flight until its body has been read: a stop waits for that.
    const body = untilRead(
      res.body,
      countOf(res.headers.get("content-length")),
      () => this.ended(),
    );
    return new Response(body, res);
  }

  /**
   * A push's body, its bytes counted toward the restart (engine-size.ts `restartAfter`): by its
   * declared length, else as it passes. Other calls' bodies pass as they are.
   */
  private pushBody(req: Request): ReadableStream<Uint8Array> | null {
    if (
      req.body === null ||
      !new URL(req.url).pathname.endsWith("/receive-pack")
    )
      return req.body;
    const declared = countOf(req.headers.get("content-length"));
    if (declared !== undefined) {
      this.ingest(declared);
      return req.body;
    }
    let n = 0;
    return counting(req.body, (k) => {
      n += k;
      // Counted at each MiB, not each chunk: a sync KV write per chunk is wasted work.
      if (n >= 1 << 20) {
        this.ingest(n);
        n = 0;
      }
    });
  }

  /** Push bytes taken in since the container started; past half its memory, a stop is wanted. */
  private ingest(n: number): void {
    const total = (this.ctx.storage.kv.get<number>("ingested") ?? 0) + n;
    this.ctx.storage.kv.put("ingested", total);
    if (total >= restartAfter(this.running())) this.stop();
  }

  /**
   * Stop the container once no call is using it: now, or when the calls in flight end, at most
   * STOP_WAIT_MS later. Calls that arrive meanwhile wait for the stop and start a new container,
   * so a busy repository can't put it off.
   */
  private stop(): void {
    if (this.stopping !== null) return;
    let release = (): void => {};
    this.stopping = new Promise<void>((r) => {
      release = r;
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    let gone = false;
    this.go = () => {
      if (gone) return;
      gone = true;
      if (timer !== null) clearTimeout(timer);
      this.go = null;
      this.quiesce.reset();
      this.starts.forget();
      void this.container()
        .destroy()
        .catch(() => {})
        .finally(() => {
          this.stopping = null;
          release();
        });
    };
    if (this.quiesce.want()) this.go();
    else timer = setTimeout(() => this.go?.(), STOP_WAIT_MS);
  }

  /** The stop in progress, when one waits for calls in flight. */
  private go: (() => void) | null = null;

  private ended(): void {
    if (this.quiesce.end()) this.go?.();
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
