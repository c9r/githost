// git's side of the git protocol (program projects/platform/notebooks/git-port.md): turning a
// client's request into repo's structured calls, and repo's structured answers back into what the
// client reads. Nothing here calls anything: index.ts makes the calls, so each function is tested
// against repo's fixtures alone.
import type {
  Command,
  FetchHead,
  FetchLine,
  ReceiveHead,
  ReceiveLine,
  RefsRequest,
  RefsResult,
  RepoName,
} from "@githost/repo/packs";
import {
  advertise,
  advertiseV2,
  DELIM,
  FLUSH,
  lsRefs,
  pkt,
  receiveCommands,
  reportStatus,
  sideband,
  uploadRequest,
  v2Request,
  WireError,
} from "./wire/wire.ts";

export const AGENT = "agent=githost/0.1";

/** What git itself offers for upload-pack; repo adds none today. */
export const UPLOAD_CAPS: readonly string[] = [
  "multi_ack_detailed",
  "side-band-64k",
  "side-band",
  "ofs-delta",
  "no-progress",
  "allow-tip-sha1-in-want",
  "allow-reachable-sha1-in-want",
  "shallow",
  "deepen-since",
  "deepen-not",
  "deepen-relative",
  "filter",
  "include-tag",
  AGENT,
];

/** What git itself offers for receive-pack; repo adds what it decides per repository (atomic, push-options). */
export const RECEIVE_CAPS: readonly string[] = [
  "report-status",
  "delete-refs",
  "no-thin",
  "ofs-delta",
  "side-band-64k",
  "quiet",
  AGENT,
];

export type Service = "upload-pack" | "receive-pack";

/** The most a receive-pack command list may take (system-design: git refuses a head over 1 MB). */
export const MAX_RECEIVE_HEAD = 1024 * 1024;

/**
 * A band-2 line as git's client prints it. git's sideband demux holds a partial line until a `\r`
 * (a counter redrawn in place) or a `\n` (a line said) arrives, so a progress line without either
 * would wait unseen behind the next one: a clone waiting for its pack would see nothing until the
 * count began. A line that ends neither way is a line said, and ends with `\n`. The empty line stays
 * empty: it's a keepalive, never printed.
 */
export function terminated(progress: string): string {
  return progress === "" || progress.endsWith("\n") || progress.endsWith("\r")
    ? progress
    : `${progress}\n`;
}

/** The side-band payload size a client asked for: v2 and side-band-64k 65515, side-band 995, else 0. */
export function sidebandMax(v2: boolean, caps: readonly string[]): number {
  if (v2 || caps.includes("side-band-64k")) return 65515;
  return caps.includes("side-band") ? 995 : 0;
}

// ---- info/refs and ls-refs ----

/** The /git/refs call for an info/refs request. */
export function refsForInfo(
  repo: RepoName,
  service: Service,
  v2: boolean,
): RefsRequest {
  return {
    repo,
    service,
    protocol: v2 && service === "upload-pack" ? 2 : 0,
    symrefs: true,
    peel: true,
    unborn: false,
  };
}

/** The /git/refs call for a v2 ls-refs command, from its arguments. */
export function refsForLsRefs(repo: RepoName, args: string[]): RefsRequest {
  const prefixes = args
    .filter((a) => a.startsWith("ref-prefix "))
    .map((a) => a.slice("ref-prefix ".length));
  return {
    repo,
    service: "upload-pack",
    protocol: 2,
    ...(prefixes.length > 0 ? { refPrefixes: prefixes } : {}),
    symrefs: args.includes("symrefs"),
    peel: args.includes("peel"),
    unborn: args.includes("unborn"),
  };
}

/** HEAD's target when it's born, as crates/wire takes it. */
function headOf(r: RefsResult): string | null {
  return r.head.oid === null ? null : r.head.target;
}

/**
 * info/refs' body. v2 upload-pack answers git's capability advertisement only: the refs come with
 * ls-refs, and /git/refs was still asked, so an unreadable repository is refused here as in v0.
 */
