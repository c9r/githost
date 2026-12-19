// What the machine page (program#394, journey 1) reads from an agent's machine, and how it names what it
// shows: shared by the page (pages/agents/[...name]/codespace.astro) and its island (islands/Machine.tsx),
// so nothing here touches the server. lib/machine.ts says what each call answers.

/** One entry of a folder, as `ls` answers it. `mtime` is milliseconds since the epoch. */
export interface MachineEntry {
  readonly name: string;
  readonly type: "file" | "dir" | "link";
  readonly size: number;
  readonly mtime: number;
  /** A clone's branch, on a folder that is one. */
  readonly branch?: string | undefined;
}

/** A folder's listing: its entries, and whether it was cut short. */
export interface MachineListing {
  readonly entries: readonly MachineEntry[];
  readonly truncated: boolean;
}

/** One file that changed lately, by its path in the agent's folder. */
export interface MachineChange {
  readonly path: string;
  readonly type: "file" | "dir" | "link";
  readonly size: number;
  readonly mtime: number;
}

/** Why a machine didn't open, as the page says it. */
export type MachineRefusal =
  | { readonly kind: "asleep" }
  /** `line` is auth's own sentence: "Runs on c9r's Claude login, so only c9r can open its machine". */
  | { readonly kind: "login"; readonly line: string }
  | { readonly kind: "person-only" }
  /** It holds someone's own codespace secrets, so only they open it. The page names the agent itself. */
  | { readonly kind: "secrets" }
  /** No live session to wake from: none, or one still starting or stopping. */
  | { readonly kind: "no-machine" }
  /** It runs on a computer of someone's, which githost doesn't open. */
  | { readonly kind: "own-computer" }
  /** No such agent, or not one you may steer: the machine says which it is to nobody. */
  | { readonly kind: "not-yours" }
  /** Signed out since the page opened. */
  | { readonly kind: "signed-out" }
  | { readonly kind: "unreachable"; readonly status: number };

/** A refusal's answer as the page reads it: its status and the JSON `{message, type}` it carries. */
export function refusalOf(
  status: number,
  type: string | undefined,
  message: string | undefined,
): MachineRefusal {
  if (type === "no-machine") return { kind: "no-machine" };
  if (type === "own-computer") return { kind: "own-computer" };
  if (type === "not-running") return { kind: "asleep" };
  if (type === "machine-login-person-only")
    return {
      kind: "login",
      line:
        message ??
        "Runs on someone’s Claude login, so only they can open its codespace",
    };
  if (type === "machine-secrets-person-only") return { kind: "secrets" };
  if (type === "machine-person-only") return { kind: "person-only" };
  if (status === 409) return { kind: "no-machine" };
  if (status === 404 || status === 403) return { kind: "not-yours" };
  if (status === 401) return { kind: "signed-out" };
  return { kind: "unreachable", status };
}

/** A call to the agent's machine, from the page: `/-/machine/<op>?agent=…&…`. */
export function machineUrl(
  agent: string,
  op: "ls" | "file" | "tar" | "lately" | "shell" | "wake",
  query: Readonly<Record<string, string>> = {},
): string {
  return `/-/machine/${op}?${new URLSearchParams({ agent, ...query }).toString()}`;
}

/** A path inside the agent's folder, joined: `""` is the folder itself. */
export function joinPath(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

/** The folder a path is in (`""` for the agent's folder), and its last part. */
export function splitPath(path: string): {
  readonly dir: string;
  readonly name: string;
} {
  const i = path.lastIndexOf("/");
  return i < 0
    ? { dir: "", name: path }
    : { dir: path.slice(0, i), name: path.slice(i + 1) };
}

/** How a file is shown: Markdown rendered, an image as an image, a log tailing, text as text, or only offered to take out. */
export type FileLook = "markdown" | "image" | "log" | "text" | "binary";

const MARKDOWN = /\.(md|markdown|mdown|mkdn|mkd)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;
const LOG = /(\.log|\.out|\.err)$/i;
const BINARY =
  /\.(gz|tgz|zip|xz|zst|bz2|tar|pack|idx|wasm|so|a|o|rlib|bin|exe|dylib|pdf|woff2?|ttf|otf|ico|mp[34]|mov|webm|sqlite3?|db)$/i;

/** How the page shows `path`, by its name; a text file still being written follows itself too (see `live`). */
export function lookOf(path: string): FileLook {
  if (MARKDOWN.test(path)) return "markdown";
  if (IMAGE.test(path)) return "image";
  if (LOG.test(path)) return "log";
  if (BINARY.test(path)) return "binary";
  return "text";
}

/** Whether a file changed so recently that it's still being written: within the last 30 seconds. */
export function live(mtime: number, now: number): boolean {
  return now - mtime < 30_000;
}

/** A tail's first read: the last 64 KiB of a log, so a 2 GB log opens as fast as a short one. */
export const TAIL_BYTES = 64 * 1024;
/** What the page reads of a file to show it: up to 1 MiB, the door's largest answer. */
export const SHOW_BYTES = 1024 * 1024;

/** Bytes' `Content-Digest` (RFC 9530), as the codespace's door sends and checks it: `sha-256=:<base64>:`. */
export async function contentDigest(bytes: ArrayBuffer): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let raw = "";
  for (const b of sum) raw += String.fromCharCode(b);
  return `sha-256=:${btoa(raw)}:`;
}

/** Whether `bytes` are what a response's `Content-Digest` says; true where it gave no sha-256. */
export async function digestHolds(
  header: string | null,
  bytes: ArrayBuffer,
): Promise<boolean> {
  const said = (header ?? "")
    .split(",")
    .map((p) => p.trim())
    .find((p) => p.toLowerCase().startsWith("sha-256="));
  if (said === undefined) return true;
  return said === (await contentDigest(bytes));
}

/**
 * A read from the codespace, checked against its `Content-Digest`: read again once where the bytes
 * that arrived aren't the ones the door sent. A second mismatch is said as damage.
 */
export async function readChecked(
  url: string,
): Promise<
  | { readonly ok: true; readonly res: Response; readonly bytes: ArrayBuffer }
  | { readonly ok: false; readonly res: Response | undefined }
> {
  for (let tries = 0; tries < 2; tries++) {
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) return { ok: false, res };
    const bytes = await res.arrayBuffer();
    if (await digestHolds(res.headers.get("content-digest"), bytes))
      return { ok: true, res, bytes };
  }
  return { ok: false, res: undefined };
}
