// A comment's reach, as data (issues/reach.ts judges it). A leaf: it imports nothing, so the web's
// types (conversations/model.ts, read by apps/web) take it without the gateway's runtime graph.

export type Choice = "now" | "send";

/** The judged choices, by lowercased login. */
export type Choices = Record<string, Choice>;

/** What a comment's reads say it asked: only `now` (a send is a plain comment). */
export type ReachMark = { agent: string; act: "now" };