export function infoRefsBody(
  service: Service,
  v2: boolean,
  r: RefsResult,
): Uint8Array {
  if (v2 && service === "upload-pack") return advertiseV2(AGENT);
  const own = service === "upload-pack" ? UPLOAD_CAPS : RECEIVE_CAPS;
  return advertise({
    service: `git-${service}`,
    refs: r.refs.map((x) => ({
      name: x.name,
      oid: x.oid,
      peeled: x.peeled ?? null,
    })),
    head: headOf(r),
    capabilities: [...own.filter((c) => c !== AGENT), ...r.capabilities, AGENT],
  });
}

/**
 * A v2 ls-refs answer. crates/wire finds HEAD's target among the refs it's given, which a
 * ref-prefix has already narrowed: `git fetch origin HEAD` asks `ref-prefix HEAD` alone, so the
 * branch HEAD names isn't among them, and HEAD went unanswered ("couldn't find remote ref HEAD").
 * The target goes in too; wire lists only the refs the prefixes want, so it shows only as HEAD.
 */
export function lsRefsBody(args: string[], r: RefsResult): Uint8Array {
  const refs = r.refs.map((x) => ({
    name: x.name,
    oid: x.oid,
    peeled: x.peeled ?? null,
  }));
  const head = headOf(r);
  if (
    head !== null &&
    r.head.oid !== null &&
    !refs.some((x) => x.name === head)
  )
    refs.push({ name: head, oid: r.head.oid, peeled: null });
  return lsRefs({ refs, head, args });
}

// ---- upload-pack ----

/** An upload-pack request, read: a v2 ls-refs, or a fetch with what /git/fetch takes. */
export type UploadCall =
  | { kind: "ls-refs"; args: string[] }
  | {
      kind: "fetch";
      head: FetchHead;
      max: number;
      done: boolean;
      caps: string[];
    };

/** Parse an upload-pack request body (already read whole: the gateway's bound, MAX_REQUEST_BODY). */
export function readUpload(
  repo: RepoName,
  body: Uint8Array,
  v2: boolean,
): UploadCall {
  if (v2) {
    const cmd = v2Request(body);
    if (cmd.command === "ls-refs") return { kind: "ls-refs", args: cmd.args };
    if (cmd.command !== "fetch")
      throw new WireError(`unknown command ${cmd.command}`);
  }
  const req = uploadRequest(body, v2);
  const caps = req.capabilities;
  const depth = /^deepen (\d+)$/.exec(req.deepen ?? "");
  const since = /^deepen-since (\d+)$/.exec(req.deepen ?? "");
  if (req.deepen !== null && depth === null && since === null)
    throw new WireError(`bad deepen line: ${req.deepen}`);
  const head: FetchHead = {
    repo,
    protocol: v2 ? 2 : 0,
    wants: req.wants,
    haves: req.haves,
    shallow: req.shallow,
    deepen: depth !== null ? Number(depth[1]) : null,
    deepenSince: since !== null ? Number(since[1]) : null,
    deepenNot: req.deepen_not,
    filter: req.filter,
    done: req.done,
    caps: req.deepen_relative ? [...caps, "deepen-relative"] : caps,
  };
  return {
    kind: "fetch",
    head,
    max: sidebandMax(v2, caps),
    done: req.done,
    caps,
  };
}

/**
 * The negotiation lines before a streamed pack, as the engine writes them (the gateway's
 * `negotiation`): v2's acknowledgments, `ready` and `packfile`; v0's ACKs, and before `done` a
 * `ready` and NAK with no pack. `pack`: whether the pack follows.
 */
export function negotiation(
  v2: boolean,
  caps: readonly string[],
  done: boolean,
  common: readonly string[],
): { lines: Uint8Array; pack: boolean } {
  const out: Uint8Array[] = [];
  if (v2) {
    if (!done) {
      out.push(pkt("acknowledgments\n"));
      for (const id of common) out.push(pkt(`ACK ${id}\n`));
      out.push(pkt("ready\n"), DELIM);
    }
    out.push(pkt("packfile\n"));
  } else {
    const detailed = caps.includes("multi_ack_detailed");
    const multi = detailed || caps.includes("multi_ack");
    common.forEach((id, i) => {
      if (detailed) out.push(pkt(`ACK ${id} common\n`));
      else if (multi) out.push(pkt(`ACK ${id} continue\n`));
      else if (i === 0) out.push(pkt(`ACK ${id}\n`));
    });
    const last = common[common.length - 1];
    if (!done) {
      if (last !== undefined) out.push(pkt(`ACK ${last} ready\n`));
      out.push(pkt("NAK\n"));
    } else if (last === undefined) out.push(pkt("NAK\n"));
    else if (multi) out.push(pkt(`ACK ${last}\n`));
  }
  return { lines: concat(out), pack: v2 || done };
}

