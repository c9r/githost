// The RunnerQueue Domain's contract (program design/runner-queue.md, ../runner-queue-domain.md):
// one per registered runner, holding the runner row, its jobs and their leases, its view of the
// sessions on it, the folders it last reported, and the outbox of session moves for Account.
//
// Two kinds of shape live here. What the runner itself speaks (Job, JobResult, Report,
// ReportAnswer, KeptWork) is the gateway's wire exactly (apps/gateway/src/runners/runners.ts),
// snake_case included, because crates/runner speaks it and changing it is runner-server's call.
// githost's own side (the row, enqueue, the session view, the moves) is keyed by account ids.

import type { AgentImage } from "@githost/lib/agent-image";
import type { RanOn } from "@githost/lib/agent-model";
import type { AgentSize } from "@githost/lib/agent-size";
import type { JobDevcontainer } from "@githost/lib/devcontainer";
import type { MachineState } from "@githost/lib/machine-state";
import type { DomainStub } from "@githost/lib/domain-fetch";

/** The address of a RunnerQueue: its runner's id. */
interface RunnerQueueRef {
  readonly runnerId: string;
}

/**
 * What a runner is: a computer somebody registered (`local`), or a container githost starts for one
 * agent when a job waits (`container`; program projects/runner/notebooks/hosted.md).
 */
const RUNNER_KINDS = ["local", "container"] as const;
type RunnerKind = (typeof RUNNER_KINDS)[number];

/** Most sessions a runner runs at once. */
const MAX_CAPACITY = 64;

/** `POST /`: the runner as its owner registers it. The owner is the person or org on the row. */
interface RunnerQueueDef extends RunnerQueueRef {
  readonly ownerId: number;
  readonly ownerType: "User" | "Organization";
  readonly name: string;
  readonly kind: RunnerKind;
  /** 1 to MAX_CAPACITY. */
  readonly capacity: number;
}

interface RunnerQueueVal extends RunnerQueueDef {
  /** The one agent a `container` runner runs; null for a registered computer. */
  readonly agentId: number | null;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly seenAt: number | null;
  /** When it last asked for work, ms; null if it never has. */
  readonly askedAt: number | null;
  readonly diskFree: number | null;
  /** Whether it can keep a budget, as it last reported; null until it has. */
  readonly budgets: boolean | null;
  /** A container's size, as the last start that chose one asked; null for the engine's default. */
  readonly size: AgentSize | null;
  /** A container's image, as the last start that chose one asked; null for the engine's default. */
  readonly image: AgentImage | null;
  /** A self-hosted runner's: when its socket last closed with none left, ms; null if it never has. */
  readonly leftAt: number | null;
  /** How it left then: githostd said it was shutting down, or the socket dropped or went silent. */
  readonly leftHow: LeftHow | null;
  /**
   * What stands on a self-hosted runner, as githostd last said it, a sentence each: a permission mode
   * it replaced, say, or a folder Claude Code doesn't trust. Empty when nothing does or it hasn't said.
   */
  readonly conditions: readonly string[];
  /** Its container's machine as its agent's Account was last told; null before any was. */
  readonly machineState: MachineState | null;
  /** The idle timeout told with it, in minutes: 0 never; null: githostd didn't say. */
  readonly machineIdleMinutes: number | null;
}

/** How a self-hosted runner's socket closed: §8's `ShuttingDown`/`Shutdown`, or `Failed`. */
type LeftHow = "shutdown" | "failed";

function runnerQueueObjectName(ref: RunnerQueueRef): string {
  return "r" + ref.runnerId;
}

const JOB_KINDS = [
  "start",
  "wake",
  "fresh",
  "stop",
  "retire",
  "resume",
  "remove",
  /**
   * A person's visit to an asleep agent's machine (program#394, "Wake its machine"): the container up, its
   * folder restored and githostd's machine door served, with no Claude started. The session stays asleep.
   */
  "open",
] as const;
type JobKind = (typeof JOB_KINDS)[number];

/** A goal: an issue (a number in a repository), an issue file (a path in one), or words alone; either of the first two may carry words too. */
type Goal =
  | {
      readonly repo: string;
      readonly number: number;
      readonly text?: string | undefined;
    }
  | {
      readonly repo: string;
      readonly path: string;
      readonly text?: string | undefined;
    }
  | { readonly text: string };

/** The agent a job is for, as the runner needs it: its login names its folder, and name and email are its git identity. With a budget, it runs only where githost's plugin can keep it; with `remote_control`, under Remote Control. */
interface JobAgent {
  readonly login: string;
  readonly name: string;
  readonly email: string;
  readonly budget: boolean;
  /**
   * Its sessions run under Remote Control, as its owner (a person) chose: the runner starts them so the
   * owner can talk to them from the Claude app, on the owner's Claude login. Absent: they don't.
   */
  readonly remote_control?: true | undefined;
  /** The model its session runs on and its effort, in its harness's own words. Absent: the runner's own setting. */
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
}

