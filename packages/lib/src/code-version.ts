// Which upload of a Worker the code answering runs (scripts/selfhost/serving.ts): Cloudflare's version
// metadata binding (`VERSION`, config/worker-config.ts), whose tag is the commit a deploy uploaded
// from. A Durable Object can keep answering on the earlier upload for minutes after a deploy
// reports every Worker on the new one, so the deploy asks the objects themselves (`GET /version`)
// before it calls the instance done. Pure, so a front's entry and a Domain share it.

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

function codeVersionOf(binding: VersionMetadata | undefined): CodeVersion {
  if (binding === undefined) return { tag: null, id: null };
  return {
    tag: binding.tag === "" ? null : binding.tag,
    id: binding.id === "" ? null : binding.id,
  };
}

export type { CodeVersion, VersionMetadata };
export { codeVersionOf };