/** The side-band size the engine's answer is framed at: 0 none, 1 side-band, 2 side-band-64k. */
function engineMax(band: 0 | 1 | 2): number {
  return band === 2 ? 65515 : band === 1 ? 995 : 0;
}

/** repo's answer broke its own format: a bug to surface, never a cut to retry. */
export class MalformedAnswer extends Error {}

/** An empty band-1 packet: zero pack bytes, which git's demuxer takes as a keepalive. */
const KEEPALIVE = new Uint8Array([0x30, 0x30, 0x30, 0x35, 0x01]);

/** v2's packfile section header, as a pkt-line. */
const PACKFILE = pkt("packfile\n");

function endsWith(bytes: Uint8Array, tail: Uint8Array): boolean {
  if (bytes.byteLength < tail.byteLength) return false;
  const from = bytes.byteLength - tail.byteLength;
  return tail.every((b, i) => bytes[from + i] === b);
}

/** How long git may hear nothing inside the packfile section before it's sent a keepalive. */
export const KEEPALIVE_MS = 5_000;

/** A wait that can be called off: KEEPALIVE_MS of quiet, or a test's own. */
export type Quiet = () => { done: Promise<void>; cancel(): void };

const quietFor =
  (ms: number): Quiet =>
  () => {
    let id: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<void>((r) => {
      id = setTimeout(r, ms);
    });
    return {
      done,
      cancel: () => {
        if (id !== undefined) clearTimeout(id);
      },
    };
  };

const QUIET: unique symbol = Symbol("quiet");

/**
 * One read at a time, raced against a quiet spell when `keep` says git is listening for keepalives:
 * the quiet wins, and the read stays pending, taken up by the next call, so nothing read is lost.
 */
function patient<T>(
  quiet: Quiet,
): (start: () => Promise<T>, keep: boolean) => Promise<T | typeof QUIET> {
  let pending: Promise<T> | undefined;
  return async (start, keep) => {
    if (pending === undefined) {
      pending = start();
      // Awaited by a later call: a rejection meanwhile isn't an unhandled one.
      pending.catch(() => undefined);
    }
    const read = pending;
    if (!keep) {
      pending = undefined;
      return await read;
    }
    const wait = quiet();
    try {
      const won = await Promise.race([
        read.then((value) => ({ value })),
        wait.done.then((): typeof QUIET => QUIET),
      ]);
      if (won === QUIET) return QUIET;
      pending = undefined;
      return won.value;
    } catch (error) {
      pending = undefined;
      throw error;
    } finally {
      wait.cancel();
    }
  };
}

/**
 * /git/fetch's answer (NDJSON head lines, then bytes) as the client reads it. A refusal can only be
 * the first line, and index.ts reads that one before choosing a status, so here it's an error.
 */
