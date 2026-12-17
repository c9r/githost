// An agent's container through its life (container-domain.ts is the Durable Object around this): started
// when its agent has work, kept up while there's any, ended when there's none, and its end told to
// githost however it came. Apart from the object so a test can hold the container, the clock and
// githost in its hands.
//
// Who knows what: the agent's RunnerQueue (repo) knows whether there's work and asks for the
// container until it's taken (boot-actor.ts). githostd, inside, knows when nothing is running: it saves
// the agent's home folder and exits. This knows only that the container runs, so:
// - a boot asked for while it runs changes nothing;
// - every CHECK_MS it asks githost whether the runner still has work, which also keeps the object, and
//   so the container, from being taken for idle. One with none for IDLE_CHECKS is asked to stop
//   (SIGTERM, on which githostd saves), and one still there STOP_CHECKS later is ended. That's for a
//   githostd that's stuck: a container is billed by the second whatever it does.
// - one that has run for `maxMs` is stopped the same way, working or not, so that nothing stuck spends
//   for ever. Its session is asleep then, and a message wakes it.
// - the same check says since when its agent has been revoked, retired, stopped or out of
//   budget, and one past
//   its time is stopped whatever is running in it: a command that never ends, or something that keeps
//   the session busy, would hold it up otherwise. Nothing inside can put this off.
// - when it's gone, githost is told its runner runs nothing, so a session that was running there is
//   asleep, and a wake starts it again. Unless this asked it to stop, githost is told how it stopped
//   (`cut`): a session still running then was cut off in the middle, and githost wakes it. Told by the alarm if telling fails, or if this object wasn't in
//   memory to see it go.
//
// Interleaving: boot and the end can overlap (a container exits while another is asked for). The
// record's `start` numbers each container, and an end tells githost only while the record is still its
// own; boot tells an end it finds untold before it starts the next, so a late telling never puts the
// next one's session to sleep.
import * as AgentGithost from "./agent-githost.ts";

/** How often a running container's work is checked. */
const CHECK_MS = 60_000;
/** How often a running container's minutes are charged, so its owner sees them as they go. */
const CHARGE_MS = 60 * 60_000;
/** Checks finding no work before it's asked to stop: more than githostd needs to see it itself. */
const IDLE_CHECKS = 5;
/** Checks after that before it's ended: githostd tries its last save for up to eight minutes. */
const STOP_CHECKS = 10;
/** The same for a revoked agent's, which has nothing to finish. */
const REVOKED_STOP_CHECKS = 2;
/**
 * Refusals (401) in a row before the owner's account is taken as closed. One alone may be a deploy that
 * changed githost's signing keys and isn't live everywhere yet.
 */
const REFUSED_CALLS = 3;
/** How long a command still running has once the agent's budget is spent: most builds and deploys. */
const SPENT_MS = 30 * 60_000;
/** How long githostd has to finish with a stopped or retired agent: its last push, its save. */
const FINISH_MS = 10 * 60_000;
/** When telling githost of an end failed, the next try. */
const TELL_AGAIN_MS = 30_000;
/** The container outlives this object's absence from memory this long: several checks. */
const INACTIVE_MS = 10 * 60_000;
const SIGTERM = 15;
/** How it ended, when nothing here saw it. */
const STOPPED = "its container stopped";
/**
 * How long githostd may go without reporting before its container is taken as dead and ended. It
 * reports each minute from a thread of its own; this outlasts the saved folder's restore at a start
 * (bounded at ten minutes), before its first report.
 */
const SILENT_MS = 20 * 60_000;
/**
 * How long githostd may go without asking for work, while githost has work open for it, once it has
 * asked since this start. Its main loop asks every 25 s or so and never waits on a save, a clone or a
 * job (a report can wait minutes behind a save), so silence this long means it's gone. Longer than a
 * save on its way out after a stop nothing here asked for, which githostd bounds at eight minutes, and
 * than a deploy's changeover, which has failed githost's answers to runners for about five minutes while the
 * engine's own read went on; short enough that a wake it took and never answered is offered again
 * (the queue, on the end) before the job's bounds fail it: its boot ask gives up ten minutes after
 * the lease lapsed, two minutes after the take, and the end comes at most a check after this.
 */
