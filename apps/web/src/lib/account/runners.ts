// Runners as the settings pages read and write them, a person's or an organization's, on the
// target clients with the viewer's seal: the owner's list, each runner's row and its credential on
// the owner's Account (auth's runner client), and a runner's own view (when it last reported, its
// free disk, its sessions, folders and newest jobs) on its RunnerQueue (repo). The shapes are
// lib/sessions.ts's Runner, so the pages render as they did on the gateway.
//
// Bounds, in subrequests: listRunners 1 (the Account's list);
// loadRunner 4 (the Account's runner, who may start agents on it and its RunnerQueue's view together,
// then the directory's names); runnersPost 2 (allow: the directory's id for a login, then the
// Account's list; disallow: the list alone; the others: the Account's register, capacity or remove, then the same on the runner's
// RunnerQueue: constructed, sized or revoked, as main's routes did, so the queue takes no more than
// the owner allows and a removed runner takes nothing).

import * as RunnerClient from "@githost/auth/runner-client";
import type * as AuthRunner from "@githost/auth/runner";
import {
  accountByLogin,
  agentsByLogins,
  isAgentId,
  MAX_NAMED,
  namedByIds,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type { Runner } from "../sessions";
import type { Services } from "../services/request";

/** Whose runners: the account's id (the viewer's, or an org's) and its login. */
export interface RunnersOwner {
  readonly id: number;
  readonly login: string;
  /** A person's or an organization's: its RunnerQueue is constructed with it. */
  readonly type: "User" | "Organization";
}

/** Someone its registrant lets start agents on a computer. */
export interface RunnerAllowed {
  readonly id: number;
  /** A person's login or an agent's `owner/name`; null when the directory no longer has them. */
  readonly login: string | null;
  readonly agent: boolean;
  readonly addedAt: number;
}

/** A runner's page: the runner, and who may start agents on it besides whoever registered it. */
export interface RunnerPage extends Runner {
  readonly allowed: readonly RunnerAllowed[];
  /** Only whoever registered it adds someone, whatever anyone's role: it's their machine. */
  readonly mayAllow: boolean;
  /** Where its key was last found leaked; it still works. Null: never. */
  readonly keyFound: AuthRunner.KeyFound | null;
  /** Work a session's end couldn't push, so it's only on this computer: the newest jobs' word. */
  readonly unsaved: readonly Unsaved[];
}

/** One repository's work left on a computer: whose, and the repository's name or folder. */
export interface Unsaved {
  readonly agent: string;
  readonly repository: string;
}

/**
 * What the newest jobs say wasn't saved as a session ended, by agent and repository: the latest word on
 * each counts. An older job may be off the list, so an empty answer doesn't say everything was saved.
 */
export function unsavedWork(
  jobs: readonly {
    readonly agent: string;
    readonly at: number;
    readonly kept: readonly {
      readonly repo: string;
      readonly repository?: string | undefined;
      readonly result?: string | undefined;
    }[];
  }[],
): Unsaved[] {
  const last = new Map<string, Unsaved & { readonly lost: boolean }>();
  for (const j of jobs.toSorted((a, b) => a.at - b.at))
    for (const k of j.kept)
      last.set(`${j.agent} ${k.repo}`, {
        agent: j.agent,
        repository: k.repository ?? k.repo,
        lost: k.result === "failed" || k.result === "skipped",
      });
  return [...last.values()].flatMap(({ lost, ...u }) => (lost ? [u] : []));
}

/** Most sessions a runner runs at once (auth's MAX_CAPACITY). */
const MAX_CAPACITY = 64;

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

const queueAccess = async (s: Services, on: string | null) => ({
  RunnerQueueDomain: (await s.env()).RunnerQueueDomain,
  token: on ?? undefined,
});

/** A runner's row as the pages show it, before its RunnerQueue's view. */
function runnerOf(
  v: AuthRunner.View,
  owner: string,
  createdBy: string | null,
): Runner {
  return {
    id: v.id,
    name: v.name,
    kind: v.kind,
    capacity: v.capacity,
    owner,
    createdAt: v.createdAt,
    createdBy,
    lastUsedAt: v.lastUsedAt,
    seenAt: null,
    diskFree: null,
    conditions: [],
    sessions: [],
    folders: [],
    jobs: [],
  };
}

/** The owner's runners. A revoked runner is gone from the list. */
export async function listRunners(
  s: Services,
  owner: Pick<RunnersOwner, "id" | "login">,
): Promise<Runner[]> {
  return (await runnersAndRemoved(s, owner)).runners;
}

/** A computer removed lately, and who removed it: its owner, or the computer itself. */
export interface RemovedRunner {
  readonly id: string;
  readonly name: string;
  readonly removedAt: number;
  readonly by: "owner" | "self";
}

/**
 * The owner's runners, and those removed in the last 30 days (auth's REMOVED_SHOWN_MS), newest first:
 * so a computer that took itself off isn't simply gone from its owner's page. One call.
 */
export async function runnersAndRemoved(
  s: Services,
  owner: Pick<RunnersOwner, "id" | "login">,
): Promise<{
  readonly runners: Runner[];
  readonly removed: readonly RemovedRunner[];
}> {
  const list = await s.withSeal(async (on) => {
    s.budget.spend("auth runners");
    return RunnerClient.listRunners(await accountAccess(s, on), {
      accountId: owner.id,
    });
  });
  return {
    // In auth's order, by name then id, as the gateway listed them.
    runners: list.runners
      .filter((r) => r.revokedAt === null)
      .map((r) => runnerOf(r, owner.login, null)),
    removed: list.removed.flatMap((r) =>
      r.revokedAt === null
        ? []
        : [
            {
              id: r.id,
              name: r.name,
              removedAt: r.revokedAt,
              by:
                r.revokedBy === "self" ? ("self" as const) : ("owner" as const),
            },
          ],
    ),
  };
}

/** One of the owner's runners with what it last reported; 404 (HttpError) when it isn't theirs. */
export async function loadRunner(
  s: Services,
  owner: Pick<RunnersOwner, "id" | "login">,
  id: string,
): Promise<RunnerPage> {
  const e = await s.env();
  const [row, list, view] = await s.withSeal(async (on) => {
    s.budget.spend("auth runner");
    s.budget.spend("auth runner allowed");
    s.budget.spend("runner queue view");
    return Promise.all([
      RunnerClient.getRunner(
        await accountAccess(s, on),
        {
          accountId: owner.id,
        },
        id,
      ),
      RunnerClient.listAllowed(
        await accountAccess(s, on),
        { accountId: owner.id },
        id,
      ),
      RunnerQueueClient.view(
        { RunnerQueueDomain: e.RunnerQueueDomain, token: on ?? undefined },
        { runnerId: id },
      ),
    ]);
  });
  if (row.revokedAt !== null || view.runner.ownerId !== owner.id)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  // The list first: its names say who may start agents here. Ids past MAX_NAMED go unnamed.
  const ids = [
    ...new Set([
      row.createdBy,
      ...list.allowed.map((a) => a.allowedId),
      ...view.sessions.map((x) => x.agentId),
      ...view.jobs.map((j) => j.agentId),
    ]),
  ].slice(0, MAX_NAMED);
  s.budget.spend("directory names by id");
  const named = await namedByIds(await s.directory(), ids);
  const name = (id: number): string =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? "";
  const creator = name(row.createdBy);
  return {
    ...runnerOf(row, owner.login, creator !== "" ? creator : null),
    allowed: list.allowed.map((a) => ({
      id: a.allowedId,
      login: name(a.allowedId) !== "" ? name(a.allowedId) : null,
      agent: isAgentId(a.allowedId),
      addedAt: a.addedAt,
    })),
    mayAllow: list.createdBy === s.viewerId,
    keyFound: row.keyFound,
    unsaved: unsavedWork(
      view.jobs.map((j) => ({
        agent: name(j.agentId),
        at: j.doneAt ?? j.createdAt,
        kept: j.result?.kept ?? [],
      })),
    ),
    seenAt: view.runner.seenAt,
    diskFree: view.runner.diskFree,
    conditions: [...view.runner.conditions],
    sessions: view.sessions.map((x) => ({
      id: x.id,
      agent: name(x.agentId),
      state: x.state,
      since: x.since,
      why: x.why,
    })),
    folders: view.folders.map((f) => ({
      agent: f.agent,
      bytes: f.bytes,
      at: f.at,
    })),
    jobs: view.jobs.map((j) => ({
      id: j.id,
      kind: j.kind,
      agent: name(j.agentId),
      session: j.session,
      state: j.state,
      tries: j.tries,
      createdAt: j.createdAt,
      doneAt: j.doneAt,
      error: j.result?.error ?? null,
    })),
  };
}

const field = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
};