export function renderFetch(
  answer: Framed,
  call: { v2: boolean; caps: readonly string[]; done: boolean; max: number },
  quiet: Quiet = quietFor(KEEPALIVE_MS),
): ReadableStream<Uint8Array> {
  // Inside the packfile section with a sideband, KEEPALIVE_MS of nothing from repo is git's keepalive
  // (upload-pack's uploadpack.keepAlive): through a long count with progress off, and between a big
  // pack's parts, which the engine stores one at a time, 30 s and more apart on a delta-heavy stretch.
  const reads = patient<Uint8Array | null>(quiet);
  const lines = patient<FetchLine | null>(quiet);
  const progress = !call.caps.includes("no-progress");
  let max = call.max;
  let pack = false;
  // The pack's length when repo said it, and how much of it has gone to git.
  let expected: number | null = null;
  let relayed = 0;
  // Whether the packfile section has begun: what follows the negotiation is sideband, not pkt-lines.
  let sectioned = false;
  // Whether the engine's own framed bytes have gone to git: past them, only its framing can say anything.
  let engined = false;
  // Whether git has been told its pack is coming (v2's `packfile` header, v0's sideband after the
  // last ACK or NAK): only then is an empty band-1 packet a keepalive, and not a protocol error. A
  // round that ends at its NAK (no `done`, nothing common) never says so, and gets none.
  let opened = false;
  const inSection = (): boolean => opened && max > 0;
  /** The pack broke after it started: said on band 3, git prints why and stops. */
  const cutShort = (
    c: { enqueue(chunk: Uint8Array): void; close(): void },
    why: string,
  ): void => {
    c.enqueue(
      sideband(
        encoder.encode(
          `githost: the pack was cut short (${oneLine(why)}); fetch again\n`,
        ),
        max,
        3,
      ),
    );
    c.close();
  };
  return new ReadableStream<Uint8Array>(
    {
      // Each pull enqueues or closes before it returns: a pull that only read a line (progress
      // the client didn't ask for, the `{pack}` marker) reads on, or the stream would stall.
      async pull(c) {
        for (;;) {
          if (pack) {
            let chunk: Uint8Array | null;
            try {
              const got = await reads(() => answer.read(), inSection());
              if (got === QUIET) return c.enqueue(KEEPALIVE);
              chunk = got;
            } catch (error) {
              // The pack broke after it started (the engine stopped, its connection dropped). Said on
              // band 3, git prints why and stops, where a bare end is "early EOF" or "bad pack header".
              if (max === 0) throw error;
              return cutShort(
                c,
                error instanceof Error ? error.message : String(error),
              );
            }
            if (chunk === null) {
              // Ended, but short of the length repo gave: a hop closed early, which no read error
              // said. Without a sideband there's no way to say so: the missing flush is the end.
              if (expected !== null && relayed !== expected) {
                const why = `${String(relayed)} of ${String(expected)} bytes`;
                if (max === 0) throw new Error(`pack cut short: ${why}`);
                return cutShort(c, why);
              }
              if (max > 0) c.enqueue(FLUSH);
              return c.close();
            }
            relayed += chunk.byteLength;
            if (expected !== null && relayed > expected) {
              const why = `more than its ${String(expected)} bytes`;
              if (max === 0) throw new Error(`pack too long: ${why}`);
              return cutShort(c, why);
            }
            return c.enqueue(sideband(chunk, max));
          }
          let line: FetchLine | null;
          try {
            const got = await lines(
              () => answer.line(isFetchLine),
              inSection(),
            );
            if (got === QUIET) return c.enqueue(KEEPALIVE);
            line = got;
          } catch (error) {
            // The answer broke before its pack began (a deploy resetting the object that relays it, a
            // dropped connection). Unsaid, git reads the bare end as "bad pack header" or "early EOF".
            const why = error instanceof Error ? error.message : String(error);
            // Past the engine's bytes, which opened the packfile section on its sideband, as inside
            // repo's own section: band 3, git prints why.
            if (inSection()) return cutShort(c, why);
            if (sectioned || engined || error instanceof MalformedAnswer)
              throw error;
            c.enqueue(
              pkt(
                `ERR githost: the answer was cut short (${oneLine(why)}); fetch again\n`,
              ),
            );
            return c.close();
          }
          if (line === null) {
            // Inside the packfile section with no pack yet: the answer ended early, which no error said.
            if (inSection()) return cutShort(c, "it ended before the pack");
            return c.close();
          }
          if ("refused" in line || "error" in line) {
            const text = "refused" in line ? line.message : line.error;
            // Inside the packfile section (a clone that waited for its pack), git reads sideband
            // packets, where an ERR line is a bad band: said on band 3, git prints it and stops.
            if (!sectioned) c.enqueue(pkt(`ERR ${oneLine(text)}\n`));
            else if (max > 0)
              c.enqueue(sideband(encoder.encode(`${oneLine(text)}\n`), max, 3));
            else throw new Error(text);
            return c.close();
          }
          if ("progress" in line) {
            // Inside the packfile section, an empty line, or any line to a client that asked for no
            // progress, is git's own keepalive (upload-pack's uploadpack.keepAlive): an empty band-1
            // packet, so a long count with nothing said isn't a response idle to every hop between.
            // Never before the section, where git reads pkt-lines and a band byte is an error.
            if (inSection() && (!progress || line.progress === ""))
              return c.enqueue(KEEPALIVE);
            if (progress && max > 0)
              return c.enqueue(
                sideband(encoder.encode(terminated(line.progress)), max, 2),
              );
            continue;
          }
          if ("stream" in line) {
            const n = negotiation(
              call.v2,
              call.caps,
              call.done,
              line.stream.acks,
            );
            c.enqueue(shallowInfo(call.v2, line.stream.shallowInfo));
            c.enqueue(n.lines);
            if (!n.pack) return c.close();
            sectioned = true;
            opened = true;
            return;
          }
          if ("engine" in line) {
            max = engineMax(line.engine.sideband);
            engined = true;
            const bytes = await answer.bytes(line.engine.bytes);
            // The engine's v2 lines end with the header when a pack follows; its v0 lines are
            // followed by the pack itself, on a sideband, only when one does.
            opened = call.v2 ? endsWith(bytes, PACKFILE) : max > 0;
            return c.enqueue(bytes);
          }
          pack = true;
          expected = line.bytes ?? null;
        }
      },
      async cancel(reason) {
        await answer.cancel(reason);
      },
    },
    { highWaterMark: 1 },
  );
}

