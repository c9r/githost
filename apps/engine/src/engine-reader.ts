// EngineReader (program design/engine-reads.md): a pool of read-only engines, `reader-<i>`, each
// fronting its own Container, that build fetches for any repository a valid fetch grant names.
// Writes stay with each repository's EngineDomain; reads don't need one place. RepoService picks
// the reader (by the fork network, rendezvous-hashed), and RepoDomain's plan already carries all a
// build needs: the grant, its listed keys, the tags, deepen-not, `readable`. A reader holds nothing
// durable and never calls the writer.
//
// It is an EngineDomain with five differences:
// - one route, POST /upload-pack;
// - any repository's grant, as long as it writes nothing (`write` null);
// - its Container's egress reads packs only (egress.ts `readOnly`), under each call's token;
// - one size, the largest class: a reader is sized for the pool, not for one repository;
// - admission by each build's estimated memory (reader-admission.ts), as a fast pre-check before
//   the client's request is read. A full reader answers 503 `reader-busy` at once to a try that
//   has a second choice; a last choice (`x-githost-last-choice: 1`) waits for room until shortly
//   before its grant expires. A build that goes to R2 as a flight (program clone-via-r2.md) holds
//   its room until the flight ends, as a follow through this reader sees it (`done`, `inline` or
//   `failed`), or FLIGHT_HOLD_MS after its head at most: its head answers at once, and releasing
//   there would admit every build and never spill. A second build of a flight already held takes
//   no room of its own: the engine builds it once. Held rooms live in memory only, as the
//   admission does: a reset forgets both together, so nothing waits on a release that can't come;
// - its Container starts in reader mode (`GITHOST_ENGINE_READER=1`, eng-flight): the engine
//   serves upload-pack and flights only.
//
// Calls: as EngineDomain's upload-pack, 1 (2 with packs to forget).
import { importIssuerKeys, sealExpiry } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { EgressProps } from "./egress.ts";
import { LAST_CHOICE, READER_BUSY, type UploadPackHead } from "./engine.ts";
import { EngineDomain } from "./engine-domain.ts";
import { FLIGHT_HOLD_MS } from "./flight-bounds.ts";
import type { EngineSize } from "./engine-size.ts";
import type { Verified } from "./grants.ts";
import {
  Admission,
  buildWeight,
  FlightHolds,
  watchingFollow,
  QUEUE_MS,
  READER_MEMORY,
  readerBudget,
} from "./reader-admission.ts";

/** What a last choice leaves its build before the grant's end (design §2: a typical incremental build). */
export const BUILD_MARGIN_MS = 3 * 60_000;
/** Seconds a busy refusal asks a client to wait. */
const BUSY_RETRY_S = 30;

/** The engine's header for how long a last choice may queue (eng-flight's gate): Unix seconds. */
const WAIT_UNTIL = "x-githost-wait-until";

/** When a last choice stops waiting for room, in ms: its grant's end less a build's margin. */
function lastChoiceUntil(grant: string): number {
  const exp = sealExpiry(grant);
  return (exp ?? Date.now()) - BUILD_MARGIN_MS;
}

/** A reader's size: past every class's limits, so it's always the largest (classFor) and never outgrown. */
const READER_SIZE: EngineSize = { objects: Number.MAX_SAFE_INTEGER };

/** A flight's hash, from its head's answer (`x-githost-flight`). */
const FLIGHT = "x-githost-flight";

export class EngineReader extends EngineDomain {
  private admission: Admission | undefined;
  /** Rooms held for flights this reader built, until each ends. */
  private readonly holds = new FlightHolds(FLIGHT_HOLD_MS);

  /** Two routes: POST /upload-pack, and POST /flight/follow for the flights it builds. */
  protected override async route(req: Request): Promise<Response> {
    if (req.method !== "POST")
      throw new HttpError({ status: 405, message: "POST only" });
    const path = new URL(req.url).pathname;
    if (path !== "/upload-pack" && path !== "/flight/follow")
      throw new HttpError({ status: 404, message: "Not found" });
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    return path === "/upload-pack"
      ? await this.uploadPack(req, keys)
      : await this.follow(req, keys);
  }