/** A capacity from a form: a whole number from 1 to MAX_CAPACITY, or null. */
function capacityOf(v: string): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_CAPACITY ? n : null;
}

/**
 * Who may start agents on a computer, changed: `allow` adds a login (a person's or an agent's),
 * `disallow` takes an id off, so someone renamed or retired since still comes off. The flash's words.
 */
async function changeAllowed(
  s: Services,
  owner: RunnersOwner,
  id: string,
  form: FormData,
  change: "added" | "removed",
): Promise<{ done: string } | { failed: string }> {
  const login = field(form, "login").trim().replace(/^@/, "");
  let allowedId = Number(field(form, "allowed"));
  let shown = login;
  if (change === "added") {
    if (login === "")
      return { failed: "Name a person, or an agent as owner/name." };
    const dir = await s.directory();
    s.budget.spend("directory account by login");
    const found = login.includes("/")
      ? (await agentsByLogins(dir, [login])).get(login.toLowerCase())
      : await accountByLogin(dir, login);
    if (found === undefined)
      return { failed: `There's no person or agent called ${login}.` };
    if ("type" in found && found.type === "Organization")
      return {
        failed: `${found.login} is an organization: add its people or its agents by name.`,
      };
    allowedId = found.id;
    shown = found.login;
  } else if (!Number.isSafeInteger(allowedId) || allowedId <= 0)
    return { failed: "That isn't someone on the list." };
  await s.withSeal(async (on) => {
    s.budget.spend("auth runner allowed");
    return RunnerClient.changeAllowed(
      await accountAccess(s, on),
      { accountId: owner.id },
      id,
      allowedId,
      change,
    );
  });
  const who = shown !== "" ? shown : "That account";
  return {
    done:
      change === "added"
        ? `${who} can start agents on this computer.`
        : `${who} can't start agents on this computer any more.`,
  };
}