/** v2's shallow-info section, or v0's shallow lines; nothing when both lists are empty. */
function shallowInfo(
  v2: boolean,
  s: { shallow: string[]; unshallow: string[] },
): Uint8Array {
  if (s.shallow.length === 0 && s.unshallow.length === 0)
    return new Uint8Array(0);
  const lines = [
    ...s.shallow.map((id) => pkt(`shallow ${id}\n`)),
    ...s.unshallow.map((id) => pkt(`unshallow ${id}\n`)),
  ];
  return v2
    ? concat([pkt("shallow-info\n"), ...lines, DELIM])
    : concat([...lines, FLUSH]);
}

// ---- receive-pack ----

/** A receive-pack request, read: the head /git/receive takes, the sideband the client asked for, and the pack. */
export interface ReceiveCall {
  head: ReceiveHead;
  max: number;
  quiet: boolean;
  /** Pushed from a shallow clone. */
  shallow: boolean;
  /** The client asked for report-status, so a refusal can be answered in it. */
  reports: boolean;
  /** The pack, or null when every command is a deletion. */
  pack: ReadableStream<Uint8Array> | null;
}

/**
 * Read the command list off a receive-pack body, at most MAX_RECEIVE_HEAD bytes of it, leaving the
 * rest unread for the pack. A ref name git wouldn't accept is refused here, before repo sees it.
 */
export async function readReceive(
  repo: RepoName,
  body: Framed,
  /** The client's Content-Length, or null for a chunked body: repo reserves by it. */
  declared: number | null = null,
): Promise<ReceiveCall> {
  const parsed = await body.until(MAX_RECEIVE_HEAD, receiveCommands);
  if (parsed === null)
    throw new ListTooLong(
      `command list over ${String(MAX_RECEIVE_HEAD)} bytes`,
      firstLineCapabilities(body.peek()),
    );
  // A ref name git wouldn't accept is refused by repo, that ref alone ("funny refname"), as git's
  // own receive-pack does: the rest of the push goes on.
  const caps = parsed.capabilities;
  const agent = caps.find((c) => c.startsWith("agent=")) ?? null;
  const commands: Command[] = parsed.commands.map((c) => ({
    ref: c.ref,
    old: c.old,
    new: c.new,
  }));
  const deletesOnly = commands.every((c) => /^0{40}$/.test(c.new));
  return {
    head: {
      repo,
      commands,
      declared,
      options: {
        atomic: caps.includes("atomic"),
        pushOptions: parsed.options,
        quiet: caps.includes("quiet"),
        agent: agent === null ? null : agent.slice("agent=".length),
      },
    },
    max: sidebandMax(false, caps),
    quiet: caps.includes("quiet"),
    shallow: parsed.shallow.length > 0,
    reports: caps.includes("report-status"),
    pack: deletesOnly ? (await body.cancel("no pack"), null) : body.rest(),
  };
}

