// For looking only (branch look/machine-page, never merged): a Container where none is bound, so that the
// codespace page's calls go the whole way (web, auth, repo, this object) to a real githostd door. It stands
// in for the Container alone: its start, key, seals and egress are the engine's own. tests/look/machine-walk.ts,
// on 127.0.0.1:7790, runs the door with the key the start gave, and this plays githostd's part in the runner
// protocol: it takes the jobs, answers them, and reports.
const HOST = "http://127.0.0.1:7790";
const RUNNER = "http://gateway.internal/api/runner";
interface Egress {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}
const all = new Map<string, StandIn>();

class StandIn {
  running = false;
  readonly images = {};
  #egress: Egress | undefined;
  #ended = Promise.withResolvers<void>();
  readonly #sessions = new Map<string, string>();
  #agent = "";
  constructor(readonly keep: (p: Promise<unknown>) => void) {}

  async interceptOutboundHttp(host: string, egress: Egress): Promise<void> {
    if (host === "gateway.internal") this.#egress = egress;
  }
  async interceptOutboundHttps(): Promise<void> {}
  async setInactivityTimeout(): Promise<void> {}
  async inspect(): Promise<null> {
    return null;
  }
  monitor(): Promise<void> {
    return this.#ended.promise;
  }
  async destroy(): Promise<void> {
    this.running = false;
    this.#ended.resolve();
  }
  signal(): void {
    void this.destroy();
  }
  getTcpPort(): Egress {
    return {
      fetch: (url, init) => fetch(url.replace("http://door", HOST), init),
    };
  }
  start(options: { env?: Record<string, string> }): void {
    this.running = true;
    this.#ended = Promise.withResolvers<void>();
    this.keep(
      this.#live(options.env?.["GITHOSTD_DOOR_KEY"] ?? "").catch(
        (e: unknown) => {
          console.error("stand-in container", e);
        },
      ),
    );
  }

  async #ask(path: string, body: unknown): Promise<any> {
    const res = await this.#egress?.fetch(RUNNER + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = (await res?.text()) ?? "";
    if (res?.ok !== true)
      console.error("stand-in container", path, res?.status, text);
    return res?.ok === true && text !== "" ? JSON.parse(text) : null;
  }

  async #live(key: string): Promise<void> {
    await fetch(HOST + "/stand-in/start", {
      method: "POST",
      body: JSON.stringify({ key }),
    });
    let reported = 0;
    while (this.running) {
      const taken = await this.#ask("/jobs/take", { wait: 1 });
      const job = taken?.job;
      if (job !== null && job !== undefined) {
        console.log("stand-in container: job", job.kind);
        if (typeof job.agent?.login === "string") this.#agent = job.agent.login;
        if (job.kind === "start") this.#sessions.set(job.session, "running");
        if (job.kind === "stop") this.#sessions.delete(job.session);
        await this.#ask(
          `/jobs/${String(job.id)}/ack`,
          job.kind === "start"
            ? {
                ok: true,
                native_id: "0b7f4a52-0b7f-4a52-9a43-000000000001",
                workdir: "/home/agent",
              }
            : { ok: true },
        );
      }
      const said = (await (await fetch(HOST + "/stand-in/next")).json()) as {
        sleep?: boolean;
      };
      if (said.sleep === true) {
        for (const id of this.#sessions.keys()) {
          await this.#ask(`/sessions/${id}/state`, { state: "asleep" });
          this.#sessions.set(id, "asleep");
        }
        await this.destroy();
        return;
      }
      if (Date.now() - reported > 30_000) {
        reported = Date.now();
        await this.#ask("/report", {
          sessions: [...this.#sessions].map(([session, state]) => ({
            session,
            agent: this.#agent,
            state,
          })),
          folders: [],
          disk_free: 182_400_000_000,
          budgets: true,
        });
      }
      await new Promise((r) => setTimeout(r, 700));
    }
  }
}

/** This object's stand-in, the same one however often the object is rebuilt while the isolate lives. */
export function standIn(ctx: any): any {
  const name = String(ctx.id.name ?? ctx.id);
  let c = all.get(name);
  if (c === undefined) {
    c = new StandIn((p) => ctx.waitUntil(p));
    all.set(name, c);
  }
  return c;
}
