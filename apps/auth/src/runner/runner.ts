// The runner aspect's wire types: the machines a person or an org registers to run its agents'
// sessions. The owner's object keeps the list and each runner's credential (its hash); the runner's
// job queue is its RunnerQueue, in repo. A `container` runner is githost's own, one for each agent
// that runs in one (program projects/runner/notebooks/hosted.md): nobody registers it, and it speaks
// the same protocol, signed for by the engine Worker.

import * as Caps from "../caps/caps.ts";

/** What a runner is: a computer someone registered, or the container githost runs an agent in. */
const RUNNER_KINDS = ["local", "container"] as const;
type RunnerKind = (typeof RUNNER_KINDS)[number];

/** A runner's name, at most, in characters. */
const MAX_RUNNER_NAME = 100;
/**
 * Most runners any account can register, at the highest an administrator raises its cap to (its own
 * is CapsOps.capOf "runners"): what the lists hold.
 */
const MAX_RUNNERS = Caps.CEILINGS.runners;
/** Accounts on one computer's list, besides whoever registered it. */
const MAX_ALLOWED = 100;
/** Most sessions a runner runs at once. */
const MAX_CAPACITY = 64;
/** A runner's capacity when its owner doesn't say. */
const DEFAULT_CAPACITY = 4;
/** What a container's runner is called, where a session says where it runs. */
const CONTAINER_NAME = "githost container";
/** What a start names to run in githost's own container rather than on a computer. */
const CONTAINER_RUNNER = "githost";
/** A runner with no socket is online when it called within this long. */
const ONLINE_MS = 3 * 60_000;
/**
 * A runner's lastUsedAt is written at most this often: unlike a token's (Credential.TOUCH_MS), it's
 * how a runner is seen online, so it moves well within ONLINE_MS.
 */
const SEEN_MS = 60_000;

/** A runner as its owner sees it. */
interface RunnerView {
  readonly id: string;
  readonly name: string;
  readonly kind: RunnerKind;
  readonly capacity: number;
  readonly createdAt: number;
  readonly createdBy: number;
  readonly lastUsedAt: number | null;
  /** Whether githost can reach it now (`isOnline`). */
  readonly online: boolean;
  readonly revokedAt: number | null;
}

/** A runner's address: its owner's account and its id (its RunnerQueue is `r<id>`). */
interface RunnerRef {
  readonly accountId: number;
  readonly id: string;
}

/** What defines a runner. Its credential is kept only as its hash (credential.ts `hash`). */
interface RunnerDef extends RunnerRef {
  readonly name: string;
  readonly kind: RunnerKind;
  readonly capacity: number;
  /** SHA-256 of its credential, hex; null for a container, which has none. */
  readonly hash: string | null;
  /** The one agent a container is for; null for a computer. */
  readonly agentId: number | null;
  /** The person who registered it, or first started the container's agent. */
  readonly createdBy: number;
}

interface RunnerVal extends RunnerDef {
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  /** Whether its socket is open, as its queue last said, and since when; null: it never had one. */
  readonly link: { readonly open: boolean; readonly at: number } | null;
}

/** The SQL row: its kind as text, checked on the way out. */
type RunnerRow = {
  readonly accountId: number;
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly capacity: number;
  readonly hash: string | null;
  readonly agentId: number | null;
  readonly createdBy: number;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  readonly linked: number | null;
  readonly linkedAt: number | null;
};

function isRunnerKind(value: unknown): value is RunnerKind {
  return RUNNER_KINDS.some((kind) => kind === value);
}

/** A row as a runner; a row that doesn't decode throws rather than pass for one. */
function fromRunnerRow(row: RunnerRow): RunnerVal {
  if (!isRunnerKind(row.kind)) throw new Error("runner row: malformed kind");
  return {
    accountId: row.accountId,
    id: row.id,
    name: row.name,
    kind: row.kind,
    capacity: row.capacity,
    hash: row.hash,
    agentId: row.agentId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    link:
      row.linked === null || row.linkedAt === null
        ? null
        : { open: row.linked === 1, at: row.linkedAt },
  };
}

/**
 * Whether a runner is online at `now`: its socket is open; or, for a githostd that polls instead, it
 * called within ONLINE_MS, and since its socket closed if it ever had one.
 */
