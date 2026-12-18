// The Keys pages' forms, read and put into words: where a key may go as someone types it, and what's
// wrong beside the field it's about. Pure, so it's tested without a Worker. The key itself is read here
// and goes to repo; it's never in what a form is filled with again (KeyTyped has no place for one).
import { refusedName } from "@githost/lib/key-names";
import * as KeyPlace from "@githost/lib/key-place";
import { formText } from "./form.ts";

/** A field of the forms: what a problem is about. `form`: none of them. */
export type KeyField =
  | "name"
  | "about"
  | "key"
  | "hosts"
  | "header"
  | "requests"
  | "agent"
  | "until"
  | "form";
export type KeyProblems = Partial<Record<KeyField, string>>;

/** In the order the forms have them, so the first with a problem is the one to focus. */
const ORDER: readonly KeyField[] = [
  "name",
  "about",
  "key",
  "hosts",
  "header",
  "requests",
  "agent",
  "until",
  "form",
];
export const firstProblem = (problems: KeyProblems): KeyField | undefined =>
  // What's wrong comes before what only has to be pasted again because of it.
  ORDER.find((f) => problems[f] !== undefined && problems[f] !== PASTE_AGAIN) ??
  (problems.key === undefined ? undefined : "key");

/** Beside the key, when something else kept it from being saved. */
export const PASTE_AGAIN =
  "Paste the key again. githost doesn’t keep one it didn’t save.";
/** When a change to a saved key needs the key: other addresses or headers, fewer included (it's sealed
 * to them), or more requests from someone who didn't save it. */
export const PASTE_FOR_CHANGE = "Paste the key again. This change needs it.";
/** Whether what's said beside the key only asks for it again: nothing typed there was wrong. */
export const onlyAsks = (why: string | undefined): boolean =>
  why === PASTE_AGAIN || why === PASTE_FOR_CHANGE;

/** How the key goes in a request. `held`: as it already does, which the other choices can't say. */
export type KeyHow = "bearer" | "basic" | "header" | "held";

/** What the forms are filled with: everything someone typed but the key. */
export interface KeyTyped {
  readonly name: string;
  readonly about: string;
  readonly hosts: string;
  readonly how: KeyHow;
  readonly header: string;
  /** Any request (true), only the named ones (false), or neither chosen yet (null). */
  readonly any: boolean | null;
  readonly requests: string;
}

export const EMPTY_KEY: KeyTyped = {
  name: "",
  about: "",
  hosts: "",
  how: "bearer",
  header: "",
  any: false,
  requests: "",
};

const MAX_KEY = 8 * 1024;

const howOf = (headers: readonly KeyPlace.Header[]): KeyHow => {
  const [only, second] = headers;
  if (only === undefined || second !== undefined) return "held";
  if (only.how === "bare") return "header";
  return only.header === "authorization" ? only.how : "held";
};

/** A saved place as the change form shows it. */
export function typedOf(place: KeyPlace.Place): KeyTyped {
  const how = howOf(place.headers);
  return {
    ...EMPTY_KEY,
    hosts: place.hosts.join("\n"),
    how,
    header: how === "header" ? (place.headers[0]?.header ?? "") : "",
    any: place.calls === null,
    requests: (place.calls ?? []).map(callText).join("\n"),
  };
}

export const callText = (call: KeyPlace.Call): string =>
  call.method + " " + call.path;

/** How the key goes, in words ("a bearer token", "the X-Api-Key header"), after "Sent as". */
export function headerText(h: KeyPlace.Header): string {
  const name = h.header.replace(/(^|-)[a-z]/g, (x) => x.toUpperCase());
  return h.how === "bearer"
    ? name === "Authorization"
      ? "a bearer token"
      : `a bearer token in ${name}`
    : h.how === "basic"
      ? "a Basic sign-in"
      : `the ${name} header`;
}

const isHow = (v: string): v is KeyHow =>
  v === "bearer" || v === "basic" || v === "header" || v === "held";

const useOf = (use: string): boolean | null =>
  use === "any" ? true : use === "named" ? false : null;

