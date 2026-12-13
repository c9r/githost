// Asymmetric matchers typed as `unknown`: vitest declares them `any`, which spreads into
// every object literal that holds one. An `unknown` is what `toEqual` and `toMatchObject` take.
import { expect } from "vitest";

export const anyNumber: unknown = expect.any(Number);
export const anyString: unknown = expect.any(String);

export function stringMatching(pattern: RegExp | string): unknown {
  const matcher: unknown = expect.stringMatching(pattern);
  return matcher;
}

export function stringContaining(substring: string): unknown {
  const matcher: unknown = expect.stringContaining(substring);
  return matcher;
}