function isOnline(
  runner: Pick<RunnerVal, "lastUsedAt" | "link">,
  now: number,
): boolean {
  const { lastUsedAt, link } = runner;
  if (link?.open === true) return true;
  return (
    lastUsedAt !== null &&
    now - lastUsedAt < ONLINE_MS &&
    lastUsedAt > (link?.at ?? -1)
  );
}

/** A runner as its owner sees it at `now`: never its hash. */
function viewOfRunner(runner: RunnerVal, now: number): RunnerView {
  return {
    id: runner.id,
    name: runner.name,
    kind: runner.kind,
    capacity: runner.capacity,
    createdAt: runner.createdAt,
    createdBy: runner.createdBy,
    lastUsedAt: runner.lastUsedAt,
    online: isOnline(runner, now),
    revokedAt: runner.revokedAt,
  };
}

/**
 * Where an owned agent's live session runs, at its owner: what pick counts a runner's load by. The
 * session aspect writes it as a session starts and ends (RunnerSql `place`). A type, so it is a row.
 */
type RunnerPlacement = {
  readonly accountId: number;
  readonly agentId: number;
  readonly runnerId: string;
  readonly since: number;
};

/** A runner with its load, as pick weighs it. */
interface RunnerLoad {
  readonly runner: RunnerVal;
  /** The owner's agents with a live session on it. */
  readonly live: number;
}

/** GET /runners. */
interface RunnerList {
  readonly runners: readonly RunnerView[];
}

/** POST /runners. */
interface RunnerCreateBody {
  readonly name: string;
  /** Only a computer is registered: githost makes its containers' runners itself. */
  readonly kind: "local";
  /** Null: DEFAULT_CAPACITY. */
  readonly capacity: number | null;
}

/** POST /runners' answer: the credential is shown once. */
interface RunnerCreated {
  readonly runner: RunnerView;
  readonly token: string;
}

/** PUT /runners/:id/capacity. */
interface RunnerCapacity {
  readonly capacity: number;
}

/** POST /runner/verify's answer: runner claims for its RunnerQueue, and whose it is. */
/**
 * POST /runner/start-secrets's answer, to api for the engine: the agent the container's claim names, its
 * owner, and what its start's codespace secrets are chosen by (Session.StartOf, read at the agent now).
 */
interface RunnerStartSecrets {
  readonly agentId: number;
  readonly ownerId: number;
  readonly personId: number;
  /** Who caps its role, nearest first (Session.StartOf). */
  readonly chain: readonly number[];
  readonly repo: string | null;
  readonly remoteControl: boolean;
  readonly remoteControlBy: number | null;
}

interface RunnerVerified {
  /** The runner claims (lib's claims, iss auth), audience the runner's RunnerQueue. */
  readonly seal: string;
  readonly runner: string;
  readonly ownerId: number;
}

/** One account on a computer's list: who may start agents there besides whoever registered it. */
type RunnerAllowed = {
  readonly allowedId: number;
  readonly addedBy: number;
  readonly addedAt: number;
};

/** GET /runners/:id/allowed: the list, and whoever registered it, who's always on it. */
interface RunnerAllowedList {
  readonly createdBy: number;
  readonly allowed: readonly RunnerAllowed[];
}

/** A change to a computer's list, as it's recorded: who, through what (a token's id, or "session"), when. */
interface RunnerAllowedChange {
  readonly allowedId: number;
  readonly change: "added" | "removed";
  readonly changedBy: number;
  readonly through: string;
  readonly at: number;
}

/**
 * Whether `by` may start agents on a computer: whoever registered it, someone on its list, or an agent
 * of the owner's whose own session runs there (`beside`, its runner), starting helpers beside itself.
 * Being chosen for a computer is the owner's choice, and its helpers live with it; an agent anywhere
 * else, the owner's own in a container included, needs the list.
 */
function mayStartOn(
  runner: RunnerVal,
  by: number,
  listed: (runnerId: string) => boolean,
  beside: string | undefined,
): boolean {
  return runner.createdBy === by || listed(runner.id) || runner.id === beside;
}

/** POST /runners/pick. */
interface RunnerPickBody {
  /** The agent whose session starts. */
  readonly agentId: number;
  /** Who's starting it, a person or an agent: a computer takes only those its list allows. */
  readonly by: number;
  /**
   * The runner asked for, or the one a resumed or renewed session ran on; null: a container when the
   * owner has a Claude key, else the least loaded computer online that `by` may start agents on.
   */
  readonly runner: string | null;
}