/**
 * A command list past MAX_RECEIVE_HEAD, and the capabilities its first line asked for: with
 * report-status, the refusal is answered in it, so git prints why.
 */
export class ListTooLong extends WireError {
  constructor(
    message: string,
    readonly capabilities: readonly string[],
  ) {
    super(message);
  }
}

/**
 * The capabilities after the NUL of a receive-pack request's first command, which a shallow clone's
 * `shallow` lines come before; none when unreadable.
 */
function firstLineCapabilities(buf: Uint8Array): string[] {
  let at = 0;
  let line;
  do {
    const length = Number.parseInt(
      decoder.decode(buf.subarray(at, at + 4)),
      16,
    );
    if (!Number.isInteger(length) || length < 4) return [];
    line = buf.subarray(at + 4, Math.min(at + length, buf.length));
    at += length;
  } while (decoder.decode(line.subarray(0, 8)) === "shallow ");
  const nul = line.indexOf(0);
  if (nul < 0) return [];
  return decoder
    .decode(line.subarray(nul + 1))
    .trim()
    .split(" ")
    .filter((c) => c !== "");
}

/** `s` with each control character (C0, DEL and C1, whose U+009B some terminals take as CSI) as "?": safe on a terminal. */
function printable(s: string): string {
  let out = "";
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    out += c < 0x20 || (c >= 0x7f && c <= 0x9f) ? "?" : ch;
  }
  return out;
}

/**
 * Why the pack was refused, as git prints it after "remote unpack failed: ". From a shallow clone, a
 * missing object is most likely history the clone doesn't have either: say how to get it.
 */
function unpackError(error: string, shallow: boolean): string {
  return shallow && error.startsWith("missing object ")
    ? `${error}: this clone is shallow, and the repository doesn't have the history below it. Run \`git fetch --unshallow\` against the repository you cloned, then push again`
    : error;
}

/** /git/receive's answer (NDJSON) as the client reads it: progress on band 2, then report-status. */
export function renderReceive(
  answer: Framed,
  call: {
    max: number;
    quiet: boolean;
    /** Pushed from a shallow clone. */
    shallow: boolean;
    /** The repository's page, `<origin>/<owner>/<name>`, as the client pushed to it: a report's link goes under it. */
    site: string;
  },
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        // An answer that breaks or ends before its report (repo or the engine gone mid-push) is
        // said on band 3, so git prints why rather than "unexpected disconnect": whether the push
        // landed isn't known here. Without a sideband there's nowhere to say it.
        const cut = (why: string) => {
          if (call.max === 0) throw new Error(`push answer cut short: ${why}`);
          c.enqueue(
            sideband(
              encoder.encode(
                `githost: the push's answer was cut short (${oneLine(why)}); fetch to see whether it arrived, then push again\n`,
              ),
              call.max,
              3,
            ),
          );
          c.close();
        };
        let line;
        try {
          line = await answer.line(isReceiveLine);
          // Progress the client didn't ask for is skipped here, so this pull still enqueues.
          while (
            line !== null &&
            "progress" in line &&
            (call.quiet || call.max === 0)
          )
            line = await answer.line(isReceiveLine);
        } catch (e) {
          return cut(e instanceof Error ? e.message : String(e));
        }
        if (line === null) return cut("it ended before its report");
        if ("progress" in line)
          return c.enqueue(
            sideband(encoder.encode(terminated(line.progress)), call.max, 2),
          );
        if ("refused" in line) {
          c.enqueue(
            reportStatus({
              unpack_error: line.message,
              results: [],
              sideband: call.max,
            }),
          );
          return c.close();
        }
        // The push's own messages (other work on its paths), on band 2 before the report: shown
        // even to a quiet client, which asked only not to see progress.
        const { link } = line.report;
        // Each line names other work's paths, which may hold any byte but NUL: a control
        // character (a newline, an escape) becomes "?", so no line can fake another `remote:`
        // line or drive the pusher's terminal.
        const messages = [
          ...(line.report.messages ?? []),
          ...(line.report.links ?? []).map(
            (l) =>
              l.text +
              ": " +
              (l.root === true ? new URL(call.site).origin : call.site) +
              l.path,
          ),
          ...(link === undefined
            ? []
            : [link.text + ": " + call.site + link.path]),
        ].map(printable);
        if (messages.length > 0 && call.max > 0)
          c.enqueue(
            sideband(
              encoder.encode(messages.map((m) => m + "\n").join("")),
              call.max,
              2,
            ),
          );
        c.enqueue(
          reportStatus({
            unpack_error:
              line.report.unpack === "ok"
                ? null
                : unpackError(line.report.unpack, call.shallow),
            results: line.report.refs.map((r) => ({
              ref: r.ref,
              error: "error" in r ? r.error : null,
            })),
            sideband: call.max,
          }),
        );
        c.close();
      },
      async cancel(reason) {
        await answer.cancel(reason);
      },
    },
    { highWaterMark: 1 },
  );
}

