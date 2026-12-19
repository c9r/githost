// Engine fakes for the Repo Domain's ports: `noEngine` for tests that never reach the engine (a
// call fails the test), and `engineAnswering` for those that do, recording each call.
import {
  type CodeAction,
  type CodeActions,
  type Granted,
  type JobRequest,
  type RootsRead,
  rootsDigest,
} from "@githost/engine/contract";
import type * as Engine from "../../src/repo/engine-port.ts";

const unexpected = (what: string): Promise<never> =>
  Promise.reject(new Error("unexpected engine call: " + what));

const noEngine: Engine.Port = {
  code(_granted, action) {
    return unexpected(action);
  },
  receiveNothing() {
    return unexpected("receiveNothing");
  },
  listPacks() {
    return unexpected("listPacks");
  },
  deletePacks() {
    return unexpected("deletePacks");
  },
  putPack() {
    return unexpected("putPack");
  },
  putRoots() {
    return unexpected("putRoots");
  },
  startJob() {
    return unexpected("startJob");
  },
  revive() {
    return unexpected("revive");
  },
  adopt() {
    return unexpected("adopt");
  },
  searchCode() {
    return unexpected("searchCode");
  },
  logRange() {
    return unexpected("logRange");
  },
  logParts() {
    return unexpected("logParts");
  },
  deleteLogs() {
    return unexpected("deleteLogs");
  },
};

/**
 * A fake engine's R2: the keys stored, listed `page` at a time, and deleted, each call recorded
 * in `calls` (`list` or `delete`).
 */
function enginePacks(
  stored: Set<string>,
  calls: string[],
  page = 1000,
): Engine.Port {
  return {
    ...noEngine,
    listPacks(repo, cursor, area) {
      calls.push(area === undefined ? "list" : `list ${area}`);
      // Code search's segments and flights' parts are listed whole (`search/<repo>/…`,
      // `flights/<repo>/…`), packs under `<repo>/`.
      const under = area === undefined ? `${repo}/` : `${area}/${repo}/`;
      const all = [...stored].filter((k) => k.startsWith(under)).sort();
      const from = cursor === null ? 0 : Number(cursor);
      const objects = all
        .slice(from, from + page)
        .map((key) => ({ key, uploaded: 0, size: 1 }));
      return Promise.resolve({
        objects,
        cursor: from + page < all.length ? String(from + page) : null,
      });
    },
    deletePacks(repo, keys) {
      calls.push("delete");
      for (const k of keys) {
        if (
          !k.startsWith(`${repo}/`) &&
          !k.startsWith(`search/${repo}/`) &&
          !k.startsWith(`flights/${repo}/`)
        )
          return Promise.reject(new Error(`${k} isn't ${repo}'s`));
        stored.delete(k);
      }
      return Promise.resolve(keys.length);
    },
  };
}

interface EngineCall {
  readonly action: CodeAction;
  readonly params: unknown;
}

/** A fake answering `mergeability` with `answer`, recording calls in `calls`. */
function engineAnswering(
  answer: Engine.Answer<CodeActions["mergeability"]["answer"]>,
  calls: EngineCall[],
): Engine.Port {
  return {
    ...noEngine,
    code<T>(
      _granted: Granted,
      action: CodeAction,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      calls.push({ action, params });
      if (action !== "mergeability")
        return Promise.reject(new Error("unexpected engine call: " + action));
      // The one action this fake answers: the caller's T is mergeability's answer.
      return Promise.resolve(answer as Engine.Answer<T>);
    },
  };
}

/**
 * A fake answering `push-hooks` as the engine does when no hook's paths or content matched (api.rs
 * push-hooks: `{}`), recording calls in `calls`.
 */
function engineHooks(calls: EngineCall[]): Engine.Port {
  return {
    ...noEngine,
    code<T>(
      _granted: Granted,
      action: CodeAction,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      calls.push({ action, params });
      if (action !== "push-hooks")
        return Promise.reject(new Error("unexpected engine call: " + action));
      // The one action this fake answers: the caller's T is push-hooks' answer.
      return Promise.resolve({ ok: true, value: {} } as Engine.Answer<T>);
    },
  };
}

/**
 * What an engine's report says of the roots each job was given (engine.ts RootsRead), by job id:
 * kept by `attest` at the job's start, as EngineDomain keeps it, for a fake report to carry.
 */
const attested = new Map<string, RootsRead>();

/** Keep what the job `req` starts will say of its roots, when it has them (a scan, rewrite or check). */
async function attest(req: JobRequest): Promise<void> {
  const { job } = req;
  if (job.kind === "scan" || job.kind === "rewrite" || job.kind === "check")
    attested.set(req.job_id, {
      key: job.roots.key,
      count: job.roots.count ?? null,
      digest: await rootsDigest(job.roots),
    });
}

/** The `roots` a report for the job `jobId` carries, if it was given any. */
function rootsRead(jobId: string): { roots?: RootsRead } {
  const read = attested.get(jobId);
  return read === undefined ? {} : { roots: read };
}

export type { EngineCall };
export {
  noEngine,
  engineAnswering,
  engineHooks,
  enginePacks,
  attest,
  rootsRead,
};