  /** Any repository's grant that writes nothing. */
  protected override servesGrant(v: Verified): void {
    if (v.claim.write !== null)
      throw new HttpError({
        status: 403,
        type: "grant-write",
        message: "A reader serves reads only",
      });
  }

  /** Any repository's packs, reads only, each call under its own token (egress.ts). */
  protected override egressProps(): EgressProps {
    return { reader: true };
  }

  protected override size(): EngineSize {
    return READER_SIZE;
  }

  /** Reader mode (eng-flight): the engine serves upload-pack and flights, nothing else. */
  protected override containerEnv(): Record<string, string> {
    return { GITHOST_ENGINE_READER: "1" };
  }

  /** The follow's events as they pass, and the flight's room released when one says it ended. */
  protected override async followVerified(
    v: Verified,
    hash: string,
    from: number,
    wait: boolean,
  ): Promise<Response> {
    const res = await super.followVerified(v, hash, from, wait);
    if (!res.ok || res.body === null) return res;
    return new Response(
      watchingFollow(res.body, () => {
        this.holds.end(hash);
      }),
      res,
    );
  }

  /**
   * What the engine's gate is told (eng-flight): a last choice queues until its grant's end less a
   * build's margin (`x-githost-wait-until`, Unix seconds); any other try is answered busy at once
   * when the gate is full, before its body is read, so RepoService spills it.
   */
  protected override waitHeaders(
    v: Verified & { grant: string },
    req: Request,
  ): Record<string, string> {
    if (req.headers.get(LAST_CHOICE) !== "1") return {};
    return {
      [LAST_CHOICE]: "1",
      [WAIT_UNTIL]: String(Math.floor(lastChoiceUntil(v.grant) / 1000)),
    };
  }

  /** Admitted first, then forwarded; the room is released once the answer has been read. */
  protected override async uploadPackVerified(
    v: Verified & { grant: string },
    h: UploadPackHead,
    rest: ReadableStream<Uint8Array> | null,
    req: Request,
  ): Promise<Response> {
    const admission = this.admitter();
    const weight = buildWeight(h.objects);
    if (!admission.fits(weight))
      // RepoService sends such a build to the writer first; one that arrives anyway is refused
      // plainly rather than admitted to be killed for its memory.
      throw new HttpError({
        status: 507,
        type: "reader-too-large",
        message: "This fetch needs more memory than a reader has",
      });
    const last = req.headers.get(LAST_CHOICE) === "1";
    const waitMs = last ? lastChoiceUntil(v.grant) - Date.now() : QUEUE_MS;
    const started = Date.now();
    const release = await admission.enter(weight, waitMs);
    if (release === undefined) {
      await rest?.cancel();
      console.log(
        `reader: busy for ${v.claim.repo} (${String(admission.inFlight())} bytes in flight, ${String(admission.queued())} queued, last choice ${String(last)})`,
      );
      throw new HttpError({
        status: 503,
        type: READER_BUSY,
        message: "githost's readers are full; try again in a minute",
        retryAfter: BUSY_RETRY_S,
      });
    }
    const waited = Date.now() - started;
    if (waited > 1000)
      console.log(
        `reader: ${v.claim.repo} admitted after ${String(waited)} ms queued`,
      );
    let res: Response;
    try {
      res = await super.uploadPackVerified(v, h, rest, req);
    } catch (e) {
      release();
      throw e;
    }
    const flight = res.headers.get(FLIGHT);
    if (flight !== null && res.ok) {
      this.holds.hold(flight, release);
      return res;
    }
    if (res.body === null) {
      release();
      return res;
    }
    return new Response(releasing(res.body, release), res);
  }

  /** Flights holding room (tests). */
  heldFlights(): string[] {
    return this.holds.flights();
  }

  private admitter(): Admission {
    this.admission ??= new Admission(readerBudget(READER_MEMORY));
    return this.admission;
  }
}

/** `body`, calling `release` once it has been read to its end, failed or been cancelled. */
function releasing(
  body: ReadableStream<Uint8Array>,
  release: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else controller.enqueue(value);
      } catch (e) {
        release();
        controller.error(e);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
}
