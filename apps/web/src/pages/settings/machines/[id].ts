import type { APIRoute } from "astro";
import { formText } from "../../../lib/form";
import { answerMachine } from "../../../lib/machines";

/**
 * "Transcripts from <machine>": the person's answer, from Home's Ready for you (one call). Later
 * agents on that machine follow it; what waited there goes up once it's githost.
 */
export const POST: APIRoute = async ({ params, request, locals, redirect }) => {
  const answer = formText(await request.formData(), "answer");
  const id = params.id ?? "";
  if (locals.me === null) return redirect("/", 303);
  if (answer !== "githost" && answer !== "machine") return redirect("/", 303);
  const m = await answerMachine(locals.services, id, answer);
  const done =
    answer === "githost"
      ? `Transcripts from ${m.name} go to githost, readable by you and the chain above each agent. What waited there goes up now.`
      : `Transcripts from ${m.name} stay on it. Session links say “kept on its machine”.`;
  return redirect(`/?${new URLSearchParams({ done })}`, 303);
};
