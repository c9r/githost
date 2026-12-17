// What a call to Claude used, read from Claude's own answer as it passes the door (agent-egress.ts).
// This count is the agent's spend: Claude's answer is the one account of what a call used that
// nothing in the container can change. The plugin's report is a cross-check, written by code the
// agent can edit (program projects/runner/notebooks/hosted.md, "The door counts").
//
// Claude's Messages API gives usage in two shapes:
// - streamed (text/event-stream): `message_start` carries the model and the input's counts, and each
//   `message_delta` the counts so far, output's included. The last one seen holds;
// - whole (application/json): the message's `model` and `usage`.
// The answer passes on unchanged and as it comes. Only the few lines that carry usage are parsed.
//
// A stream says what its output came to only at its end (message_delta). One cut off before then (the
// client gone, the connection broken) has its output reckoned from the text it streamed, at a token
// for every three characters, which errs high: Anthropic bills what it wrote either way.

/** Token counts in githost's terms (auth's Session.ModelTokens), for one call. */
interface ClaudeUsed {
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheCreation: number;
  readonly cacheRead: number;
  /** The part of cacheCreation written to the one-hour cache. */
  readonly cacheCreation1h: number;
}

/** A whole answer bigger than this isn't kept to be read: no answer of Claude's comes near it. */
const MAX_WHOLE = 8 * 1024 * 1024;

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

const field = (from: unknown, name: string): unknown =>
  typeof from === "object" && from !== null
    ? Reflect.get(from, name)
    : undefined;

/** What's been read so far: each count once an answer gives it. */
type Seen = { -readonly [K in keyof ClaudeUsed]?: ClaudeUsed[K] | undefined };

/** What usage `seen` holds now that `usage` (a Messages API usage object) has come. */
function merge(seen: Seen, usage: unknown): Seen {
  const cache = field(usage, "cache_creation");
  const pick = (name: string, was: number | undefined): number | undefined =>
    count(field(usage, name)) ?? was;
  return {
    ...seen,
    input: pick("input_tokens", seen.input),
    output: pick("output_tokens", seen.output),
    cacheCreation: pick("cache_creation_input_tokens", seen.cacheCreation),
    cacheRead: pick("cache_read_input_tokens", seen.cacheRead),
    cacheCreation1h:
      count(field(cache, "ephemeral_1h_input_tokens")) ?? seen.cacheCreation1h,
  };
}

/** What a message (whole, or a stream's message_start's) says it used. */
function ofMessage(seen: Seen, message: unknown): Seen {
  const model = field(message, "model");
  return merge(
    typeof model === "string" && model !== "" ? { ...seen, model } : seen,
    field(message, "usage"),
  );
}

/** One stream event's data, if it's one that carries usage. */
function ofEvent(seen: Seen, data: string): Seen {
  // Most events are text as it's written: only these two are worth parsing.
  if (!data.includes('"message_start"') && !data.includes('"message_delta"'))
    return seen;
  let event: unknown;
  try {
    event = JSON.parse(data);
  } catch {
    return seen;
  }
  const type = field(event, "type");
  if (type === "message_start") return ofMessage(seen, field(event, "message"));
  if (type === "message_delta") return merge(seen, field(event, "usage"));
  return seen;
}

/** Characters a stream's text is reckoned at per output token when it's cut off: few, so it errs high. */
const CHARS_PER_TOKEN = 3;

/** The characters a content event streamed: text, thinking or a tool's input. */
function writtenBy(data: string): number {
  if (!data.includes('"content_block_delta"')) return 0;
  let event: unknown;
  try {
    event = JSON.parse(data);
  } catch {
    return 0;
  }
  if (field(event, "type") !== "content_block_delta") return 0;
  const delta = field(event, "delta");
  let chars = 0;
  for (const name of ["text", "thinking", "partial_json"]) {
    const part = field(delta, name);
    if (typeof part === "string") chars += part.length;
  }
  return chars;
}

/** Whether a stream event is its end, after which its usage is whole. */
function isStop(data: string): boolean {
  if (!data.includes('"message_stop"')) return false;
  try {
    return field(JSON.parse(data), "type") === "message_stop";
  } catch {
    return false;
  }
}

/**
 * The counts, once there's a model to price them by; undefined when the answer said nothing. Output is
 * at least what `written` characters of streamed text come to (0 for an answer that ended).
 */
function done(seen: Seen, written: number): ClaudeUsed | undefined {
  if (seen.model === undefined) return undefined;
  return {
    model: seen.model,
    input: seen.input ?? 0,
    output: Math.max(seen.output ?? 0, Math.ceil(written / CHARS_PER_TOKEN)),
    cacheCreation: seen.cacheCreation ?? 0,
    cacheRead: seen.cacheRead ?? 0,
    cacheCreation1h: Math.min(
      seen.cacheCreation1h ?? 0,
      seen.cacheCreation ?? 0,
    ),
  };
}

/**
 * `body` passed on as it comes, and what it says the call used: settled once it ends, or is cut off
 * (what was used up to then is still owed, its output reckoned from what it streamed), with undefined
 * when it said nothing. `ended` settles with it: whether the answer was read to its end (a stream's
 * message_stop, a whole message parsed), so its counts are Claude's own and not a reckoning.
 */
function reading(
  body: ReadableStream<Uint8Array>,
  type: string,
): {
  readonly body: ReadableStream<Uint8Array>;
  readonly used: Promise<ClaudeUsed | undefined>;
  readonly ended: Promise<boolean>;
} {
  const streamed = type.includes("text/event-stream");
  const decoder = new TextDecoder();
  let seen: Seen = {};
  let line = "";
  let whole = "";
  let over = false;
  let stopped = false;
  let written = 0;
  let settle: (used: ClaudeUsed | undefined) => void = () => undefined;
  let settleEnded: (ended: boolean) => void = () => undefined;
  const used = new Promise<ClaudeUsed | undefined>((ok) => {
    settle = ok;
  });
  const ended = new Promise<boolean>((ok) => {
    settleEnded = ok;
  });
  const event = (data: string): void => {
    seen = ofEvent(seen, data);
    if (!stopped) written += writtenBy(data);
    stopped ||= isStop(data);
  };
  const read = (text: string): void => {
    if (!streamed) {
      if (!over && whole.length + text.length <= MAX_WHOLE) whole += text;
      else over = true;
      return;
    }
    const lines = (line + text).split("\n");
    line = lines.pop() ?? "";
    for (const l of lines) if (l.startsWith("data:")) event(l.slice(5).trim());
  };
  const finish = (): void => {
    read(decoder.decode());
    if (streamed && line.startsWith("data:")) event(line.slice(5).trim());
    line = "";
    if (!streamed && !over)
      try {
        seen = ofMessage(seen, JSON.parse(whole));
        stopped = seen.model !== undefined;
      } catch {
        // Not a message: nothing to count.
      }
    settle(done(seen, stopped ? 0 : written));
    settleEnded(stopped);
  };
  const through = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) {
      out.enqueue(chunk);
      read(decoder.decode(chunk, { stream: true }));
    },
    flush: finish,
    cancel: finish,
  });
  void body.pipeTo(through.writable).catch(finish);
  return { body: through.readable, used, ended };
}

export type { ClaudeUsed as Used };
export { reading };
