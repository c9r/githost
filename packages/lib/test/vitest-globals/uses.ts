// What a Worker's workerd test reaches through cloudflare:test, typed through src/vitest-globals.d.ts.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import type { DurableObjectStub } from "@cloudflare/workers-types";

export async function uses(stub: DurableObjectStub): Promise<number> {
  const response = await SELF.fetch("https://example.com/");
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("SELECT 1");
  });
  return response.status + Object.keys(env).length;
}