export function readTyped(form: FormData): KeyTyped {
  const how = formText(form, "how", "bearer");
  return {
    name: formText(form, "name").trim(),
    about: formText(form, "about").trim(),
    hosts: formText(form, "hosts").trim(),
    how: isHow(how) ? how : "bearer",
    header: formText(form, "header").trim(),
    any: useOf(formText(form, "use")),
    requests: formText(form, "requests").trim(),
  };
}

const lines = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

/** An address as people paste one: a whole URL stands for its host. A port stays, so it's refused. */
function hostOf(text: string): string {
  const url = /^https:\/\/([^/?#]+)/i.exec(text);
  return (url?.[1] ?? text).toLowerCase();
}

/** Repo's words for a field ("calls: "/a//b" has an empty segment") as a sentence. */
const sentence = (why: string): string => {
  const text = why.replace(/^\w+: /, "");
  return text.charAt(0).toUpperCase() + text.slice(1) + ".";
};

function readRequests(
  text: string,
  held: readonly KeyPlace.Call[],
): { calls: readonly KeyPlace.Call[] } | { problem: string } {
  const calls: KeyPlace.Call[] = [];
  for (const line of lines(text)) {
    const [, verb = "", path = ""] = /^([a-z]+)\s+(\S+)$/i.exec(line) ?? [];
    const method = verb.toUpperCase();
    if (path === "" || !path.startsWith("/"))
      return {
        problem: `“${line}” needs a method and a path, such as GET /v1/deliveries/**.`,
      };
    if (path.includes("?"))
      return { problem: `Leave the ? and what follows it out of “${line}”.` };
    const was = held.find((c) => c.method === method && c.path === path);
    const call = {
      // The record of use says a request by its name; one githost named keeps it.
      name: was?.name ?? `${method} ${path}`.slice(0, 64),
      method,
      path,
    };
    const place = KeyPlace.readPlace({
      hosts: ["example.com"],
      headers: [{ header: "authorization", how: "bearer" }],
      calls: [call],
    });
    if (typeof place === "string") return { problem: sentence(place) };
    calls.push(...(place.calls ?? []));
  }
  return calls.length === 0
    ? { problem: "Say at least one request, or choose any request." }
    : { calls };
}

/** Where the key may go, as typed; or what's wrong, by field. `held`: the place it has now. */
export function readWhere(
  typed: KeyTyped,
  held?: KeyPlace.Place,
): { place: KeyPlace.Place } | { problems: KeyProblems } {
  const problems: KeyProblems = {};
  const hosts = lines(typed.hosts).map(hostOf);
  const bad = hosts.find((h) => KeyPlace.readHost(h) === undefined);
  if (hosts.length === 0)
    problems.hosts = "Say where it may go, such as api.example.com.";
  else if (bad !== undefined)
    problems.hosts = `“${bad}” isn’t a whole public address, such as api.example.com. Leave out any port, path or wildcard.`;
  const headers: readonly KeyPlace.Header[] =
    typed.how === "held" && held !== undefined
      ? held.headers
      : typed.how === "header"
        ? [{ header: typed.header.toLowerCase(), how: "bare" }]
        : [
            {
              header: "authorization",
              how: typed.how === "basic" ? "basic" : "bearer",
            },
          ];
  if (typed.how === "header" && typed.header === "")
    problems.header = "Name the header, such as X-Api-Key.";
  const requests =
    typed.any === null
      ? {
          problem:
            "Choose what it may be used for there: only the requests you name, or any request.",
        }
      : typed.any
        ? { calls: null }
        : readRequests(typed.requests, held?.calls ?? []);
  if ("problem" in requests) problems.requests = requests.problem;
  if ("problem" in requests || Object.keys(problems).length > 0)
    return { problems };
  const place = KeyPlace.readPlace({ hosts, headers, calls: requests.calls });
  if (typeof place !== "string") return { place };
  const field = place.startsWith("headers")
    ? "header"
    : place.startsWith("calls")
      ? "requests"
      : "hosts";
  return {
    problems: {
      [field]:
        field === "header"
          ? `A key can’t go in a header called “${typed.header}”.`
          : sentence(place),
    },
  };
}

/** Whether two places are the same one: repo keeps each in one form, and readPlace gives it. */
export const samePlace = (a: KeyPlace.Place, b: KeyPlace.Place): boolean =>
  JSON.stringify([a.hosts, a.headers.map(headerKey), a.calls?.map(callKey)]) ===
  JSON.stringify([b.hosts, b.headers.map(headerKey), b.calls?.map(callKey)]);
const headerKey = (h: KeyPlace.Header): string => `${h.header} ${h.how}`;
const callKey = (c: KeyPlace.Call): string => `${c.name} ${callText(c)}`;

/** The key as pasted, or what's wrong with it, in words that never repeat it. */
export function readKey(form: FormData): { key: string } | { problem: string } {
  const key = formText(form, "key").trim();
  if (key === "") return { problem: "Paste the key." };
  return key.length <= MAX_KEY && /^[\x21-\x7e]+$/.test(key)
    ? { key }
    : {
        problem:
          "A key goes on one line, with no spaces. One that’s a file or several lines can’t go to an address.",
      };
}

export function nameProblem(name: string): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))
    return name.length > 128
      ? "A name has at most 128 characters."
      : "Use letters, digits and underscores, and don’t start with a digit.";
  if (/^github_/i.test(name)) return "Names that start with GITHUB_ are taken.";
  // The one list repo refuses too (a key's name is a variable in an agent's container).
  const refused = refusedName(name);
  return refused === null
    ? undefined
    : `${refused.charAt(0).toUpperCase()}${refused.slice(1).replace(/'/g, "’")}.`;
}

