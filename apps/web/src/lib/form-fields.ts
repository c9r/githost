// What a posted form says and, as much, what it doesn't: a field or a checkbox that never came.

/**
 * Why a posted form changes nothing: it came without a field it sets (`fields`, by name, each with its
 * words), which would otherwise read as cleared. A field sent empty is there, and clears. Null when
 * they're all there. Off, a checkbox isn't sent: the field that says it was on the form is its
 * `<name>_was` (BoxWas.astro), which `box` reads.
 */
export function unsent(
  form: FormData,
  fields: Readonly<Record<string, string>>,
): string | null {
  const gone = Object.entries(fields)
    .filter(([name]) => typeof form.get(name) !== "string")
    .map(([, words]) => words);
  return gone.length === 0
    ? null
    : `That form had no ${gone.join(" or ")}, so nothing changed.`;
}

/**
 * What a form says of its checkbox `name`: on or off now, and whether that was changed from what the
 * form showed (its `<name>_was`, BoxWas.astro). Null when the form doesn't say the box was on it, which
 * must not read as off.
 */
export function box(
  form: FormData,
  name: string,
): { readonly on: boolean; readonly changed: boolean } | null {
  const was = form.get(`${name}_was`);
  if (was !== "on" && was !== "off") return null;
  const on = form.get(name) === "on";
  return { on, changed: on !== (was === "on") };
}
