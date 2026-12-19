// Why an agent's turn failed, in githost's words from a fixed few. Claude Code's own error text is part
// of the session's transcript, which only the agent, its owner and its chain read, and a failed turn's
// why reaches whoever sees the session. githostd says its cause's sentence (cause.rs); a githostd that
// says more (from before it kept the text to itself, on a computer nobody has updated), and a move
// that was queued or on its way with the text in it, is read here for which cause it is. So the
// runner's queue, auth and the Tenant each pass what they're told through here before keeping it.

const REFUSED = "Claude's API refused the turn";
const SPENT =
  "this agent's budget is spent, so the call wasn't made: whoever is above it can raise it";

/** A failed turn's causes as githostd says them (cause.rs `sentence`), said as they are. */
const SENTENCES: ReadonlySet<string> = new Set([
  "Its budget is spent: funding it wakes it, with its memory.",
  "It has no working sign-in for the model.",
  "The model refused its last turn, and would refuse it again.",
]);

/** The causes read here from a turn's own text, said as they are. */
const SAID =
  /^Claude(?:'s usage limit was reached| refused its sign-in| was busy and asked it to wait| was unavailable \(\d{3}\)|'s API refused the turn(?: \(\d{3}\))?)$/;

const TURN = /^(failed: )?its last turn failed: ?/;

/** A wait on the limit that gave up, up to where it once quoted the turn's words in parentheses. */
const GAVE_UP = /^(.*isn't woken again until someone does) \(.*$/s;

/** A failed turn's own text (or a cause already said), as its cause: none of the text is in it. */
function failedCause(text: string): string {
  if (SENTENCES.has(text) || SAID.test(text)) return text;
  // Auth reads these words to wake it once it's funded (session.ts waitsOnBudget).
  if (/budget is spent/i.test(text)) return SPENT;
  if (
    /hit your .*limit|usage limit|limit reached/is.test(text) &&
    !/context limit/i.test(text)
  )
    return "Claude's usage limit was reached";
  const code = /API Error: (\d{3})/.exec(text)?.[1];
  if (code === undefined) return REFUSED;
  const status = Number(code);
  if (status === 401 || status === 403) return "Claude refused its sign-in";
  if (status === 429) return "Claude was busy and asked it to wait";
  return status >= 500
    ? "Claude was unavailable (" + code + ")"
    : REFUSED + " (" + code + ")";
}

/**
 * Why a session moved, with a failed turn's text in it made its cause. Anything else (a stop, a
 * refused wake, a resume) is as it was.
 */
function failedWhy(why: string): string {
  const turn = TURN.exec(why);
  if (turn !== null)
    return (
      (turn[1] ?? "") +
      "its last turn failed: " +
      failedCause(why.slice(turn[0].length).trimStart())
    );
  return why.replace(GAVE_UP, "$1");
}

export { failedCause, failedWhy };
