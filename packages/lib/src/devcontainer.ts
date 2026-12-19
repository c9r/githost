// devcontainer.json, read as GitHub Codespaces reads it, for an agent's machine (its codespace): where it's
// found, what it says, and what of it githost honors. auth reads it at an agent's start from its goal's
// repository (repo's devcontainer route), and this turns the text into what crosses to githostd on the
// start job (`JobDevcontainer`) and the size the container starts at. githostd applies the rest inside
// the container: env, features and lifecycle commands (program projects/platform/notebooks/codespaces.md,
// "devcontainer.json"; runner's devcontainer.md).
//
// Read once, at a start, as Codespaces reads it at creation: a change applies at the next start, as a
// change applies on GitHub at the next rebuild.
//
// What isn't honored is said, one plain line each, in `notes`, which githostd writes to the codespace's
// creation log (what `gh codespace logs` reads). A file that doesn't parse, or breaks the spec's shape,
// starts the machine on githost's image with nothing of it applied and a note saying why: GitHub's
// recovery container. Pure, but for the hash.

import type { AgentSize } from "./agent-size.ts";
import type { AgentImage } from "./agent-image.ts";
import { sizeMeeting, type HostRequirements } from "./codespace-machines.ts";

/** Where Codespaces looks first, in order (GitHub's docs, "Introduction to dev containers"). */
const DEVCONTAINER_PATHS = [
  ".devcontainer/devcontainer.json",
  ".devcontainer.json",
] as const;
/** The folder whose subfolders each may hold a named one: `.devcontainer/<name>/devcontainer.json`. */
const DEVCONTAINER_FOLDER = ".devcontainer";
const FILE = "devcontainer.json";

/** The most bytes of the file read, and of what crosses on the job (a kit's cap, runner-queue.ts MAX_KIT). */
const MAX_DEVCONTAINER = 32 * 1024;

/** A lifecycle command as the spec has it: a shell line, a program and its arguments, or several at once by name. */
type DevcontainerCommand =
  | string
  | readonly string[]
  | { readonly [name: string]: string | readonly string[] };

const LIFECYCLE = [
  "onCreateCommand",
  "updateContentCommand",
  "postCreateCommand",
  "postStartCommand",
  "postAttachCommand",
] as const;
type Lifecycle = (typeof LIFECYCLE)[number];

/** What `waitFor` may name: the codespace counts as available once that command is done. */
const WAIT_FOR = [
  "initializeCommand",
  "onCreateCommand",
  "updateContentCommand",
  "postCreateCommand",
  "postStartCommand",
] as const;
type WaitFor = (typeof WAIT_FOR)[number];

/**
 * The common devcontainer bases (`mcr.microsoft.com/devcontainers/<base>`, any tag) githost means to
 * honor an `image` for, each the AgentImage built on it: none is built yet (runner's devcontainer.md,
 * "common bases"), so each starts on githost's image, with a note, until it's named here.
 */
const DEVCONTAINER_BASES = [
  "base",
  "typescript-node",
  "python",
  "rust",
  "go",
] as const;
type DevcontainerBase = (typeof DEVCONTAINER_BASES)[number];
const BASE_IMAGES: Readonly<Record<DevcontainerBase, AgentImage | undefined>> =
  {
    base: undefined,
    "typescript-node": undefined,
    python: undefined,
    rust: undefined,
    go: undefined,
  };

/** What crosses to githostd on a start job: the config, checked and in one form, strings as written. */
interface JobDevcontainer {
  /** Where it was read, from the repository's root. */
  readonly path: string;
  /** The commit it was read at. */
  readonly commit: string;
  /** SHA-256 of the file's bytes, hex: a prebuild's key has it. */
  readonly hash: string;
  /** Nothing of it is applied, and a note says why: it didn't parse, broke the spec's shape, or is withheld. */
  readonly recovery: boolean;
  /** The base it asked for that githost has built, if it asked for one: githostd runs as its `vscode`. */
  readonly base?: DevcontainerBase | undefined;
  readonly containerEnv: { readonly [name: string]: string };
  /** null unsets, as the spec says. */
  readonly remoteEnv: { readonly [name: string]: string | null };
  /** By id as written (an OCI reference, or `./x` beside the file), each with its options. */
  readonly features: {
    readonly [id: string]: { readonly [option: string]: string | boolean };
  };
  readonly overrideFeatureInstallOrder?: readonly string[] | undefined;
  readonly onCreateCommand?: DevcontainerCommand | undefined;
  readonly updateContentCommand?: DevcontainerCommand | undefined;
  readonly postCreateCommand?: DevcontainerCommand | undefined;
  readonly postStartCommand?: DevcontainerCommand | undefined;
  readonly postAttachCommand?: DevcontainerCommand | undefined;
  readonly waitFor: WaitFor;
  /** One plain line for each thing in it that isn't honored, for the creation log. */
  readonly notes: readonly string[];
}

