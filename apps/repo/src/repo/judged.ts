// The mark on an Acting (issues.ts) that says can() judged it. Its key is here, apart from acting.ts,
// so the type can be read without the modules that judge. Only acting.ts uses it as a value: anywhere
// else that would be claiming a judgment nobody made.
const judged: unique symbol = Symbol("judged");
interface Judged {
  readonly [judged]: true;
}

export type { Judged };
export { judged };
