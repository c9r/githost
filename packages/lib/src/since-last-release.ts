// A field a Durable Object still on the previous release may not send yet (ARCHITECTURE.md, "Old and
// new code side by side"): read as `absent` at the boundary that receives it, never as an error. For
// a few minutes after every deploy, old and new code answer side by side.

/** `v`, or `absent` when an object on the previous release didn't send it. */
function sinceLastRelease<T>(v: T | undefined, absent: T): T {
  return v === undefined ? absent : v;
}

export { sinceLastRelease };
