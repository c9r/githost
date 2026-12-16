// One question asked for everyone waiting on it. An agent's `npm install` makes hundreds of requests at
// once, and each needs to know whether the agent may still use the key. Asking the Tenant for every one
// would keep it, which answers for everyone's roles there, at nothing else.
//
// What makes it safe: nobody is given the answer to a question asked before they came. One who comes
// while it's being asked waits for the next, which everyone who came meanwhile shares. So a grant cut
// off before a request arrives is always seen by it, as if it had asked alone. Nothing is kept: an
// answer goes to those waiting and no further, and so does an error, which lets none of them through.
//
// A question has a time limit, since everyone who comes after it waits behind it: one call that never
// came back would otherwise hold up all of an agent's requests. Past it those waiting are refused, the
// next question is asked, and an answer that comes after all is given to nobody.
import { HttpError } from "@githost/lib/http-error";

/** Far longer than the Tenant takes, its own question to the agent's home included. */
const QUESTION_MS = 5_000;

/** `answer`, or a refusal once `ms` have passed. */
async function within<T>(answer: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      answer,
      new Promise<never>((_, refuse) => {
        timer = setTimeout(() => {
          refuse(
            new HttpError({
              status: 503,
              type: "unavailable",
              message: "Whether this key may be used took too long to find out",
            }),
          );
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface Waiting<T> {
  /** The next question, for whoever came while one is being asked. */
  next: Promise<T> | undefined;
  asking: Promise<unknown>;
}

class Shared<T> {
  private readonly waiting = new Map<string, Waiting<T>>();
  private readonly limitMs: number;

  constructor(limitMs: number = QUESTION_MS) {
    this.limitMs = limitMs;
  }

  /** `ask`'s answer, asked after this call: for every caller with the same `key`, which names all of it. */
  get(key: string, ask: () => Promise<T>): Promise<T> {
    const held = this.waiting.get(key);
    if (held === undefined) return this.start(key, ask);
    held.next ??= held.asking.then(() => this.start(key, ask));
    return held.next;
  }

  private start(key: string, ask: () => Promise<T>): Promise<T> {
    const answer = within(ask(), this.limitMs);
    const entry: Waiting<T> = {
      next: undefined,
      // Over either way: how it went is for those who asked it.
      asking: answer.then(
        () => undefined,
        () => undefined,
      ),
    };
    this.waiting.set(key, entry);
    void entry.asking.then(() => {
      // With someone waiting, their question takes this place as it starts.
      if (entry.next === undefined && this.waiting.get(key) === entry)
        this.waiting.delete(key);
    });
    return answer;
  }
}

export { Shared };
