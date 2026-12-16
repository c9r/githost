// A body read up to a byte cap (engine-client.ts's code actions, plan-route.ts): refused past it, whether
// its length is declared or only seen as it streams, before parsing. Typed by what it reads, so it
// checks under Node's types (its test) and Workers' alike.

import { HttpError } from "@githost/lib/http-error";

/** What jsonWithin reads of a response: its declared length and its body. */
export interface JsonBody {
  readonly headers: { get(name: string): string | null };
  readonly body: {
    cancel(): Promise<void>;
    getReader(): { read(): Promise<unknown>; cancel(): Promise<void> };
  } | null;
}

/** A stream read's bytes, or null at its end (a byte stream's chunks are Uint8Array). */
function chunkOf(read: unknown): Uint8Array | null {
  if (typeof read !== "object" || read === null) return null;
  const value: unknown = Reflect.get(read, "value");
  return Reflect.get(read, "done") !== true && value instanceof Uint8Array
    ? value
    : null;
}

/**
 * A JSON body read up to `max` bytes, else a 502: refused on a declared length past it, or as soon
 * as the stream crosses it, before parsing.
 */
export async function jsonWithin(res: JsonBody, max: number): Promise<unknown> {
  const bytes = await bytesWithin(res, max, {
    status: 502,
    type: "engine",
    message: "engine: the answer is over " + String(max / 1024 / 1024) + " MiB",
  });
  return bytes === null ? null : JSON.parse(new TextDecoder().decode(bytes));
}

/** A body's bytes, up to `max` of them, else `over` thrown; null for none. */
export async function bytesWithin(
  res: JsonBody,
  max: number,
  over: {
    readonly status: number;
    readonly type: string;
    readonly message: string;
  },
): Promise<Uint8Array | null> {
  const tooLarge = (): never => {
    throw new HttpError(over);
  };
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel();
    return tooLarge();
  }
  if (res.body === null) return null;
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const value = chunkOf(await reader.read());
    if (value === null) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return tooLarge();
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.byteLength;
  }
  return bytes;
}
