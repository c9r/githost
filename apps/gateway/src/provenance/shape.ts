// The `provenance` object (docs/api/record.md "Provenance"): on commits, blame commits, pull
// requests' commits, GET …/provenance/{sha}. Identity comes only from githost's own records of
// the authenticated pusher (store.ts); a commit's trailers add only claimed sessions (`trailer`).
import { chainJson, parseChain, type ProvRow, type Via } from "./store";

export type Provenance = {
  pushed_by: {
    login: string;
    id: number | null;
    type: "Bot" | "User";
    kind: string;
  } | null;
  on_behalf_of: { login: string; id: number | null } | null;
  /** V2: the pushing agent's creators, nearest first, ending at a person; [] for a person or a root agent. */
  chain: { login: string; id: number; type: string }[];
  sessions: { url: string; via: Via }[];
  origin?: string | undefined;
};

/** `row`: the stored record (or undefined: not pushed through githost's records); `trailers`: the engine's `sessions`. */
export function provenanceJson(
  row: ProvRow | undefined,
  trailers: string[] | undefined,
): Provenance {
  // A squash commit's trailers are the sessions githost carried into it (merge.rs).
  const tv: Via = row?.session_via === "squash" ? "squash" : "trailer";
  const sessions: { url: string; via: Via }[] = (trailers ?? []).map((url) => ({
    url,
    via: tv,
  }));
  if (
    row?.session !== undefined &&
    row.session !== null &&
    !sessions.some((s) => s.url === row.session)
  )
    sessions.push({ url: row.session, via: row.session_via ?? "push" });
  const origin = row?.origin ?? undefined;
  return {
    pushed_by:
      row !== undefined
        ? {
            login: row.agent,
            id: row.agent_id,
            type: row.kind === "agent" ? "Bot" : "User",
            kind: row.kind,
          }
        : null,
    on_behalf_of:
      row !== undefined && row.owner !== null
        ? { login: row.owner, id: row.owner_id }
        : null,
    chain: chainJson(parseChain(row?.chain ?? null)),
    sessions,
    ...(origin !== undefined ? { origin } : {}),
  };
}