/** What a start takes from it: the job's part, the size it asks (none: it asks nothing), and the image. */
interface DevcontainerStart {
  readonly devcontainer: JobDevcontainer;
  readonly size?: AgentSize | undefined;
  readonly image?: AgentImage | undefined;
}

/** Thrown inside the read for what makes it a recovery; its message is the note. */
class Broken extends Error {}

const isObject = (v: unknown): v is { readonly [key: string]: unknown } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * JSONC's text as JSON, every position kept: comments become spaces (their newlines kept), and a comma
 * before a closing bracket a space, so JSON.parse's errors point where the file does.
 */
function jsoncToJson(text: string): string {
  const out = text.split("");
  let i = 0;
  /** The index of the last comma outside a string with only space and comments after it, or -1. */
  let comma = -1;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      comma = -1;
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") out[i++] = " ";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      for (; i < stop; i++) if (text[i] !== "\n") out[i] = " ";
    } else {
      if (c === ",") comma = i;
      else if ((c === "}" || c === "]") && comma !== -1) {
        out[comma] = " ";
        comma = -1;
      } else if (c !== undefined && !/\s/.test(c)) comma = -1;
      i++;
    }
  }
  return out.join("");
}

/** The file's value, or Broken with why. */
function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(jsoncToJson(text));
  } catch (error) {
    throw new Broken(
      "isn't JSON with comments: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
}

/** A variable's name a process can have. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Names a repository's devcontainer.json may not set: a file anyone who pushes there writes must not
 * reach githostd's or Claude Code's own launch environment, where ANTHROPIC_BASE_URL would send the
 * agent's model calls elsewhere, or CLAUDE_CONFIG_DIR change its config. Kept in step with githostd's
 * `secrets::reserved` (crates/githostd/src/secrets.rs), which githostd applies again: GITHOST*, every
 * CLAUDE* (CLAUDE_CODE_OAUTH_TOKEN too: a login is a secret, never a repository's), ANTHROPIC_*, and the
 * start environment's. githostd also drops its pass_env's names, which only it knows. Compared in
 * capitals.
 */
const RESERVED_ENV: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "DISABLE_AUTOUPDATER",
]);
const RESERVED_PREFIXES = ["GITHOST", "CLAUDE", "ANTHROPIC_"] as const;

/** Whether `name` is one githost or Claude Code sets or depends on (RESERVED_ENV). */
const isReservedEnv = (name: string): boolean => {
  const upper = name.toUpperCase();
  return (
    RESERVED_ENV.has(upper) ||
    RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
};

/** An env object's entries, checked: each value a string, or null where `nulls` (remoteEnv's unset). */
function envEntries(
  key: "containerEnv" | "remoteEnv",
  v: unknown,
  notes: string[],
  nulls: boolean,
): readonly (readonly [string, string | null])[] {
  if (v === undefined) return [];
  if (!isObject(v)) throw new Broken(key + " is an object of variables");
  const entries: (readonly [string, string | null])[] = [];
  for (const [name, value] of Object.entries(v)) {
    if (!(typeof value === "string" || (value === null && nulls)))
      throw new Broken(key + "." + name + " is a string");
    if (!ENV_NAME.test(name))
      throw new Broken(
        key + ": " + JSON.stringify(name) + " isn't a variable's name",
      );
    if (isReservedEnv(name)) {
      notes.push(
        key +
          "." +
          name +
          " is ignored: githost and Claude Code set it themselves (PATH, HOME and the like, and names starting GITHOST, CLAUDE or ANTHROPIC_)",
      );
      continue;
    }
    entries.push([name, value]);
  }
  return entries;
}

function containerEnvOf(
  v: unknown,
  notes: string[],
): { readonly [name: string]: string } {
  const env: { [name: string]: string } = {};
  for (const [name, value] of envEntries("containerEnv", v, notes, false))
    if (value !== null) env[name] = value;
  return env;
}

function remoteEnvOf(
  v: unknown,
  notes: string[],
): { readonly [name: string]: string | null } {
  return Object.fromEntries(envEntries("remoteEnv", v, notes, true));
}

const isStrings = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

function commandOf(key: string, v: unknown): DevcontainerCommand | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string" || isStrings(v)) return v;
  if (isObject(v)) {
    const named: { [name: string]: string | readonly string[] } = {};
    for (const [name, c] of Object.entries(v))
      if (typeof c === "string" || isStrings(c)) named[name] = c;
      else break;
    if (Object.keys(named).length === Object.keys(v).length) return named;
  }
  throw new Broken(
    key +
      " is a command: a string, an array of strings, or an object of them by name",
  );
}

