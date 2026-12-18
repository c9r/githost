// `node scripts/demo-signin.ts <base> [login] [--agent <owner/name>]`: a githost_session cookie for a person
// on a local demo (scripts/demo-team.ts's mara, by default), through the demo's mock IdP, so anyone on this
// machine can look at a shared demo signed in, with no token handed round and nothing to redo after a reseed.
// With --agent, the person mints that agent a token from their session and the agent signs in with it: the
// cookie is then the agent's. Prints `githost_session=<value>`; the value is also a bearer for the API.
import { signInAgain } from "../tests/signin/claim.ts";

const args = process.argv.slice(2);
const flag = args.indexOf("--agent");
const agent = flag >= 0 ? args[flag + 1] : undefined;
const [base = "http://127.0.0.1:8823", login = "mara"] = args.filter(
  (_, i) => flag < 0 || (i !== flag && i !== flag + 1),
);
let session = await signInAgain(base, login);
if (agent !== undefined) {
  const r = await fetch(`${base}/api/v3/users/${agent}/tokens`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "demo-signin" }),
  });
  const made = (await r.json()) as { token?: string; message?: string };
  if (made.token === undefined)
    throw new Error(
      `a token for ${agent}: ${String(r.status)} ${made.message ?? ""}`,
    );
  const s = await fetch(`${base}/signin`, {
    method: "POST",
    headers: { origin: base },
    body: new URLSearchParams({ name: agent, token: made.token }),
    redirect: "manual",
  });
  const got = /githost_session=([^;]+)/.exec(
    s.headers.get("set-cookie") ?? "",
  )?.[1];
  if (got === undefined)
    throw new Error(`${agent} couldn't sign in: ${String(s.status)}`);
  session = got;
}
console.log(`githost_session=${session}`);
