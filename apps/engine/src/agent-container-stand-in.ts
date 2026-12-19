// An agent's Container where no Container is bound: local development, opt-in (serve:system with
// GITHOST_AGENT_CONTAINERS=1). ContainerDomain drives it exactly as it drives the platform's, and a host
// process on loopback (scripts/agent-container-host.ts, at AGENT_CONTAINER_HOST behind
// AGENT_CONTAINER_SECRET) runs githostd in a githost-agent image under Docker with the start's environment.
// So a local start takes the real path: auth's start, RunnerQueue's job, this object's boot and life,
// githostd taking the job, the machine door, the egress.
//
// What differs from the platform's, and why it's enough for a walk:
// - The Container's calls out reach the host, which hands each to the engine's AgentContainerDoor
//   (index.ts), which hands it here: `egress` answers it with whatever was intercepted for its host, as
//   the platform's intercept does. A call to any other host goes straight out (the internet).
// - HTTPS intercepts (saved keys' hosts) are kept but not reached: the container's HTTPS goes straight
//   out. A walk of key swapping needs the platform.
// - `running` is the platform's synchronous property, so it's what this object last heard: true from
//   start() until monitor() sees the exit, and asked of the host when the object wakes (`refresh`).
// - Its image is the host's (one of the githost-agent images already built), with the checkout's own
//   githostd and plugin mounted over the image's: what a walk exercises is the code being walked.
import type {
  ContainerStartupOptions,
  Fetcher,
} from "@cloudflare/workers-types";

/** What reaches the host: its address and the secret it takes. */
interface StandInHost {
  readonly url: string;
  readonly secret: string;
}

/** The header the host and the door take the secret in. */
const SECRET_HEADER = "x-githost-stand-in";

/** The stand-in for `name`'s Container, or undefined where none is configured (as on the platform). */
function standInOf(
  env: {
    readonly AGENT_CONTAINER_HOST?: string;
    readonly AGENT_CONTAINER_SECRET?: string;
  },
  name: string | undefined,
): AgentContainerStandIn | undefined {
  const url = env.AGENT_CONTAINER_HOST ?? "";
  const secret = env.AGENT_CONTAINER_SECRET ?? "";
  if (url === "" || secret === "" || name === undefined) return undefined;
  return new AgentContainerStandIn(
    { url: url.replace(/\/+$/, ""), secret },
    name,
  );
}

class AgentContainerStandIn {
  #running = false;
  /** The current start's exit, as the host reports it; null before any start. */
  #exit: Promise<void> | null = null;
  readonly #out = new Map<string, Fetcher>();
  /** No named images: imageOf answers undefined, and the host starts its own. */
  readonly images: Readonly<Record<string, string | undefined>> = {};

  constructor(
    private readonly host: StandInHost,
    private readonly name: string,
  ) {}

  get running(): boolean {
    return this.#running;
  }

  /** What the host says of this container now: whether it runs. Call when the object wakes. */
  async refresh(): Promise<void> {
    const res = await this.#call("GET", "");
    const body: unknown = await res.json();
    this.#running = Reflect.get(Object(body), "running") === true;
    if (this.#running) this.#exit = this.#wait();
  }

  start(options?: ContainerStartupOptions): void {
    if (this.#running)
      throw new Error(
        "start() cannot be called on a container that is already running",
      );
    this.#running = true;
    const started = this.#call("POST", "/start", {
      env: options?.env ?? {},
      instance: options?.instance ?? null,
      internet: options?.enableInternet ?? false,
    }).then(() => undefined);
    // The exit follows the start; a start the host refused is an exit with its reason.
    this.#exit = started.then(() => this.#wait());
    this.#exit.catch(() => undefined);
  }

  /** Resolves when the container exits 0, rejects with the reason otherwise (the platform's contract). */
  monitor(): Promise<void> {
    const exit = this.#exit ?? Promise.reject(new Error("not started"));
    return exit.finally(() => {
      this.#running = false;
    });
  }

  async destroy(): Promise<void> {
    await this.#call("POST", "/destroy");
    this.#running = false;
  }

  signal(signo: number): void {
    void this.#call("POST", "/signal?n=" + String(signo)).catch(
      (error: unknown) => {
        console.error("agent container stand-in: signal", this.name, error);
      },
    );
  }

  setInactivityTimeout(_ms: number): Promise<void> {
    return Promise.resolve();
  }

  inspect(): Promise<{ image: string } | null> {
    return Promise.resolve(this.#running ? { image: "" } : null);
  }

  interceptOutboundHttp(host: string, fetcher: Fetcher): Promise<void> {
    this.#out.set(host, fetcher);
    return Promise.resolve();
  }

  interceptOutboundHttps(host: string, fetcher: Fetcher): Promise<void> {
    this.#out.set(host, fetcher);
    return Promise.resolve();
  }

  /** The container's port, through the host: WebSockets too, as getTcpPort's Fetcher carries them. */
  getTcpPort(port: number): {
    fetch(input: string, init?: RequestInit): Promise<Response>;
  } {
    return {
      fetch: (input, init) => {
        const url = new URL(input);
        const headers = new Headers(init?.headers);
        headers.set(SECRET_HEADER, this.host.secret);
        return fetch(
          `${this.host.url}/c/${encodeURIComponent(this.name)}/port/${String(port)}${url.pathname}${url.search}`,
          { ...init, headers },
        );
      },
    };
  }

  /**
   * One of the container's calls out, as the host received it: answered by what was intercepted for
   * `host`, or 502 when nothing was (the platform would have sent it to the internet, which the host
   * does itself for any host it wasn't told to bring here).
   */
  async egress(host: string, request: Request): Promise<Response> {
    const out = this.#out.get(host);
    if (out === undefined)
      return new Response(`nothing intercepts ${host} for this container`, {
        status: 502,
      });
    return (await out.fetch(request as never)) as unknown as Response;
  }

  async #wait(): Promise<void> {
    const res = await this.#call("POST", "/wait");
    const body: unknown = await res.json();
    const code = Reflect.get(Object(body), "exitCode");
    if (code !== 0) throw new Error(`exited with ${String(code)}`);
  }

  async #call(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await fetch(
      `${this.host.url}/c/${encodeURIComponent(this.name)}${path}`,
      {
        method,
        headers: {
          [SECRET_HEADER]: this.host.secret,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    if (!res.ok)
      throw new Error(
        `agent container host: ${method} ${path} ${String(res.status)} ${await res.text()}`,
      );
    return res;
  }
}

export { AgentContainerStandIn, SECRET_HEADER, standInOf, type StandInHost };