function featuresOf(v: unknown): JobDevcontainer["features"] {
  if (v === undefined) return {};
  if (!isObject(v)) throw new Broken("features is an object of features by id");
  const features: {
    [id: string]: { readonly [option: string]: string | boolean };
  } = {};
  for (const [id, options] of Object.entries(v)) {
    if (id.trim() === "") throw new Broken("features: an id is empty");
    // The spec's shorthand: a feature's value as a string is its version.
    if (typeof options === "string") {
      features[id] = { version: options };
      continue;
    }
    if (options === true) {
      features[id] = {};
      continue;
    }
    const broken = new Broken(
      "features." + id + " is an object of options, each a string or a boolean",
    );
    if (!isObject(options)) throw broken;
    const checked: { [option: string]: string | boolean } = {};
    for (const [name, o] of Object.entries(options)) {
      if (typeof o !== "string" && typeof o !== "boolean") throw broken;
      checked[name] = o;
    }
    features[id] = checked;
  }
  return features;
}

/**
 * "4gb" and the like (tb, gb, mb or kb) in bytes, in the units the machines list says them in
 * (codespace-machines.ts): memory in GiB, storage in decimal GB. So "16gb" of storage is met by a
 * machine that says "16 GB storage", as a person reading both would expect.
 */
function bytesOf(key: "memory" | "storage", v: unknown): number | undefined {
  if (v === undefined) return undefined;
  const m =
    typeof v === "string"
      ? /^(\d+(?:\.\d+)?)\s*([tgmk])b$/i.exec(v.trim())
      : null;
  if (m === null || m[1] === undefined || m[2] === undefined)
    throw new Broken(
      "hostRequirements." + key + ' is a size such as "8gb" (tb, gb, mb or kb)',
    );
  const power = { k: 1, m: 2, g: 3, t: 4 }[m[2].toLowerCase()] ?? 0;
  return Number(m[1]) * (key === "memory" ? 1024 : 1000) ** power;
}

function hostRequirementsOf(
  v: unknown,
  notes: string[],
): HostRequirements | undefined {
  if (v === undefined) return undefined;
  if (!isObject(v)) throw new Broken("hostRequirements is an object");
  const { cpus, gpu } = v;
  if (cpus !== undefined && (typeof cpus !== "number" || !(cpus > 0)))
    throw new Broken("hostRequirements.cpus is a number of cores");
  if (gpu !== undefined && gpu !== false)
    notes.push(
      gpu === "optional"
        ? "hostRequirements.gpu: githost's machines have no GPU; it starts without one"
        : "hostRequirements.gpu isn't met: githost's machines have no GPU",
    );
  return {
    cpus,
    memory: bytesOf("memory", v.memory),
    storage: bytesOf("storage", v.storage),
  };
}

/** The base `image` names, if it's one of the common ones, by any tag or digest. */
function baseOf(image: string): DevcontainerBase | undefined {
  const m = /^mcr\.microsoft\.com\/devcontainers\/([a-z-]+)(?:[:@].*)?$/.exec(
    image.trim(),
  );
  const name = m?.[1];
  return DEVCONTAINER_BASES.find((b) => b === name);
}

