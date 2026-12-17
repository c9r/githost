// What the new-organization form says when auth refuses the name (design-head): plain words, not
// the validator's "login: …" text, since the field's own hint already states the rules.

/** The form's error for a name auth refused with a 422 whose message is `message`. */
export function refusedName(login: string, message: string): string {
  return / is reserved$/.test(message)
    ? `"${login}" is reserved: choose another name.`
    : `"${login}" can't be an organization's name: use letters, digits, ".", "-" and "_", starting with a letter or digit.`;
}