const SILENT_BUSY_MS = 10 * 60_000;
/** How it ended, when githostd went silent. */
const SILENT = "githostd stopped reporting, and its container was ended";

/** What's kept between starts: whose it is, and the container up or last up. */
interface LifeRecord {
  readonly of: AgentGithost.Of;
  /** The number of this start. */
  readonly start: number;
  /** A container was started and githost hasn't been told it ended. */
  readonly up: boolean;
  /** When it was started, ms. */
  readonly at: number;
  /** Checks in a row that found no work. */
  readonly idle: number;
  /** Checks since it was asked to stop; null when it hasn't been. */
  readonly stopping: number | null;
  /** Times in a row githost refused this container's runner (401). */
  readonly refused: number;
  /** How the last one failed; null when it exited as it should. */
  readonly failed: string | null;
  /** When it was seen to end, ms; absent until it is, or when the alarm found it gone. */
  readonly endedAt?: number | undefined;
  /**
   * Since when this object has reached githost without a gap, ms; absent while it can't, or before
   * its first check. githostd can't report while githost is away either, so silence counts from here.
   */
  readonly reachedSince?: number | undefined;
  /** Its minutes are charged up to here, ms; absent: none yet, from its start. */
  readonly chargedTo?: number | undefined;
  /**
   * Asked to stop by a person's codespace stop (askStop), not by this object's checks: a session
   * started between that ask and the container's end is cut, and so woken, as for an end nobody asked for.
   */
  readonly visitStop?: true | undefined;
}

/** What it needs of the Durable Object and the platform. */
interface LifePorts {
  readonly container: {
    readonly running: boolean;
    signal(signo: number): void;
    destroy(): Promise<void>;
    monitor(): Promise<void>;
    setInactivityTimeout(ms: number): Promise<void>;
  };
  /** Start it for `of` (container-start.ts), returning once the platform has taken the start. */
  readonly start: (
    of: AgentGithost.Of,
    claude: "key" | "token",
  ) => Promise<void>;
  /** It's gone: the next start starts another (StartOnce.forget). */
  readonly forget: () => void;
  readonly read: () => LifeRecord | undefined;
  readonly write: (record: LifeRecord) => void;
  readonly alarmAt: (ms: number | null) => Promise<void>;
  readonly now: () => number;
  /** The longest one container runs, ms. */
  readonly maxMs: number;
  readonly githost: AgentGithost.Githost;
  /** Whether someone is in the machine now (machine-door.ts): that's work, so it isn't stopped as idle. */
  readonly visiting?: () => boolean;
}

/** How a boot went: up, with how the one before it failed; or not, and whether asking again may help. */
type LifeBooted =
  | { readonly kind: "up"; readonly failed: string | null }
  | { readonly kind: "refused" | "retry"; readonly message: string };

/** What a check hears from githost of the agent. */
interface LifeView {
  readonly busy: boolean;
  /** Since when, ms; null when it isn't. */
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
  readonly stoppedAt: number | null;
  readonly spentAt: number | null;
  /** When githostd was last heard, reporting or asking for work, ms; null when it never has been. */
  readonly seenAt: number | null;
  /** When it last asked for work, ms; null when it never has. */
  readonly askedAt: number | null;
}

const NO_WORK: LifeView = {
  busy: false,
  revokedAt: null,
  retiredAt: null,
  stoppedAt: null,
  spentAt: null,
  seenAt: null,
  askedAt: null,
};

/**
 * Why a container started at `at` should be stopped now, whatever it's doing. Counted from its start
 * when that's later: one started since is there for a stop or a retire, and has to have time for it.
 */
