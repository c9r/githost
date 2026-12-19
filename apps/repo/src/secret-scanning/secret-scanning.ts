// Push protection's bypasses, as GitHub's secret scanning has them (POST …/secret-scanning/push-protection-bypasses):
// a refused push names a placeholder for each githost token it held, and the pusher alone may take one, with a
// reason, so that token doesn't refuse their pushes here for the next 3 hours.

/** GitHub's reasons for a bypass. */
const REASONS = ["false_positive", "used_in_tests", "will_fix_later"] as const;
type BypassReason = (typeof REASONS)[number];

/** How long a taken bypass lets its token through: GitHub's 3 hours. */
const BYPASS_MS = 3 * 60 * 60 * 1000;
/** How long an untaken placeholder stays: a day, then it's pruned. */
const PLACEHOLDER_MS = 24 * 60 * 60 * 1000;
/** The most taken bypasses one push carries to the engine (leaked.rs MAX_TOKENS). */
const MAX_ALLOWED = 32;
/** The secret type githost's push protection has: its own tokens, as GitHub names a type. */
const TOKEN_TYPE = "githost_token";
const TOKEN_TYPE_NAME = "githost Token";

/** One placeholder: the token it stands for (by hash), whose push found it, where, and its bypass if taken. */
interface BypassVal {
  readonly placeholder: string;
  readonly hash: string;
  readonly pusher: number;
  readonly commit: string | null;
  readonly path: string | null;
  readonly line: number | null;
  readonly createdAt: number;
  readonly reason: BypassReason | null;
  readonly bypassedAt: number | null;
  readonly expireAt: number | null;
}

/** A taken bypass, as GitHub answers it. */
interface BypassTaken {
  readonly reason: BypassReason;
  readonly expire_at: string;
  readonly token_type: string;
}

export type { BypassVal as Val, BypassReason as Reason, BypassTaken as Taken };
export {
  REASONS,
  BYPASS_MS,
  PLACEHOLDER_MS,
  MAX_ALLOWED,
  TOKEN_TYPE,
  TOKEN_TYPE_NAME,
};
