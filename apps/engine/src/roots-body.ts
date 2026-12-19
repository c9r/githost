// A reclaim job's body for the engine: the roots object the Repo stored, with the job's delta from
// it applied as it streams (projects/platform/notebooks/pack-upkeep.md, step 2b, in the program
// repository).
import type { RootsDelta } from "./engine.ts";

const OID = /^[0-9a-f]{40}$/;

/**
 * `body`'s fields and `roots`: the ids `stored` lists, one a line, streamed into the JSON a line at a
 * time, so nothing holds the list. With a `delta`, the stored ids it removes are left out, its
 * visible ids follow the object's first `delta.base` lines (those a clone may reach), and its kept
 * ids follow the rest: only the delta is held. A line that isn't an object id, an object that ends
 * inside a line, one shorter than `delta.base`, or a list of other than `count` roots when it's
 * given, fails the stream, and with it the job.
 */
function rootsBody(
  stored: ReadableStream<Uint8Array>,
  body: Record<string, unknown>,
  rootsKey: string,
  delta?: RootsDelta,
  count?: number,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const head = JSON.stringify(body);
  const removed = new Set(delta?.removed ?? []);
  const shownAt = delta?.base ?? 0;
  let partial = "";
  let first = true;
  let line = 0;
  let shown = delta === undefined;
  let sent = 0;
  const ids = (list: readonly string[]): string => {
    let out = "";
    for (const id of list) {
      sent++;
      out += (first ? '"' : ',"') + id + '"';
      first = false;
    }
    return out;
  };
  // The delta's visible ids, once, where the object's visible part ends.
  const showAdded = (): string => {
    if (shown) return "";
    shown = true;
    return ids(delta?.visible ?? []);
  };
  const roots = new TransformStream<Uint8Array, Uint8Array>({
    start(c) {
      c.enqueue(
        encoder.encode(
          head.slice(0, -1) + (head === "{}" ? "" : ",") + '"roots":[',
        ),
      );
    },
    transform(chunk, c) {
      const lines = (partial + decoder.decode(chunk, { stream: true })).split(
        "\n",
      );
      partial = lines.pop() ?? "";
      let out = "";
      for (const id of lines) {
        if (!OID.test(id)) throw new Error(`Not an object id in ${rootsKey}`);
        if (line === shownAt) out += showAdded();
        line++;
        if (!removed.has(id)) out += ids([id]);
      }
      if (out !== "") c.enqueue(encoder.encode(out));
    },
    flush(c) {
      if (partial + decoder.decode() !== "")
        throw new Error(`${rootsKey} ends inside a line`);
      if (line < shownAt)
        throw new Error(
          `${rootsKey} lists ${String(line)} roots, fewer than its ${String(shownAt)} visible`,
        );
      const tail = showAdded() + ids(delta?.kept ?? []);
      // A list of another length than the Repo counted is never walked: the job fails.
      if (count !== undefined && sent !== count)
        throw new Error(
          `${rootsKey} with its delta gives ${String(sent)} roots, not the ${String(count)} the job was sent`,
        );
      c.enqueue(encoder.encode(tail + "]}"));
    },
  });
  return stored.pipeThrough(roots);
}

export { rootsBody };