function overdue(view: LifeView, at: number, now: number): string | undefined {
  const past = (since: number | null, ms: number): boolean =>
    since !== null && now - Math.max(since, at) >= ms;
  if (past(view.revokedAt, 0)) return "revoked";
  if (past(view.retiredAt, FINISH_MS)) return "retired";
  if (past(view.stoppedAt, FINISH_MS)) return "stopped";
  if (past(view.spentAt, SPENT_MS)) return "budget-spent";
  return undefined;
}

const textOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);

class ContainerLife {
  readonly #ports: LifePorts;
  #booting: Promise<LifeBooted> | null = null;
  #telling: Promise<boolean> | null = null;

  constructor(ports: LifePorts) {
    this.#ports = ports;
  }

  /** This object came back to memory with its container running: watch it again. */
  async resume(): Promise<void> {
    const record = this.#ports.read();
    if (record === undefined || !this.#ports.container.running) return;
    this.#watch(record.start);
    // A restarted object starts without one; the interception stays in place (Cloudflare's docs).
    await this.#ports.container.setInactivityTimeout(INACTIVE_MS);
  }

  /** Have the container up for `of`. One boot at a time: asks meanwhile share its answer. */
  boot(of: AgentGithost.Of): Promise<LifeBooted> {
    this.#booting ??= this.#boot(of).finally(() => {
      this.#booting = null;
    });
    return this.#booting;
  }

  async #boot(of: AgentGithost.Of): Promise<LifeBooted> {
    const ports = this.#ports;
    const before = ports.read();
    if (ports.container.running && before?.up === true)
      return { kind: "up", failed: before.failed };
    if (before?.up === true && !(await this.#tellEnd(before, STOPPED)))
      return {
        kind: "retry",
        message: "githost didn't hear that the last container ended",
      };
    const [asked, seen] = await Promise.allSettled([
      AgentGithost.spendOf(ports.githost, of),
      this.#view(of),
    ]);
    const view = seen.status === "fulfilled" ? seen.value : undefined;
    if (view === "refused") {
      // Kept where a check keeps it, so a closed account is given up on, and a moment's refusal isn't.
      const refused = (before?.refused ?? 0) + 1;
      ports.write({
        of,
        start: before?.start ?? 0,
        up: false,
        at: before?.at ?? 0,
        idle: 0,
        stopping: null,
        refused,
        failed: before?.failed ?? null,
      });
      return refused >= REFUSED_CALLS
        ? {
            kind: "refused",
            message:
              "githost refused its container: the account it belongs to is closed",
          }
        : { kind: "retry", message: "githost refused its container" };
    }
    if (asked.status === "rejected" || view === undefined) {
      console.error(
        "container boot: may it run",
        of.agentId,
        asked.status === "rejected" ? asked.reason : undefined,
        seen.status === "rejected" ? seen.reason : undefined,
      );
      return {
        kind: "retry",
        message: "githost couldn't check this agent's Claude key and budget",
      };
    }
    const spend = asked.value;
    // Nothing it does would work, so it isn't started, and the person is told why.
    if (!spend.may) return { kind: "refused", message: spend.message };
    // Asked here, where every container starts, because a new one has SPENT_MS of its own: whatever
    // asked for it, such as a job taken and never answered, would otherwise get past the budget. One
    // that's stopping or retiring is started to keep its work, and has FINISH_MS.
    if (
      view.spentAt !== null &&
      view.stoppedAt === null &&
      view.retiredAt === null
    )
      return { kind: "refused", message: "its budget is spent" };
    const refusedKey = await AgentGithost.keyRefused(ports.githost, spend);
    if (refusedKey !== undefined)
      return { kind: "refused", message: refusedKey };
    const failed = before?.failed ?? null;
    const record = {
      of,
      start: (before?.start ?? 0) + 1,
      up: true,
      at: ports.now(),
      idle: 0,
      stopping: null,
      refused: 0,
      failed,
    };
    // Written before the start: an object that dies between them finds it, and tells an end that
    // changes nothing, where one not written would leave a container nobody checks.
    ports.write(record);
    await ports.alarmAt(ports.now() + CHECK_MS);
    try {
      await ports.start(of, spend.kind);
      await ports.container.setInactivityTimeout(INACTIVE_MS);
    } catch (error) {
      ports.forget();
      const why = "the container couldn't start (" + textOf(error) + ")";
      ports.write({ ...record, up: ports.container.running, failed: why });
      return { kind: "retry", message: why };
    }
    this.#watch(record.start);
    return { kind: "up", failed };
  }

  #watch(start: number): void {
    const ended = (failed: string | null): void => {
      void this.#ended(start, failed).catch((error: unknown) => {
        // The alarm tells it: the record still says it's up.
        console.error("container end", start, error);
      });
    };
    this.#ports.container.monitor().then(
      () => {
        ended(null);
      },
      (error: unknown) => {
        ended("its container stopped (" + textOf(error) + ")");
      },
    );
  }

  /** Container `start` is gone, and how. */
  async #ended(start: number, failed: string | null): Promise<void> {
    const record = this.#ports.read();
    // Seen to end already (a silent one, ended by the check, which tells it): nothing to add.
    if (
      record === undefined ||
      record.start !== start ||
      !record.up ||
      record.endedAt !== undefined
    )
      return;
    // One this stopped didn't fail, however it exited.
    const last = {
      ...record,
      failed: record.stopping === null ? failed : null,
      endedAt: this.#ports.now(),
    };
    this.#ports.write(last);
    await this.#tellEnd(last, failed ?? STOPPED);
  }

  /**
   * Tell githost the container is gone; false when it didn't hear, and the alarm tries again. Shared
   * while one is under way, so that none is still on its way when the next container starts.
   */
  #tellEnd(record: LifeRecord, how: string): Promise<boolean> {
    this.#telling ??= this.#tell(record, how).finally(() => {
      this.#telling = null;
    });
    return this.#telling;
  }

  async #tell(record: LifeRecord, how: string): Promise<boolean> {
    const ports = this.#ports;
    ports.forget();
    let heard = false;
    // No answer leaves the count where it was: only an answer says whether githost still refuses.
    let refused = ports.read()?.refused ?? 0;
    try {
      // Cut off, its session is woken to go on; not one whose agent shouldn't be running. A codespace's
      // stop asked for no session's end: one that started meanwhile is cut (repo's cutOff wakes only
      // a running one).
      const unasked = record.stopping === null || record.visitStop === true;
      const view = unasked ? await this.#view(record.of) : NO_WORK;
      const cut =
        unasked &&
        view !== "refused" &&
        view.revokedAt === null &&
        view.retiredAt === null &&
        view.stoppedAt === null &&
        view.spentAt === null;
      const response =
        view === "refused"
          ? undefined
          : await AgentGithost.callAs(
              ports.githost,
              record.of,
              "POST",
              "/api/runner/ended",
              // When it ran: its minutes, charged to its owner's once.
              {
                ...(cut ? { cut: how } : {}),
                ran_start: record.at,
                ran_from: record.chargedTo ?? record.at,
                ran_to: record.endedAt ?? ports.now(),
              },
            );
      await response?.body?.cancel();
      refused =
        response === undefined || response.status === 401 ? refused + 1 : 0;
      // Refused for good, there's nobody to tell.
      heard = response?.ok === true || refused >= REFUSED_CALLS;
    } catch (error) {
      console.error("container end: telling githost", record.of.agentId, error);
    }
    const now = ports.read();
    if (now === undefined || now.start !== record.start) return heard;
    ports.write({ ...now, up: !heard, refused });
    await ports.alarmAt(heard ? null : ports.now() + TELL_AGAIN_MS);
    return heard;
  }

  /**
   * Charge a running container's minutes so far, each CHARGE_MS: its owner sees them as they go, and
   * its end charges only the rest. One call. A charge githost doesn't take is charged with the next.
   */
  async #charge(record: LifeRecord): Promise<void> {
    const ports = this.#ports;
    const from = record.chargedTo ?? record.at;
    const to = ports.now();
    if (to - from < CHARGE_MS) return;
    try {
      const response = await AgentGithost.callAs(
        ports.githost,
        record.of,
        "POST",
        "/api/runner/ran",
        { ran_start: record.at, ran_from: from, ran_to: to },
      );
      await response.body?.cancel();
      if (!response.ok) return;
    } catch (error) {
      console.error("container minutes", record.of.agentId, error);
      return;
    }
    const after = ports.read();
    if (after?.start === record.start) ports.write({ ...after, chargedTo: to });
  }

  /** Whether it's up and asked to stop: a codespace's ShuttingDown. */
  get stopping(): boolean {
    const record = this.#ports.read();
    return record?.up === true && record.stopping !== null;
  }

  /**
   * A person stopped its codespace (program#394) while its agent was asleep: asked to stop as an idle
   * one is (SIGTERM, on which githostd saves and exits), once, and ended STOP_CHECKS later if it's still
   * there. "busy" when githost says its runner has a job open or a session that isn't asleep, or
   * doesn't answer (a stop never ends work: the agent's own stop does that); "down" when it isn't up.
   * A session started after that check is cut, and repo wakes it (#tell). One call.
   */
  async askStop(why: string): Promise<"stopping" | "busy" | "down"> {
    const ports = this.#ports;
    const up = (): LifeRecord | undefined => {
      const r = ports.read();
      return r === undefined ||
        !r.up ||
        this.#booting !== null ||
        !ports.container.running
        ? undefined
        : r;
    };
    const before = up();
    if (before === undefined) return "down";
    if (before.stopping !== null) return "stopping";
    const view = await this.#view(before.of).catch((error: unknown) => {
      console.error("container stop: githost's view", before.of.agentId, error);
      return undefined;
    });
    if (view === undefined || view === "refused" || view.busy) return "busy";
    // Read afresh: it can end, or be asked by its checks, while this awaits.
    const record = up();
    if (record === undefined || record.start !== before.start) return "down";
    if (record.stopping !== null) return "stopping";
    ports.write({ ...record, stopping: 0, visitStop: true });
    console.log(
      JSON.stringify({
        event: "container-stop",
        agent: record.of.agentId,
        why,
      }),
    );
    ports.container.signal(SIGTERM);
    return "stopping";
  }

  async check(): Promise<void> {
    const ports = this.#ports;
    const record = ports.read();
    if (record === undefined || !record.up || this.#booting !== null) {
      if (this.#booting !== null) await ports.alarmAt(ports.now() + CHECK_MS);
      return;
    }
    // Read afresh each time: it can end while this awaits.
    const running = (): boolean => ports.container.running;
    if (!running()) {
      await this.#tellEnd(record, STOPPED);
      return;
    }
    const seen = await this.#view(record.of).catch((error: unknown) => {
      console.error("container check", record.of.agentId, error);
      return undefined;
    });
    const read = ports.read();
    if (read === undefined || read.start !== record.start || !read.up) return;
    // githost answered; a gap (no answer, or a refusal) starts the count again when it next does.
    const reached = seen !== undefined && seen !== "refused";
    const now: LifeRecord = {
      ...read,
      reachedSince: reached ? (read.reachedSince ?? ports.now()) : undefined,
    };
    // Running to the platform, but githostd hasn't been heard for SILENT_MS while githost could hear
    // it (counted from githost's return after an outage, which silences every runner), or hasn't asked
    // for work open for it for SILENT_BUSY_MS: whatever runs there, it isn't githostd taking jobs (seen
    // when everything in it was killed but the platform's view). Its session would be held for its
    // longest stretch, a day, so it's ended, and its session woken.
    const since = (at: number | null): number =>
      ports.now() -
      Math.max(at ?? now.at, now.at, now.reachedSince ?? ports.now());
    if (
      seen !== undefined &&
      seen !== "refused" &&
      now.stopping === null &&
      (since(seen.seenAt) >= SILENT_MS ||
        (seen.busy &&
          seen.askedAt !== null &&
          seen.askedAt >= now.at &&
          since(seen.askedAt) >= SILENT_BUSY_MS))
    ) {
      console.log(
        JSON.stringify({ event: "container-silent", agent: now.of.agentId }),
      );
      const last = { ...now, failed: SILENT, endedAt: ports.now() };
      ports.write(last);
      await ports.container.destroy().catch((error: unknown) => {
        console.error("container silent: ending it", now.of.agentId, error);
      });
      await this.#tellEnd(last, SILENT);
      return;
    }
    const refused = seen === "refused" ? now.refused + 1 : 0;
    // Nothing is stopped on a guess: no answer, or a refusal that may pass, counts as work.
    const view: LifeView =
      refused >= REFUSED_CALLS
        ? { ...NO_WORK, revokedAt: 0 }
        : seen === undefined || seen === "refused"
          ? { ...NO_WORK, busy: true }
          : seen;
    const idle = view.busy || ports.visiting?.() === true ? 0 : now.idle + 1;
    const why =
      overdue(view, now.at, ports.now()) ??
      (ports.now() - now.at >= ports.maxMs
        ? "ran-its-longest"
        : idle >= IDLE_CHECKS
          ? "idle"
          : undefined);
    // Once asked to stop it isn't asked again, nor let off: githostd is on its way out.
    const ask = now.stopping === null && why !== undefined;
    const stopping = ask ? 0 : now.stopping === null ? null : now.stopping + 1;
    ports.write({ ...now, idle, stopping, refused });
    await ports.alarmAt(ports.now() + CHECK_MS);
    await this.#charge(now);
    if (!running()) return;
    if (ask) {
      console.log(
        JSON.stringify({
          event: "container-stop",
          agent: now.of.agentId,
          why,
        }),
      );
      ports.container.signal(SIGTERM);
    } else if (
      stopping !== null &&
      stopping >= (view.revokedAt === null ? STOP_CHECKS : REVOKED_STOP_CHECKS)
    )
      await ports.container.destroy();
  }

  /**
   * Whether the runner has a job open or a session up, and since when its agent shouldn't be running. "refused" is a
   * 401: the owner's account is closed, or looks it for a moment (REFUSED_CALLS). Throws when githost doesn't answer.
   */
  async #view(of: AgentGithost.Of): Promise<LifeView | "refused"> {
    const response = await AgentGithost.callAs(
      this.#ports.githost,
      of,
      "GET",
      "/api/runner",
    );
    if (response.status === 401) {
      await response.body?.cancel();
      return "refused";
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("githost answered " + String(response.status));
    }
    const view: unknown = await response.json();
    const jobs: unknown = Reflect.get(Object(view), "open_jobs");
    const sessions: unknown = Reflect.get(Object(view), "sessions");
    const ends: unknown = Reflect.get(Object(view), "ends");
    const since = (name: string): number | null => {
      const at: unknown = Reflect.get(Object(ends), name);
      return typeof at === "number" ? at : null;
    };
    const at = (name: string): number | null => {
      const ms: unknown = Reflect.get(Object(view), name);
      return typeof ms === "number" ? ms : null;
    };
    return {
      busy:
        jobs !== 0 ||
        !Array.isArray(sessions) ||
        sessions.some(
          (s: unknown) => Reflect.get(Object(s), "state") !== "asleep",
        ),
      revokedAt: since("revoked_at"),
      retiredAt: since("retired_at"),
      stoppedAt: since("stopped_at"),
      spentAt: since("spent_at"),
      seenAt: at("seen_at"),
      askedAt: at("asked_at"),
    };
  }
}

export type { LifeBooted as Booted, LifePorts as Ports, LifeRecord as Record };
export {
  CHARGE_MS,
  CHECK_MS,
  FINISH_MS,
  ContainerLife,
  IDLE_CHECKS,
  INACTIVE_MS,
  REFUSED_CALLS,
  REVOKED_STOP_CHECKS,
  SILENT_BUSY_MS,
  SILENT_MS,
  SPENT_MS,
  STOP_CHECKS,
  TELL_AGAIN_MS,
};