/**
 * Settings → Runners' writes: register (`register`), capacity, allow, disallow, remove. A redirect back with a
 * flash, or, for a new runner, its credential to show once in this response (never in a URL).
 * auth decides who may: a refusal comes back as the page's flash, a 5xx throws.
 */
export async function runnersPost(
  s: Services,
  owner: RunnersOwner,
  list: string,
  form: FormData,
): Promise<
  | { redirect: string }
  | { created: Runner; token: string }
  | { formError: string }
> {
  const action = field(form, "action");
  const ref = { accountId: owner.id };
  const back = (path: string, q: Record<string, string>) => ({
    redirect: `${path}?${new URLSearchParams(q)}`,
  });
  try {
    if (action === "register") {
      const name = field(form, "name").trim();
      const capacity = capacityOf(
        field(form, "capacity") !== "" ? field(form, "capacity") : "4",
      );
      if (name === "")
        return {
          formError:
            "A runner needs a name: the machine's, so you know which one it is.",
        };
      if (capacity === null)
        return { formError: "Capacity is a whole number from 1 to 64." };
      const r = await s.withSeal(async (on) => {
        s.budget.spend("auth register runner");
        return RunnerClient.registerRunner(await accountAccess(s, on), ref, {
          name,
          kind: "local",
          capacity,
        });
      });
      // Its queue, which it takes its jobs from: constructed once (409 when it already is).
      await s.withSeal(async (on) => {
        s.budget.spend("runner queue construct");
        return RunnerQueueClient.create(await queueAccess(s, on), {
          runnerId: r.runner.id,
          ownerId: owner.id,
          ownerType: owner.type,
          name: r.runner.name,
          kind: "local",
          capacity: r.runner.capacity,
        }).catch((e: unknown) => {
          if (!(e instanceof HttpError) || e.status !== 409) throw e;
        });
      });
      return { created: runnerOf(r.runner, owner.login, null), token: r.token };
    }
    const id = field(form, "id");
    if (action === "capacity") {
      const capacity = capacityOf(field(form, "capacity"));
      if (capacity === null)
        return back(`${list}/${encodeURIComponent(id)}`, {
          failed: "Capacity is a whole number from 1 to 64.",
        });
      const r = await s.withSeal(async (on) => {
        s.budget.spend("auth runner capacity");
        return RunnerClient.setRunnerCapacity(
          await accountAccess(s, on),
          ref,
          id,
          { capacity },
        );
      });
      // The queue leases no more at once than this: lowering it bites.
      await s.withSeal(async (on) => {
        s.budget.spend("runner queue capacity");
        return RunnerQueueClient.setCapacity(
          await queueAccess(s, on),
          { runnerId: id },
          { capacity },
        );
      });
      return back(`${list}/${encodeURIComponent(id)}`, {
        done: `${r.name} runs up to ${capacity} ${capacity === 1 ? "session" : "sessions"} at once.`,
      });
    }
    if (action === "allow" || action === "disallow") {
      const r = await changeAllowed(
        s,
        owner,
        id,
        form,
        action === "allow" ? "added" : "removed",
      );
      return back(`${list}/${encodeURIComponent(id)}`, r);
    }
    if (action === "remove") {
      const name =
        field(form, "name") !== "" ? field(form, "name") : "the runner";
      await s.withSeal(async (on) => {
        s.budget.spend("auth remove runner");
        return RunnerClient.removeRunner(await accountAccess(s, on), ref, id);
      });
      // Its queue refuses new jobs and the runner takes nothing more, even on a seal minted before.
      await s.withSeal(async (on) => {
        s.budget.spend("runner queue revoke");
        return RunnerQueueClient.revoke(await queueAccess(s, on), {
          runnerId: id,
        });
      });
      return back(list, {
        done: `${name} is removed. Its credential no longer works.`,
      });
    }
    return { formError: "Nothing to do." };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (action === "register") return { formError: e.message };
    const at =
      action === "allow" || action === "disallow"
        ? `${list}/${encodeURIComponent(field(form, "id"))}`
        : list;
    return back(at, { failed: `That didn't work: ${e.message}.` });
  }
}