// ---- a framed stream: NDJSON lines, counted bytes, then the rest ----

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A body re-chunked for the hops that read it (GitDeps.slices), or as it arrives. */
export type Slicer = (
  body: ReadableStream<Uint8Array>,
) => ReadableStream<Uint8Array>;

/** A body read as it arrives. */
export const AS_IT_ARRIVES: Slicer = (body) => body;

/**
 * A byte stream read a line, a count or a parse at a time, then handed on whole. Its lines are read
 * as they arrive, so they pass at once; the rest (`read`) through `slices`, from the first byte
 * after them (the Worker's 1 MiB slices, sliced.ts).
 */
export class Framed {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf: Uint8Array = new Uint8Array(0);
  private ended = false;
  private sliced = false;

  constructor(
    private readonly stream: ReadableStream<Uint8Array>,
    private readonly slices: Slicer = AS_IT_ARRIVES,
  ) {
    this.reader = stream.getReader();
  }

  private async more(): Promise<boolean> {
    if (this.ended) return false;
    const { done, value } = await this.reader.read();
    if (done) {
      this.ended = true;
      return false;
    }
    this.buf = concat([this.buf, value]);
    return true;
  }

  private take(n: number): Uint8Array {
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }

  /** The next NDJSON line, checked by `is`; null at the end. A line that doesn't check throws. */
  async line<T>(is: (v: unknown) => v is T): Promise<T | null> {
    for (;;) {
      const nl = this.buf.indexOf(0x0a);
      if (nl >= 0) {
        const text = decoder.decode(this.take(nl + 1)).trim();
        if (text === "") continue;
        const v: unknown = JSON.parse(text);
        if (!is(v))
          throw new MalformedAnswer(
            `repo answered an unexpected line: ${text.slice(0, 200)}`,
          );
        return v;
      }
      if (this.buf.length > MAX_LINE)
        throw new MalformedAnswer(
          `repo answered a line over ${MAX_LINE} bytes`,
        );
      if (!(await this.more())) {
        if (this.buf.length === 0) return null;
        throw new Error("repo's answer ended inside a line");
      }
    }
  }

  /** The next NDJSON line, checked by `is`, left unread: the next `line` returns it again. */
  async peekLine<T>(is: (v: unknown) => v is T): Promise<T | null> {
    for (;;) {
      const nl = this.buf.indexOf(0x0a);
      if (nl >= 0) {
        const text = decoder.decode(this.buf.subarray(0, nl + 1)).trim();
        if (text === "") {
          this.take(nl + 1);
          continue;
        }
        const v: unknown = JSON.parse(text);
        if (!is(v))
          throw new MalformedAnswer(
            `repo answered an unexpected line: ${text.slice(0, 200)}`,
          );
        return v;
      }
      if (this.buf.length > MAX_LINE)
        throw new MalformedAnswer(
          `repo answered a line over ${MAX_LINE} bytes`,
        );
      if (!(await this.more())) {
        if (this.buf.length === 0) return null;
        throw new Error("repo's answer ended inside a line");
      }
    }
  }

  /** Exactly `n` bytes. */
  async bytes(n: number): Promise<Uint8Array> {
    while (this.buf.length < n)
      if (!(await this.more())) throw new Error("repo's answer ended early");
    return this.take(n);
  }

  /** The next chunk of the rest, or null at the end. */
  async read(): Promise<Uint8Array | null> {
    if (this.buf.length > 0) return this.take(this.buf.length);
    if (!this.sliced && !this.ended) {
      this.sliced = true;
      this.reader.releaseLock();
      this.reader = this.slices(this.stream).getReader();
    }
    return (await this.more()) ? this.take(this.buf.length) : null;
  }