/** One repository's work at a session's end, as the runner kept it (or couldn't). */
interface KeptWork {
  readonly repo: string;
  /** The repository on githost, `owner/name`: from the URL the runner pushed to. */
  readonly repository?: string | undefined;
  readonly ref?: string | undefined;
  readonly sha?: string | undefined;
  readonly result?: "nothing" | "skipped" | "failed" | undefined;
  readonly notes?: readonly string[] | undefined;
}

/**
 * What a role's program gives its agents beyond githost's own: `.githost/settings.json` (Claude Code
 * settings) and `.githost/mcp.json`'s `mcpServers`, read with its guide at the same commit. The
 * runner lays them under its own (crates/githostd/src/kit.rs). Never a secret: they're files in a
 * repository.
 */
interface JobKit {
  readonly settings?: { readonly [key: string]: unknown } | undefined;
  readonly mcpServers?: { readonly [name: string]: unknown } | undefined;
}

/** A kit's most bytes, as JSON: a program's settings and servers are a few lines each. */
const MAX_KIT = 32 * 1024;

/** A job as the runner takes it (the runner's wire). */
interface Job {
  readonly id: string;
  readonly kind: JobKind;
  readonly agent: JobAgent;
  readonly session: string;
  readonly ends?: string | undefined;
  /** githost's own note on a renewal: the session it ends was asleep when it was asked for. */
  readonly ends_asleep?: true | undefined;
  readonly resumes?: string | undefined;
  readonly native_id?: string | undefined;
  readonly goal?: Goal | undefined;
  readonly message?: string | undefined;
  readonly repos?:
    | readonly { readonly url: string; readonly dir?: string | undefined }[]
    | undefined;
  /** Whose act queued it; none for a wake a delivery asked for. */
  readonly by?: string | undefined;
  /** A remove's: the folder to remove, relative to the agent's folder (`<root>/<login>`), inside it. */
  readonly path?: string | undefined;
  /** A remove's: the account of whoever asked, who hears its answer. */
  readonly by_id?: number | undefined;
  readonly transcripts?: false | undefined;
  /** A wake's: how its container stopped in the middle of its work, in words (boot/cut-ops.ts). */
  readonly cut?: string | undefined;
  /** A start's, renew's or resume's in a role whose program gives one. */
  readonly kit?: JobKit | undefined;
  /**
   * A start's, renew's or resume's whose goal's repository has a devcontainer.json (lib's
   * devcontainer.ts), read as it was asked: githostd applies it in the container, and keeps it with the
   * agent's folder for the wakes after.
   */
  readonly devcontainer?: JobDevcontainer | undefined;
  /**
   * A start's, renew's, resume's or wake's: the machine's idle timeout as githost sets it, in minutes
   * (jobs/idle-timeout.ts), set as the job is taken and never stored: 0, never shut down for idleness;
   * absent, githostd's own default. GitHub's codespace field.
   */
  readonly idle_timeout_minutes?: number | undefined;
  readonly lease_until: number;
}

/** What a job asks, before it is queued. */
type JobSpec = Omit<Job, "id" | "lease_until" | "idle_timeout_minutes">;

/** `POST /jobs`: a job, and the ids githost keys it by. The row's owner must be `ownerId`. */
interface EnqueueBody {
  readonly spec: JobSpec;
  readonly agentId: number;
  /** The agent's owner: checked against the runner row's owner. */
  readonly ownerId: number;
  /**
   * For a `container` runner, which nobody registers: what its queue is made from when this is its
   * first job. It's the agent's alone. Once the queue exists only its `size` and `image` are taken, and only from auth.
   */
  readonly container?: ContainerDef | undefined;
}

/** A `container` runner's own part of its row; the rest is the job's agent and owner. */
interface ContainerDef extends RunnerQueueRef {
  readonly ownerType: "User" | "Organization";
  readonly name: string;
  /** The size its start asked for, kept from then on; absent keeps what it has. */
  readonly size?: AgentSize | undefined;
  /** The image its start asked for, kept from then on; absent keeps what it has. */
  readonly image?: AgentImage | undefined;
  /**
   * The least size its start needs (a devcontainer's hostRequirements): the size it has, or `size`, is
   * raised to it, and never lowered by it.
   */
  readonly sizeAtLeast?: AgentSize | undefined;
}

type EnqueueRefusal =
  | "revoked"
  | "wrong-owner"
  | "wrong-agent"
  | "jobs-full"
  | "sessions-full"
  | "busy"
  | "no-session"
  | "session-exists"
  | "ended"
  | "no-plugin";

