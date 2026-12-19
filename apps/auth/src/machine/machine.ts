// The machine aspect's types: a person's own machine that their agents run on, connected through
// githost's plugin with no runner, and the person's answer for what leaves it (requirements §7).
// The session such an agent runs is the session aspect's (a Session whose runner is
// `machine:<id>`); this aspect keeps which machine, and whether its transcript may come up.

/** What the person said about a machine's transcripts: up to githost, kept on it, or not yet asked. */
type MachineAnswer = "githost" | "machine" | "unasked";

/** A machine as the plugin names it: a stable id it keeps, and the name a person knows it by. */
interface MachineRef {
  readonly id: string;
  readonly name: string;
}

/** A person's machine, as their own object keeps it. */
type MachineVal = {
  readonly machineId: string;
  readonly name: string;
  readonly answer: MachineAnswer;
  readonly askedAt: number;
  readonly answeredAt: number | null;
};

/** An agent's session on a machine, as its own object keeps it. */
type MachineSession = {
  readonly session: string;
  readonly machineId: string;
  readonly name: string;
  readonly transcripts: MachineAnswer;
  /** Whose machine it is, so who answers for it (askedOf); null on a session from before that was kept. */
  readonly askedId: number | null;
};

/** POST /session/machine: the agent itself, from the plugin, as a session starts on a machine. */
interface MachineBeginBody {
  /** Claude Code's own session id: a resumed conversation names the same one, and is the same run. */
  readonly nativeId: string;
  readonly machine: MachineRef;
}

/** Its answer: the run, and whether its transcript may go up now. */
interface MachineBegun {
  readonly session: string;
  readonly transcripts: MachineAnswer;
  /** The live run for this conversation was found, not started. */
  readonly again: boolean;
}

/** POST /session/machine/end: the plugin's session ended (`ended`), or it went away (`away`). */
interface MachineEndBody {
  readonly session: string;
  readonly how: "ended" | "away";
}

/** POST /machines/ask, at the person's object: one of their agents connected from a machine. */
interface MachineAskBody {
  readonly machine: MachineRef;
}

interface MachineAsked {
  readonly answer: MachineAnswer;
}

/** PUT /machines/:id: the person's answer. */
interface MachineAnswerBody {
  readonly answer: "githost" | "machine";
}

/**
 * A machine one of the agent's kept sessions ran on, as the person asked about it sees it on the
 * agent's page: their answer as its sessions last had it, and their choice for this agent alone.
 */
type MachineChoice = {
  readonly machineId: string;
  readonly name: string;
  readonly transcripts: MachineAnswer;
  /** Their answer for this agent alone, in place of the machine's; null where they gave none. */
  readonly choice: "githost" | "machine" | null;
};

/** GET /machine-choices, at an agent's object: the machines the caller answers for there. */
interface MachineChoices {
  readonly machines: readonly MachineChoice[];
}

/** PUT /machine-choices/:id: the answer for this agent alone, or null to follow the machine's. */
interface MachineChoiceBody {
  readonly answer: "githost" | "machine" | null;
}

/** GET /machines: the person's machines, those still waiting for their answer first. */
interface MachineList {
  readonly machines: readonly MachineVal[];
}

/** A machine id: what the plugin makes (a UUID), or anything as plain. */
const MACHINE_ID = /^[A-Za-z0-9-]{8,64}$/;
/** A machine's name, as a person reads it: its host name, cut to this. */
const MAX_NAME = 100;
/** Claude Code's session ids are UUIDs; anything as plain and as short is taken. */
const NATIVE_ID = /^[A-Za-z0-9-]{8,64}$/;
/** The runner a machine's session names. */
const RUNNER_PREFIX = "machine:";
/** Machines one person keeps; past it, the oldest unasked goes, else the oldest. */
const MAX_MACHINES = 100;

const ANSWERS: readonly MachineAnswer[] = ["githost", "machine", "unasked"];

function isAnswer(value: unknown): value is MachineAnswer {
  return (
    typeof value === "string" && (ANSWERS as readonly string[]).includes(value)
  );
}

/** The runner a session on this machine names. */
function runnerOf(machineId: string): string {
  return RUNNER_PREFIX + machineId;
}

/** Is this the runner of a session on a person's own machine, started by its agent through the plugin? */
function onMachine(runner: string): boolean {
  return runner.startsWith(RUNNER_PREFIX);
}

export type {
  MachineAnswer as Answer,
  MachineRef as Ref,
  MachineVal as Val,
  MachineSession as Session,
  MachineBeginBody as BeginBody,
  MachineBegun as Begun,
  MachineEndBody as EndBody,
  MachineAskBody as AskBody,
  MachineAsked as Asked,
  MachineAnswerBody as AnswerBody,
  MachineList as List,
  MachineChoice as Choice,
  MachineChoices as Choices,
  MachineChoiceBody as ChoiceBody,
};
export {
  MACHINE_ID,
  MAX_MACHINES,
  MAX_NAME,
  NATIVE_ID,
  isAnswer,
  onMachine,
  runnerOf,
};
