// The Worker's bindings for one request, each call through them timed into the page's budget
// (Budget.timed): a Durable Object's or a service's answer, named by its binding and path. The
// page's Server-Timing header then says which calls it waited on (middleware.ts), so a page someone
// finds slow can be read in their own browser's devtools, signed in as them.

import type { Env } from "../../cloudflare";
import type { Budget } from "../budget";

/** The bindings whose calls are timed: Durable Object namespaces, and services called by fetch. */
const NAMESPACES = [
  "AccountDomain",
  "RepoDomain",
  "TenantDomain",
  "InboxDomain",
  "RunnerQueueDomain",
  "ProjectDomain",
  "KeysDomain",
] as const;
const FETCHERS = ["AuthService", "RepoService"] as const;

type Namespace = (typeof NAMESPACES)[number];
type Fetching = (typeof FETCHERS)[number];

const isNamespace = (k: string | symbol): k is Namespace =>
  NAMESPACES.some((n) => n === k);
const isFetching = (k: string | symbol): k is Fetching =>
  FETCHERS.some((n) => n === k);

/** A call's path, without its query (which may carry what a person typed). */
function pathOf(input: unknown): string {
  const url =
    typeof input === "string"
      ? input
      : input instanceof Request
        ? input.url
        : String(input);
  try {
    return new URL(url, "http://x").pathname;
  } catch {
    return "?";
  }
}

interface Fetches {
  fetch(input: never, init?: never): Promise<unknown>;
}

/** `target`'s fetch, timed under `name`; everything else as it is. */
function timedFetch<T extends Fetches>(
  target: T,
  name: string,
  budget: Budget,
): T {
  return new Proxy(target, {
    get(t, key) {
      const v: unknown = Reflect.get(t, key);
      if (key !== "fetch" || typeof v !== "function") return v;
      return async (...args: unknown[]): Promise<unknown> => {
        const asked = Date.now();
        try {
          return (await Reflect.apply(v, t, args)) as unknown;
        } finally {
          budget.timed(`${name} ${pathOf(args[0])}`, Date.now() - asked, asked);
        }
      };
    },
  });
}

/** The bindings timedEnv wraps, as far as it reads them: any of them, and anything else. */
type Timeable = Partial<Pick<Env, Namespace | Fetching>>;

/** `env` with its Durable Objects' and services' calls timed into `budget`. */
export function timedEnv<E extends Timeable>(env: E, budget: Budget): E {
  return new Proxy(env, {
    get(t, key) {
      const v: unknown = Reflect.get(t, key);
      if (isFetching(key)) {
        const f = t[key];
        return f === undefined ? f : timedFetch(f, key, budget);
      }
      if (isNamespace(key)) {
        const ns = t[key];
        return ns === undefined
          ? ns
          : {
              getByName: (name: string) =>
                timedFetch(ns.getByName(name), key, budget),
            };
      }
      return v;
    },
  });
}