/** 201 `{ jobId }`; a refusal is 409 with its type. */
interface EnqueueAnswer {
  readonly jobId: string;
}

/** `POST /jobs/take`: the next job, leased, or null. No wait: the channel says when to take. */
interface TakeAnswer {
  readonly job: Job | null;
}

/** The runner's answer to a job (the runner's wire). */
interface JobResult {
  readonly ok: boolean;
  readonly native_id?: string | undefined;
  readonly workdir?: string | undefined;
  /** The session's Remote Control link (isRemoteControlUrl), when it runs under it and has one. */
  readonly remote_control_url?: string | undefined;
  readonly error?: string | undefined;
  readonly resumed?: boolean | undefined;
  readonly why?: string | undefined;
  readonly kept?: readonly KeptWork[] | undefined;
  readonly swept?:
    | readonly { readonly pid: number; readonly command: string }[]
    | undefined;
  readonly reclaimed?:
    | { readonly bytes: number; readonly path: string }
    | undefined;
  /** A remove's: whether its saved home was saved again without the folder; false says `why`. */
  readonly saved?: boolean | undefined;
  /**
   * A renewal's (`fresh`) old session, as its runner answered for it: ended there, or not on that
   * runner at all. Absent when the runner never said: no answer (a lease that lapsed, a boot given
   * up), or an answer that failed before it got that far. Only a runner that says it ended the old
   * session has renewed it; otherwise it may still run.
   */
  readonly ended?: RenewedOld | undefined;
}

/** What a renewal's runner did with the old session (JobResult.ended). */
type RenewedOld =
  | { readonly kind: "ended"; readonly kept?: readonly KeptWork[] | undefined }
  | { readonly kind: "not-here" };

const SESSION_STATES = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
] as const;
type SessionState = (typeof SESSION_STATES)[number];

/** A session as its runner's queue sees it. */
interface QueueSession {
  readonly id: string;
  readonly agentId: number;
  readonly state: SessionState;
  readonly nativeId: string | null;
  readonly since: number;
  readonly why: string | null;
}

interface StoredJob {
  readonly id: string;
  readonly kind: JobKind;
  readonly agentId: number;
  readonly session: string;
  readonly state: "queued" | "leased" | "done";
  readonly tries: number;
  readonly createdAt: number;
  readonly doneAt: number | null;
  readonly result: JobResult | null;
  readonly spec: JobSpec;
}

/** `POST /jobs/:id/ack`: the job as done. 404 if it isn't this runner's. */
interface AckAnswer {
  readonly job: StoredJob;
}

/** `PUT /sessions/:id/state`. */
interface StateBody {
  readonly state: "running" | "asleep";
  /** Asleep because its last turn failed for good, and how. Absent: it finished what it was doing. */
  readonly why?: string | undefined;
  /**
   * Asleep, with no why, because its turn met its owner's Claude limit: when that resets (ms, the
   * limit's resetsAt). The agent isn't woken before it, and is woken then.
   */
  readonly until?: number | undefined;
  /**
   * Asleep because its machine stopped in the middle of its turn (cause `machine-stopped`): the queue
   * wakes it to carry on, as it does a container's cut off (cut-ops.ts).
   */
  readonly machineStopped?: true | undefined;
}

/** `GET /sessions/:id/agent`: the agent whose session it is (ended ones too, while kept). */
interface SessionAgentAnswer {
  readonly agentId: number;
}

/** The runner's reconcile (the runner's wire). */
interface Report {
  readonly sessions: readonly {
    readonly session: string;
    readonly agent: string;
    readonly native_id?: string | undefined;
    /** Its Remote Control link (isRemoteControlUrl), once it has one: a link can come after the start's ack. */
    readonly remote_control_url?: string | undefined;
    /** What its newest answer really ran on, once a turn has said. */
    readonly ran?: RanOn | undefined;
    readonly state: "running" | "asleep" | "ended";
    readonly why?: string | undefined;
  }[];
  readonly folders: readonly {
    readonly agent: string;
    readonly bytes: number;
  }[];
  readonly disk_free?: number | undefined;
  /** The filesystem's whole size, as githostd reads it; left out, the size's nominal disk. */
  readonly disk_total?: number | undefined;
  /** It has githost's plugin, which counts what an agent spends and stops it at its budget. */
  readonly budgets: boolean;
  /** What stands on it, a sentence each (RunnerQueueVal's `conditions`); left out, none. */
  readonly conditions?: readonly string[] | undefined;
  /**
   * A container's machine, as its githostd says: said with every report, and told on only when it
   * changes. Absent from a githostd older than it: it reports, so it's up.
   */
  readonly machine?:
    | {
        readonly state: "Starting" | "Available" | "ShuttingDown";
        /** The idle timeout it runs with: 0 never shuts for idleness. */
        readonly idle_timeout_minutes: number | null;
      }
    | undefined;
}