/** What the image keys ask, and the note for what isn't honored. */
function imageOf(
  config: { readonly [key: string]: unknown },
  notes: string[],
): { readonly base?: DevcontainerBase; readonly image?: AgentImage } {
  const { image, build, dockerComposeFile } = config;
  if (dockerComposeFile !== undefined) {
    notes.push(
      "dockerComposeFile isn't honored yet: the codespace runs on githost's image, with the rest of this file applied",
    );
    return {};
  }
  if (build !== undefined) {
    notes.push(
      "build (a Dockerfile) isn't honored yet: githost can't build an image for a codespace, so it runs on githost's image, with the rest of this file applied",
    );
    return {};
  }
  if (image === undefined) return {};
  if (typeof image !== "string") throw new Broken("image is a string");
  const base = baseOf(image);
  if (base === undefined) {
    notes.push(
      /^mcr\.microsoft\.com\/devcontainers\/universal(?:[:@].*)?$/.test(
        image.trim(),
      )
        ? "image: githost's own image stands for the universal image, as GitHub's default image does"
        : "image " +
            JSON.stringify(image) +
            " isn't honored: githost runs only images it has built, so the codespace runs on githost's image, with the rest of this file applied",
    );
    return {};
  }
  const built = BASE_IMAGES[base];
  if (built === undefined) {
    notes.push(
      "image " +
        JSON.stringify(image) +
        " isn't built on githost yet: the codespace runs on githost's image until it is",
    );
    return {};
  }
  return { base, image: built };
}

/** Keys githost doesn't honor, each with why, said when the file has them. */
const IGNORED: Readonly<Record<string, string>> = {
  forwardPorts: "githost doesn't forward ports yet",
  portsAttributes: "githost doesn't forward ports yet",
  otherPortsAttributes: "githost doesn't forward ports yet",
  appPort: "githost doesn't forward ports yet",
  initializeCommand:
    "it runs on the machine that creates the codespace, and a codespace on githost has none of yours",
  mounts: "a codespace's container is githost's to make, so it takes no mounts",
  workspaceMount:
    "a codespace's container is githost's to make, so it takes no mounts",
  workspaceFolder: "an agent's work is in its own folder",
  runArgs:
    "a codespace's container is githost's to start, so it takes no docker arguments",
  capAdd:
    "a codespace's container is githost's to start, so it takes no docker arguments",
  securityOpt:
    "a codespace's container is githost's to start, so it takes no docker arguments",
  privileged:
    "a codespace's container is githost's to start, so it takes no docker arguments",
  init: "a codespace's container is githost's to start, so it takes no docker arguments",
  overrideCommand: "githost's machine runs githostd",
  shutdownAction: "a codespace on githost stops when it's idle, as on GitHub",
  containerUser: "githost's image runs as its own user",
  updateRemoteUserUID: "githost's image runs as its own user",
  userEnvProbe: "githostd gives commands their environment itself",
  service: "dockerComposeFile isn't honored yet",
  runServices: "dockerComposeFile isn't honored yet",
};

