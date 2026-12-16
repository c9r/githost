// Which upload of a Worker the code answering runs (scripts/selfhost/serving.ts): Cloudflare's version
// metadata binding (`VERSION`, config/worker-config.ts), whose tag is the commit a deploy uploaded
// from. A Durable Object can keep answering on the earlier upload for minutes after a deploy
// reports every Worker on the new one, so the deploy asks the objects themselves (`GET /version`)
// before it calls the instance done. Pure, so a front's entry and a Domain share it.
//
// A version made by a secret's change (wrangler secret put or bulk) carries the previous one's
// bindings but not its tag, so the deploy also sets the commit as a plain variable, GITHOST_COMMIT,
// which such a version keeps. Every reader passes both here, so /healthz/version, /api/instance, the
// objects' GET /version and the engine's backup agree on what's deployed after a secret's change.

/** The binding, as far as this reads it (the runtime's WorkerVersionMetadata satisfies it). */
interface VersionMetadata {
  readonly id: string;
  readonly tag: string;
}

/**
 * `GET /version`'s answer. JSON's null where there is none: no binding (the Vitest pool binds
 * none), or an upload with no tag.
 */
interface CodeVersion {
  readonly tag: string | null;
  readonly id: string | null;
}

/**
 * What's deployed: the version's tag, or, where a secret's change left it without one, `commit`
 * (the Worker's GITHOST_COMMIT). The tag wins whenever there is one, so a stale variable never
 * overrides it. The id is the version's own either way.
 */
function codeVersionOf(
  binding: VersionMetadata | undefined,
  commit?: string | undefined,
): CodeVersion {
  const tagged =
    binding !== undefined && binding.tag !== "" ? binding.tag : undefined;
  const kept = commit?.trim();
  return {
    tag: tagged ?? (kept !== undefined && kept !== "" ? kept : null),
    id: binding === undefined || binding.id === "" ? null : binding.id,
  };
}

export type { CodeVersion, VersionMetadata };
export { codeVersionOf };
