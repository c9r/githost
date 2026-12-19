// Framed bodies (program design/repo-packs.md, "Authority"): a 4-byte big-endian length, that much
// JSON, then the payload's bytes untouched. The contract's (repo → EngineDomain) carry a grant and
// its scope; the native engine's (EngineDomain → Container, crates/engine main.rs `FramedHead`)
// carry the packs and the call's egress grants. These are the byte encoders: pure, so Node tests them;
// the stream readers are workerd's (engine-domain.ts).
import type { Command, Readable, TokensRule } from "./engine.ts";

const enc = new TextEncoder();

/** A git pkt-line holding `line`. */
function pkt(line: string): Uint8Array {
  const body = enc.encode(line);
  const len = (body.byteLength + 4).toString(16).padStart(4, "0");
  const out = new Uint8Array(body.byteLength + 4);
  out.set(enc.encode(len), 0);
  out.set(body, 4);
  return out;
}

/** The command list as git sends it, for the engine's own parse (`x-githost-parse`). */
export function commandList(commands: readonly Command[]): Uint8Array {
  const lines = commands.map((c) => pkt(`${c.old} ${c.new} ${c.ref}\n`));
  const flush = enc.encode("0000");
  const out = new Uint8Array(
    lines.reduce((n, l) => n + l.byteLength, 0) + flush.byteLength,
  );
  let at = 0;
  for (const l of lines) {
    out.set(l, at);
    at += l.byteLength;
  }
  out.set(flush, at);
  return out;
}

/** The native framed head (crates/engine main.rs `FramedHead`): length, then JSON. */
export function nativeHead(
  packs: readonly string[],
  grants: ReadonlyMap<string, string>,
  readable?: Readable,
  tokens?: TokensRule,
): Uint8Array {
  const json = enc.encode(
    JSON.stringify({
      packs,
      egress_grants: Object.fromEntries(grants),
      ...(readable === undefined ? {} : { readable }),
      ...(tokens === undefined
        ? {}
        : { tokens_allow: tokens.allow, tokens_report: tokens.report }),
    }),
  );
  const out = new Uint8Array(4 + json.byteLength);
  new DataView(out.buffer).setUint32(0, json.byteLength);
  out.set(json, 4);
  return out;
}