/**
 * `POST /ended`: the container is gone, from the engine alone. Apart from the report, which code in the
 * container can send: a `cut` starts the container again.
 */
interface EndedBody {
  /** Nobody asked it to end: how it did. What was running was cut off. */
  readonly cut?: string | undefined;
  /**
   * When the container started and ended, in ms: its minutes, charged once to its owner's minutes
   * (CI's), keyed by its start. Absent from an engine that doesn't say: nothing is charged.
   */
  readonly ran?: Ran | undefined;
}

/**
 * A stretch of a container's run, in ms: it started at `start`, and this charges `from` to `to`.
 * Charged each hour while it runs (POST /ran) and the rest as it ends (POST /ended).
 */
interface Ran {
  readonly start: number;
  readonly from: number;
  readonly to: number;
}

/**
 * A Remote Control link as Claude Code prints it: `https://claude.ai/code/<id>`, the id letters,
 * digits, `_` and `-`. Anything else a runner says is dropped, never shown or followed.
 */
const REMOTE_CONTROL_URL = /^https:\/\/claude\.ai\/code\/[A-Za-z0-9_-]{1,200}$/;

function isRemoteControlUrl(value: unknown): value is string {
  return typeof value === "string" && REMOTE_CONTROL_URL.test(value);
}

/** Most sessions and folders one report may carry (413 past it). */
const REPORT_MAX_SESSIONS = 200;
const REPORT_MAX_FOLDERS = 500;

interface ReportAnswer {
  readonly stop: readonly string[];
  readonly unknown: readonly string[];
}

/** An agent's folder on the runner, as it last reported it: its size, and when it said so (ms). */
interface Folder {
  readonly agent: string;
  readonly bytes: number;
  readonly at: number;
}

/** `GET /`: the runner, its live sessions, its folders and its newest jobs. */
interface ViewAnswer {
  readonly runner: RunnerQueueVal;
  readonly sessions: readonly QueueSession[];
  readonly folders: readonly Folder[];
  readonly jobs: readonly StoredJob[];
  /** Jobs queued or leased, not done: with none, and no session up, the runner has nothing to do. */
  readonly openJobs: number;
  /** Done jobs at or before this (ms) may be gone. */
  readonly jobsPrunedBefore: number | null;
  /** When the runner last asked for work (ms); null if it never has. */
  readonly askedAt: number | null;
  /** A self-hosted runner's: whether its socket is open now (link-ops.ts). A container's is false. */
  readonly online: boolean;
}

interface CapacityBody {
  readonly capacity: number;
}

/** A frame on `GET /channel`'s WebSocket: there's something to take. */
/**
 * What the queue says down a socket. `ready`: api's take channel, which then takes over HTTP. `job`: a
 * self-hosted runner's own socket (`GET /socket`), the job itself, leased to it while it's connected.
 */
type ChannelFrame =
  | { readonly kind: "ready"; readonly queued: number }
  | { readonly kind: "job"; readonly job: Job };

/** What a client needs to call a RunnerQueue (backend-client): the namespace, and the caller's seal (the owner's, the runner's, or a service's for this call). */
interface RunnerQueueDomainAccess {
  /** The namespace binding, as far as the client uses it (env.RunnerQueueDomain satisfies it). */
  readonly RunnerQueueDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
}

export type {
  RunnerQueueDomainAccess as DomainAccess,
  RunnerQueueRef as Ref,
  RunnerQueueDef as Def,
  RunnerQueueVal as Val,
  RunnerKind,
  JobKind,
  Goal,
  JobAgent,
  JobKit,
  KeptWork,
  Job,
  JobSpec,
  ContainerDef,
  EnqueueBody,
  EnqueueRefusal,
  EnqueueAnswer,
  TakeAnswer,
  JobResult,
  RenewedOld,
  SessionState,
  QueueSession,
  StoredJob,
  AckAnswer,
  StateBody,
  SessionAgentAnswer,
  EndedBody,
  Ran,
  Folder,
  Report,
  ReportAnswer,
  ViewAnswer,
  CapacityBody,
  ChannelFrame,
  LeftHow,
};
export {
  JOB_KINDS,
  MAX_CAPACITY,
  MAX_KIT,
  REPORT_MAX_FOLDERS,
  REPORT_MAX_SESSIONS,
  RUNNER_KINDS,
  SESSION_STATES,
  isRemoteControlUrl,
  runnerQueueObjectName as objectName,
};
