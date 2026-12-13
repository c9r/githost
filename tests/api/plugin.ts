// githost's Claude Code plugin against this githost (plugins/githost/test/live.ts): an issue
// assigned to an agent reaches its session as one labeled message through take_delivery, is
// acknowledged, and nothing is left to take. The plugin's own tests run the rest against a stub
// (gate suite `plugin`); this holds the stub's wire to the real one.
import { live } from "../../plugins/githost/test/live.ts";
import type { Helpers } from "./types.ts";

export async function run(t: Helpers): Promise<void> {
  await t.check(
    "plugin: an assigned issue reaches the agent's session once, labeled, through take_delivery",
    async () => {
      await live(t.BASE, t.TOKEN);
    },
  );
}
