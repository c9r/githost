// An address someone else gives that a page or a client may turn into a link. Pure.

/** Whether `value` is a whole http or https address: never `javascript:`, a file, or a path. */
const isWebUrl = (value: string): boolean =>
  /^https?:\/\//i.test(value) && URL.canParse(value);

export { isWebUrl };