/** A container's runner, as its RunnerQueue's row needs it beside the job's agent and owner. */
interface RunnerContainer {
  readonly runnerId: string;
  readonly ownerType: "User" | "Organization";
  readonly name: string;
}

/** POST /runners/pick's answer. */
type RunnerPick =
  | {
      readonly picked: true;
      readonly id: string;
      readonly name: string;
      readonly capacity: number;
      /** The owner's agents with a live session on it. */
      readonly live: number;
      readonly seenAt: number | null;
      readonly online: boolean;
      /** For a container: what its RunnerQueue is constructed with. Null for a computer. */
      readonly container: RunnerContainer | null;
    }
  | { readonly picked: false; readonly why: "none" | "full" | "offline" }
  | {
      /** `githost` asked for, and its container can't be had: containers off, or no Claude key. */
      readonly picked: false;
      readonly why: "no-container";
      readonly because: "off" | "no-key";
      /** The owner's login, who can add a key. */
      readonly owner: string;
      readonly ownerType: "User" | "Organization";
    }
  | {
      readonly picked: false;
      readonly why: "not-allowed";
      /** The computer's name, and the login of the person whose it is; null for an organization's. */
      readonly name: string;
      readonly owner: string | null;
    };

/** How a runner stands, as pick answers it. */
function pickedOf(
  load: RunnerLoad,
  now: number,
  container: RunnerContainer | null = null,
): RunnerPick {
  const seenAt = load.runner.lastUsedAt;
  return {
    picked: true,
    id: load.runner.id,
    name: load.runner.name,
    capacity: load.runner.capacity,
    live: load.live,
    seenAt,
    online: isOnline(load.runner, now),
    container,
  };
}

/**
 * The runner a start that names none goes to (the gateway's pick): an online one with room, the one
 * with the most room, then the most recently seen; else the most recently seen, online or not, full
 * or not, because its queue holds the start until it has a place. Ties go to the lower id. Only an
 * owner with no runner gets none.
 */
function chooseRunner(loads: readonly RunnerLoad[], now: number): RunnerPick {
  const online = (l: RunnerLoad): boolean => isOnline(l.runner, now);
  const roomy = (l: RunnerLoad): boolean =>
    online(l) && l.live < l.runner.capacity;
  const room = (l: RunnerLoad): number => l.runner.capacity - l.live;
  const seen = (l: RunnerLoad): number => l.runner.lastUsedAt ?? -1;
  const best = [...loads].sort((x, y) => {
    if (roomy(x) !== roomy(y)) return roomy(x) ? -1 : 1;
    if (roomy(x) && room(x) !== room(y)) return room(y) - room(x);
    if (seen(x) !== seen(y)) return seen(y) - seen(x);
    return x.runner.id < y.runner.id ? -1 : 1;
  })[0];
  return best === undefined
    ? { picked: false, why: "none" }
    : pickedOf(best, now);
}

export type {
  RunnerRef as Ref,
  RunnerDef as Def,
  RunnerVal as Val,
  RunnerRow as Row,
  RunnerPlacement as Placement,
  RunnerLoad as Load,
  RunnerKind as Kind,
  RunnerView as View,
  RunnerList as List,
  RunnerCreateBody as CreateBody,
  RunnerCreated as Created,
  RunnerCapacity as Capacity,
  RunnerStartSecrets as StartSecrets,
  RunnerVerified as Verified,
  RunnerContainer as Container,
  RunnerPickBody as PickBody,
  RunnerPick as Pick,
  RunnerAllowed as Allowed,
  RunnerAllowedList as AllowedList,
  RunnerAllowedChange as AllowedChange,
};
export {
  MAX_ALLOWED,
  mayStartOn,
  CONTAINER_NAME,
  CONTAINER_RUNNER,
  DEFAULT_CAPACITY,
  MAX_CAPACITY,
  MAX_RUNNER_NAME,
  MAX_RUNNERS,
  ONLINE_MS,
  SEEN_MS,
  RUNNER_KINDS,
  chooseRunner as choose,
  fromRunnerRow as fromRow,
  pickedOf,
  isRunnerKind as isKind,
  isOnline,
  viewOfRunner as viewOf,
};
