// The provenance aspect's wire types: what `POST /provenance/sessions` answers. A refusal is an
// answer, sent 200 like the code aspect's, so the commits it names reach the front that shapes it.

/** A session attached, by API, to every commit named. */
type Attached = {
  readonly ok: true;
  readonly session: string;
  readonly via: "api";
  readonly commits: readonly string[];
};

/** Nothing attached: `commits` are the ones that refused (unknown, not the caller's, or set). */
type AttachRefused = {
  readonly ok: false;
  readonly status: 403 | 422;
  readonly type: "forbidden" | "validation";
  readonly message: string;
  readonly commits: readonly string[];
};

type AttachAnswer = Attached | AttachRefused;

export type { AttachAnswer, AttachRefused, Attached };
