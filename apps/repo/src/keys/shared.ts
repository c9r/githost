// One question asked for everyone waiting on it. An agent's `npm install` makes hundreds of requests at
// once, and each needs to know whether the agent may still use the key. Asking the Tenant for every one
// would keep it, which answers for everyone's roles there, at nothing else.
//
// What makes it safe: nobody is given the answer to a question asked before they came. One who comes
// while it's being asked waits for the next, which everyone who came meanwhile shares. So a grant cut
// off before a request arrives is always seen by it, as if it had asked alone. Nothing is kept: an
// answer goes to those waiting and no further, and so does an error, which lets none of them through.

interface Waiting<T> {
  /** The next question, for whoever came while one is being asked. */
  next: Promise<T> | undefined;
  asking: Promise<unknown>;
}

class Shared<T> {
  private readonly waiting = new Map<string, Waiting<T>>();

  /** `ask`'s answer, asked after this call: for every caller with the same `key`, which names all of it. */
  get(key: string, ask: () => Promise<T>): Promise<T> {
    const held = this.waiting.get(key);
    if (held === undefined) return this.start(key, ask);
    held.next ??= held.asking.then(() => this.start(key, ask));
    return held.next;
  }

  private start(key: string, ask: () => Promise<T>): Promise<T> {
    const answer = ask();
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
