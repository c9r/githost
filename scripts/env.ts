/** An environment variable, where a script reads it: unset and empty are both undefined. */
export function env(name: string): string | undefined {
  const v = process.env[name];
  return v === "" ? undefined : v;
}