  /**
   * Parse a prefix with `parse` (null: needs more bytes), reading at most `limit` bytes for it;
   * the bytes it consumed are dropped. null when it needs more than `limit`.
   */
  async until<T extends { consumed: number }>(
    limit: number,
    parse: (b: Uint8Array) => T | null,
  ): Promise<T | null> {
    for (;;) {
      const got = parse(this.buf);
      if (got !== null) {
        this.take(got.consumed);
        return got;
      }
      if (this.buf.length > limit) return null;
      if (!(await this.more())) throw new WireError("request ended early");
    }
  }

  /** What's read and not yet taken, left in place. */
  peek(): Uint8Array {
    return this.buf;
  }

  /** What's left, as a stream. */
  rest(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>(
      {
        pull: async (c) => {
          const chunk = await this.read();
          if (chunk === null) c.close();
          else c.enqueue(chunk);
        },
        cancel: (reason) => this.cancel(reason),
      },
      { highWaterMark: 1 },
    );
  }

  async cancel(reason: unknown): Promise<void> {
    this.ended = true;
    await this.reader.cancel(reason);
  }
}

/** The longest NDJSON line git reads from repo (a progress line, a report of many refs). */
const MAX_LINE = 4 * 1024 * 1024;

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of parts) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, " ");
}

// ---- checking repo's lines ----

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStrings(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function isRefused(v: Json): boolean {
  return (
    (v.refused === "auth" ||
      v.refused === "not-found" ||
      v.refused === "forbidden" ||
      v.refused === "grant-stale" ||
      v.refused === "grant-pending") &&
    typeof v.message === "string" &&
    (v.retryAfter === undefined || typeof v.retryAfter === "number")
  );
}

export function isFetchLine(v: unknown): v is FetchLine {
  if (!isRecord(v)) return false;
  if ("refused" in v) return isRefused(v);
  if ("error" in v) return typeof v.error === "string";
  if ("progress" in v) return typeof v.progress === "string";
  if ("pack" in v)
    return (
      v.pack === true &&
      (v.bytes === undefined ||
        (typeof v.bytes === "number" &&
          Number.isSafeInteger(v.bytes) &&
          v.bytes >= 0))
    );
  if ("stream" in v) {
    const s = v.stream;
    return (
      isRecord(s) &&
      isStrings(s.acks) &&
      typeof s.ready === "boolean" &&
      isRecord(s.shallowInfo) &&
      isStrings(s.shallowInfo.shallow) &&
      isStrings(s.shallowInfo.unshallow)
    );
  }
  if ("engine" in v) {
    const e = v.engine;
    return (
      isRecord(e) &&
      typeof e.bytes === "number" &&
      Number.isSafeInteger(e.bytes) &&
      e.bytes >= 0 &&
      (e.sideband === 0 || e.sideband === 1 || e.sideband === 2)
    );
  }
  return false;
}

export function isReceiveLine(v: unknown): v is ReceiveLine {
  if (!isRecord(v)) return false;
  if ("refused" in v) return isRefused(v);
  if ("progress" in v) return typeof v.progress === "string";
  if (!("report" in v) || !isRecord(v.report)) return false;
  const r = v.report;
  return (
    (r.link === undefined ||
      (isRecord(r.link) &&
        typeof r.link.text === "string" &&
        typeof r.link.path === "string" &&
        r.link.path.startsWith("/"))) &&
    (r.links === undefined ||
      (Array.isArray(r.links) &&
        r.links.every(
          (l) =>
            isRecord(l) &&
            typeof l.text === "string" &&
            typeof l.path === "string" &&
            l.path.startsWith("/") &&
            (l.root === undefined || l.root === true),
        ))) &&
    (r.messages === undefined ||
      (Array.isArray(r.messages) &&
        r.messages.every((m) => typeof m === "string"))) &&
    typeof r.unpack === "string" &&
    Array.isArray(r.refs) &&
    r.refs.every(
      (x) =>
        isRecord(x) &&
        typeof x.ref === "string" &&
        (x.ok === true || typeof x.error === "string"),
    )
  );
}
