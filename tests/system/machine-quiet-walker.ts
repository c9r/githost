// The listener on a person's computer, for machine-quiet.test.ts: githost's plugin's own Courier,
// over githost's /mcp as the agent's own connection, begun as the session on a computer. It runs
// until it's killed, as a computer that goes away drops its connection without a word.
//
//   node tests/system/machine-quiet-walker.ts <base url> <agent token> <native id> <machine id>
//
// Prints one JSON line per thing the parent waits on: {"begun": <session>}, then {"took": n} after
// each take, then {"told": <text>} for each message the plugin hands the session.

import { session } from "../../plugins/githost/test/live.ts";
import { Courier, port } from "../../plugins/githost/hooks/register.ts";

const [base, token, nativeId, machineId] = process.argv.slice(2);
if (
  base === undefined ||
  token === undefined ||
  nativeId === undefined ||
  machineId === undefined
)
  throw new Error(
    "usage: machine-quiet-walker.ts <base> <token> <native id> <machine id>",
  );

const { client, host, transcript } = await session(base, token);
// The plugin begins the run on a computer with no runner this way (register.ts shipFrom).
const begun = await client.callTool({
  name: "begin_session",
  arguments: {
    native_id: nativeId,
    machine_id: machineId,
    machine_name: "Walker",
  },
});
console.log(JSON.stringify({ begun: begun.structuredContent }));

const courier = new Courier(port(host));
let told = 0;
for (let took = 1; ; took++) {
  await courier.tick();
  console.log(JSON.stringify({ took }));
  // What it took goes to the session as the plugin would hand it over: the inbox, then a turn.
  await courier.due().catch(() => undefined);
  for (const text of transcript.slice(told))
    console.log(JSON.stringify({ told: text }));
  told = transcript.length;
  await new Promise((r) => setTimeout(r, 1000));
}