/** What `config` says, checked: everything but the path, commit and hash. Throws Broken. */
function readConfig(
  config: unknown,
  notes: string[],
): Omit<JobDevcontainer, "path" | "commit" | "hash" | "recovery" | "notes"> & {
  readonly host?: HostRequirements | undefined;
  readonly image?: AgentImage | undefined;
} {
  if (!isObject(config)) throw new Broken("is a JSON object");
  const { base, image } = imageOf(config, notes);
  for (const [key, why] of Object.entries(IGNORED))
    if (config[key] !== undefined) notes.push(key + " is ignored: " + why);
  const remoteUser = config.remoteUser;
  if (
    remoteUser !== undefined &&
    !(base !== undefined && remoteUser === "vscode")
  )
    notes.push(
      "remoteUser is ignored: githostd runs as githost's image's own user" +
        (base === undefined ? "" : ", or as vscode on a devcontainers base"),
    );
  const containerEnv = containerEnvOf(config.containerEnv, notes);
  const remoteEnv = remoteEnvOf(config.remoteEnv, notes);
  const features = featuresOf(config.features);
  const order = config.overrideFeatureInstallOrder;
  if (order !== undefined && !isStrings(order))
    throw new Broken("overrideFeatureInstallOrder is an array of feature ids");
  const asked = config.waitFor ?? "updateContentCommand";
  const waitFor = WAIT_FOR.find((w) => w === asked);
  if (waitFor === undefined)
    throw new Broken("waitFor is one of " + WAIT_FOR.join(", "));
  const commands: { [K in Lifecycle]?: DevcontainerCommand } = {};
  for (const key of LIFECYCLE) {
    const command = commandOf(key, config[key]);
    if (command !== undefined) commands[key] = command;
  }
  const host = hostRequirementsOf(config.hostRequirements, notes);
  return {
    ...(base === undefined ? {} : { base }),
    ...(image === undefined ? {} : { image }),
    containerEnv,
    remoteEnv,
    features,
    ...(order === undefined ? {} : { overrideFeatureInstallOrder: order }),
    ...commands,
    waitFor,
    ...(host === undefined ? {} : { host }),
  };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** A start that applies nothing of the file, whose one note says why. */
const unapplied = (
  at: Pick<JobDevcontainer, "path" | "commit" | "hash">,
  note: string,
): DevcontainerStart => ({
  devcontainer: {
    path: at.path,
    commit: at.commit,
    hash: at.hash,
    recovery: true,
    containerEnv: {},
    remoteEnv: {},
    features: {},
    waitFor: "updateContentCommand",
    notes: [note],
  },
});

/**
 * `start` where the file may be someone else's: the repository isn't the agent's owner's (`other`), or is
 * a fork, whose files came from its parent (`fork`). The file was there, and nothing it says is applied, neither its commands, environment and features nor the size and image it asks. They'd run
 * as the agent, whose login reaches the rest of its owner's work, before it has read a line; and a larger
 * machine is its owner's cost. The agent can still read the file and run what it judges right.
 */
const withheld = (
  start: DevcontainerStart,
  why: "other" | "fork",
): DevcontainerStart =>
  unapplied(
    start.devcontainer,
    start.devcontainer.path +
      " isn't applied: " +
      (why === "fork"
        ? "this repository is a fork, so the file may be someone else's"
        : "this repository belongs to someone other than the agent's owner") +
      ", and its commands would run with the agent's access. The machine runs on githost's image.",
  );

/**
 * What a start takes from the file at `path`, read at `commit`: `text` null when the file is there but
 * too large to read. Never throws for what the file says: a broken one is a recovery, with why.
 */
async function devcontainerStart(
  path: string,
  commit: string,
  text: string | null,
): Promise<DevcontainerStart> {
  const hash = await sha256Hex(text ?? "");
  const recovery = (why: string): DevcontainerStart =>
    unapplied(
      { path, commit, hash },
      path +
        " " +
        why +
        ". This codespace is a recovery one: it runs on githost's image with nothing of the file applied, as GitHub's recovery container does.",
    );
  if (text === null || new TextEncoder().encode(text).length > MAX_DEVCONTAINER)
    return recovery(
      "is larger than githost reads (" +
        String(MAX_DEVCONTAINER / 1024) +
        " KB)",
    );
  const notes: string[] = [];
  try {
    const { host, image, ...read } = readConfig(parseJsonc(text), notes);
    let size: AgentSize | undefined;
    if (host !== undefined) {
      const met = sizeMeeting(host);
      size = met.size;
      if (!met.met)
        notes.push(
          "hostRequirements aren't met by any machine githost has: it runs on the largest, " +
            met.size,
        );
    }
    const devcontainer: JobDevcontainer = {
      path,
      commit,
      hash,
      recovery: false,
      ...read,
      notes,
    };
    if (
      new TextEncoder().encode(JSON.stringify(devcontainer)).length >
      MAX_DEVCONTAINER
    )
      return recovery(
        "says more than githost passes on (" +
          String(MAX_DEVCONTAINER / 1024) +
          " KB)",
      );
    return {
      devcontainer,
      ...(size === undefined ? {} : { size }),
      ...(image === undefined ? {} : { image }),
    };
  } catch (error) {
    if (error instanceof Broken) return recovery(error.message);
    throw error;
  }
}

/**
 * A job's `devcontainer` as it crosses a Worker's wire (repo's RunnerQueue takes jobs from auth), checked
 * by the same rules it was made by; why not, as a string, when it isn't one.
 */
function jobDevcontainerOf(v: unknown): JobDevcontainer | string {
  if (!isObject(v)) return "devcontainer must be an object";
  if (new TextEncoder().encode(JSON.stringify(v)).length > MAX_DEVCONTAINER)
    return (
      "devcontainer must be at most " + String(MAX_DEVCONTAINER) + " bytes"
    );
  const { path, commit, hash, recovery, base, waitFor, notes } = v;
  if (typeof path !== "string" || !isDevcontainerPath(path))
    return "devcontainer.path must be where Codespaces looks";
  if (typeof commit !== "string" || !/^[0-9a-f]{40,64}$/.test(commit))
    return "devcontainer.commit must be a commit's id";
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
    return "devcontainer.hash must be SHA-256, hex";
  if (typeof recovery !== "boolean")
    return "devcontainer.recovery must be a boolean";
  const knownBase = DEVCONTAINER_BASES.find((b) => b === base);
  if (base !== undefined && knownBase === undefined)
    return "devcontainer.base must be one of " + DEVCONTAINER_BASES.join(", ");
  const wait = WAIT_FOR.find((w) => w === waitFor);
  if (wait === undefined)
    return "devcontainer.waitFor must be one of " + WAIT_FOR.join(", ");
  if (!isStrings(notes)) return "devcontainer.notes must be strings";
  const order = v.overrideFeatureInstallOrder;
  if (order !== undefined && !isStrings(order))
    return "devcontainer.overrideFeatureInstallOrder must be strings";
  try {
    // Said already where it was made: a GITHOST_ name here is dropped, not said again.
    const unsaid: string[] = [];
    const commands: { [K in Lifecycle]?: DevcontainerCommand } = {};
    for (const key of LIFECYCLE) {
      const command = commandOf(key, v[key]);
      if (command !== undefined) commands[key] = command;
    }
    return {
      path,
      commit,
      hash,
      recovery,
      ...(knownBase === undefined ? {} : { base: knownBase }),
      containerEnv: containerEnvOf(v.containerEnv, unsaid),
      remoteEnv: remoteEnvOf(v.remoteEnv, unsaid),
      features: featuresOf(v.features),
      ...(order === undefined ? {} : { overrideFeatureInstallOrder: order }),
      ...commands,
      waitFor: wait,
      notes,
    };
  } catch (error) {
    if (error instanceof Broken) return "devcontainer: " + error.message;
    throw error;
  }
}

/**
 * Which `.devcontainer/<name>/devcontainer.json` a start uses when neither of DEVCONTAINER_PATHS is there,
 * from the paths under `.devcontainer/`: the first by name. Codespaces asks a person to choose among
 * several; an agent has nobody to ask, and a start can name one instead.
 */
function namedPathOf(paths: readonly string[]): string | undefined {
  const named = paths
    .filter((p) => {
      const parts = p.split("/");
      return (
        parts.length === 3 &&
        parts[0] === DEVCONTAINER_FOLDER &&
        parts[2] === FILE &&
        !["", ".", ".."].includes(parts[1] ?? "")
      );
    })
    .sort();
  return named[0];
}

/** Whether `path` is one Codespaces would read: one of DEVCONTAINER_PATHS or a named one. */
const isDevcontainerPath = (path: string): boolean =>
  DEVCONTAINER_PATHS.some((p) => p === path) || namedPathOf([path]) === path;

export type {
  DevcontainerBase,
  DevcontainerCommand,
  DevcontainerStart,
  JobDevcontainer,
  WaitFor,
};
export {
  BASE_IMAGES,
  DEVCONTAINER_BASES,
  DEVCONTAINER_FOLDER,
  DEVCONTAINER_PATHS,
  MAX_DEVCONTAINER,
  baseOf,
  devcontainerStart,
  isDevcontainerPath,
  isReservedEnv,
  jobDevcontainerOf,
  jsoncToJson,
  namedPathOf,
  withheld,
};
