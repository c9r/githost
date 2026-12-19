// `node scripts/demo-signin.ts <base> [login] [--agent <owner/name> --seed <seed.json>]`: a githost_session
// cookie for a person on a local demo (scripts/demo-team.ts's mara, by default), through the demo's mock IdP, so
// anyone on this machine can look at a shared demo signed in, with nothing to redo after a reseed.
// With --agent, the cookie is that agent's: it signs in with its own first token, which the seed kept in
// <workdir>/seed.json. (A token made for an agent later is a limited one, and sign-in takes only a full one.)
// Prints `githost_session=<value>`; the value is also a bearer for the API.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { signInAgain } from "../tests/signin/claim.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { agent: { type: "string" }, seed: { type: "string" } },
});
const [base = "http://127.0.0.1:8787", login = "mara"] = positionals;

async function agentSession(agent: string, seed: string): Promise<string> {
  const { agents } = JSON.parse(readFileSync(seed, "utf8")) as {
    agents: Record<string, string>;
  };
  const token = agents[agent];
  if (token === undefined) throw new Error(`${agent} isn't in ${seed}`);
  const r = await fetch(`${base}/signin`, {
    method: "POST",
    headers: { origin: base },
    body: new URLSearchParams({ name: agent, token }),
    redirect: "manual",
  });
  const session = /githost_session=([^;]+)/.exec(
    r.headers.get("set-cookie") ?? "",
  )?.[1];
  if (session === undefined)
    throw new Error(`${agent} couldn't sign in: ${String(r.status)}`);
  return session;
}

if (values.agent !== undefined && values.seed === undefined)
  throw new Error("--agent needs --seed <workdir>/seed.json");
const session =
  values.agent !== undefined && values.seed !== undefined
    ? await agentSession(values.agent, values.seed)
    : await signInAgain(base, login);
console.log(`githost_session=${session}`);
