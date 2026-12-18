// The RunnerQueue Domain's typed client (backend-client): one function per route in
// runner-queue-routes.ts, each one DO subrequest, but `GET /channel`, which api forwards as a
// WebSocket upgrade. Callers: api's runner registration routes as the owner (create, view, revoke,
// setCapacity); repo's ci dispatch, Account's sessions and the wake consumer (enqueue); api's
// runner routes, forwarding the runner's seal (take, ack, state, agent, report).

import { pathSegment as seg } from "../client-url.ts";
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as RunnerQueue from "./runner-queue.ts";
import { objectName } from "./runner-queue.ts";

type Method = "GET" | "POST" | "PUT";

/** One call to the RunnerQueue at `ref`; a non-2xx answer is thrown as the HttpError it carries. */
async function callRunnerQueue(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.RunnerQueueDomain.getByName(objectName(ref));
  const response = await fetchDomain(
    stub,
    "https://runner-queue.local" + path,
    {
      method,
      headers: {
        ...formatAuthorization(access.token),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/** `POST /` (the owner). 409 `constructed` once it exists. */
async function createRunnerQueue(
  access: RunnerQueue.DomainAccess,
  def: RunnerQueue.Def,
): Promise<RunnerQueue.Val> {
  return (
    await callRunnerQueue(access, def, "POST", "/", def)
  ).json<RunnerQueue.Val>();
}

/** `GET /` (the owner or the runner). */
async function viewRunnerQueue(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<RunnerQueue.ViewAnswer> {
  return (
    await callRunnerQueue(access, ref, "GET", "/")
  ).json<RunnerQueue.ViewAnswer>();
}

/**
 * `GET /placement` (auth's start): whether a computer can take a start now, online and with room,
 * read from the queue's memory (MECHANISMS.md §8, placement at start). Writes nothing.
 */
async function placementOf(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<RunnerQueue.Placement> {
  return (
    await callRunnerQueue(access, ref, "GET", "/placement")
  ).json<RunnerQueue.Placement>();
}

/** `POST /revoke` (the owner). Idempotent. */
async function revokeRunnerQueue(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<void> {
  await callRunnerQueue(access, ref, "POST", "/revoke");
}

/** `PUT /capacity` (the owner). */
async function setRunnerQueueCapacity(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  body: RunnerQueue.CapacityBody,
): Promise<RunnerQueue.Val> {
  return (
    await callRunnerQueue(access, ref, "PUT", "/capacity", body)
  ).json<RunnerQueue.Val>();
}

/** `POST /jobs` (the owner, repo `dispatch`, auth `session` or `wake`). 409 with an EnqueueRefusal. */
async function enqueueRunnerJob(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  body: RunnerQueue.EnqueueBody,
): Promise<RunnerQueue.EnqueueAnswer> {
  return (
    await callRunnerQueue(access, ref, "POST", "/jobs", body)
  ).json<RunnerQueue.EnqueueAnswer>();
}

/** `POST /jobs/take` (the runner), saying the size of the container it runs in, when it knows. */
async function takeRunnerJob(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  size?: string,
): Promise<RunnerQueue.TakeAnswer> {
  return (
    await callRunnerQueue(
      access,
      ref,
      "POST",
      "/jobs/take",
      size === undefined ? undefined : { size },
    )
  ).json<RunnerQueue.TakeAnswer>();
}

/** `POST /jobs/:jobId/ack` (the runner). 404 unless the job is this runner's. */
async function ackRunnerJob(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  jobId: string,
  result: RunnerQueue.JobResult,
): Promise<RunnerQueue.AckAnswer> {
  return (
    await callRunnerQueue(
      access,
      ref,
      "POST",
      "/jobs/" + seg(jobId) + "/ack",
      result,
    )
  ).json<RunnerQueue.AckAnswer>();
}

/** `PUT /sessions/:sessionId/state` (the runner). */
async function setRunnerSessionState(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  sessionId: string,
  body: RunnerQueue.StateBody,
): Promise<void> {
  await callRunnerQueue(
    access,
    ref,
    "PUT",
    "/sessions/" + seg(sessionId) + "/state",
    body,
  );
}

/** `GET /sessions/:sessionId/agent` (the runner). */
async function runnerSessionAgent(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  sessionId: string,
): Promise<RunnerQueue.SessionAgentAnswer> {
  return (
    await callRunnerQueue(
      access,
      ref,
      "GET",
      "/sessions/" + seg(sessionId) + "/agent",
    )
  ).json<RunnerQueue.SessionAgentAnswer>();
}

/** `POST /report` (the runner). 413 past the report caps. */
async function reportRunner(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  report: RunnerQueue.Report,
): Promise<RunnerQueue.ReportAnswer> {
  return (
    await callRunnerQueue(access, ref, "POST", "/report", report)
  ).json<RunnerQueue.ReportAnswer>();
}

/** `POST /ended` (the runner's seal, for the engine alone: api's /api/runner/ended). */
async function runnerEnded(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  body: RunnerQueue.EndedBody,
): Promise<void> {
  await callRunnerQueue(access, ref, "POST", "/ended", body);
}

/** `POST /ran` (the runner's seal, for the engine alone: api's /api/runner/ran). */
async function runnerRan(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  ran: RunnerQueue.Ran,
): Promise<void> {
  await callRunnerQueue(access, ref, "POST", "/ran", { ran });
}

/**
 * `GET /machine/:op` or `PUT /machine/file` (auth, for the runner's agent): a person's call into a container
 * runner's agent's machine (program#394), carried as it came. The answer is returned as it is, a refusal
 * included, so a shell's WebSocket (101) and a file's body pass through untouched. One call.
 */
async function machineCall(
  access: {
    readonly RunnerQueueDomain: {
      getByName(name: string): {
        fetch(input: string, init?: RequestInit): Promise<Response>;
      };
    };
    readonly token: string;
  },
  ref: RunnerQueue.Ref,
  op: string,
  request: Request,
  /** The person auth let in: the container refuses anyone else when it holds a person's own secrets. */
  by: number,
): Promise<Response> {
  const stub = access.RunnerQueueDomain.getByName(objectName(ref));
  const url = new URL(request.url);
  const headers = new Headers(formatAuthorization(access.token));
  headers.set("x-githost-by", String(by));
  for (const name of [
    "upgrade",
    "content-type",
    "content-length",
    "if-none-match",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const put = request.method === "PUT";
  return await stub.fetch(
    "https://runner-queue.local/machine/" + seg(op) + url.search,
    {
      method: put ? "PUT" : "GET",
      headers,
      ...(put ? { body: request.body } : {}),
    },
  );
}

export {
  machineCall as machine,
  runnerRan as ran,
  ackRunnerJob as ack,
  createRunnerQueue as create,
  enqueueRunnerJob as enqueue,
  placementOf as placement,
  runnerEnded as ended,
  reportRunner as report,
  revokeRunnerQueue as revoke,
  runnerSessionAgent as agent,
  setRunnerQueueCapacity as setCapacity,
  setRunnerSessionState as state,
  takeRunnerJob as take,
  viewRunnerQueue as view,
};