/** The end of a day someone chose (YYYY-MM-DD, UTC as the pages say dates); null for none chosen. */
export function readUntil(
  day: string,
  now: number,
): { until: number | null } | { problem: string } {
  if (day === "") return { until: null };
  const until = /^\d{4}-\d{2}-\d{2}$/.test(day)
    ? Date.parse(`${day}T23:59:59.999Z`)
    : Number.NaN;
  if (!Number.isFinite(until)) return { problem: "Choose a day." };
  return until <= now ? { problem: "That date has passed." } : { until };
}

/** Where a refusal is told, and what the words need. */
export interface RefusalAt {
  /** The repository's full name. */
  readonly repo: string;
  /** The key's name, as typed or as saved. */
  readonly key: string;
  /** The agent's, when one was being given the key. */
  readonly agent?: string | undefined;
}

/**
 * repo's refusal, beside the field it's about. Its messages never repeat a key, so one with no words
 * here is shown as repo says it.
 */
export function refusal(
  e: {
    readonly type: string | undefined;
    readonly message: string;
  },
  at: RefusalAt,
): KeyProblems {
  const agent = at.agent ?? "This agent";
  switch (e.type) {
    case "key-needed":
      return { key: PASTE_FOR_CHANGE };
    case "name-taken":
      return { name: `There’s already a key called ${at.key}.` };
    case "keys-full":
      return {
        form: `${at.repo} has 100 keys, which is the most it can have. Remove one first.`,
      };
    case "users-full":
      return {
        form: `${at.key} has 100 agents, which is the most it can have. Take it from one first.`,
      };
    case "claude-key":
      return {
        hosts:
          "A key for Claude is a Codespaces secret, ANTHROPIC_API_KEY, rather than one of a repository’s keys.",
      };
    case "own-address":
      return { hosts: "githost doesn’t send keys to itself." };
    case "agent-stopped":
      return { agent: `${agent} is stopped. Start it again first.` };
    case "agent-no-access":
      return {
        agent: `${agent} can’t open ${at.repo}.`,
      };
    case "no-agent":
      return { agent: e.message + "." };
    case "sign-in-needed":
      return {
        form: "This token can’t give or change a key: it wasn’t made by you while signed in. Sign in yourself, or use a token you made while signed in.",
      };
    case "repo-moved":
      return {
        form: `${at.repo} changed hands meanwhile, so nothing was saved.`,
      };
    case "unavailable":
      return {
        form: "This githost isn’t set up to keep keys yet. Whoever runs it can do that.",
      };
    default:
      return { form: e.message + "." };
  }
}
