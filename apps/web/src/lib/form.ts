/** A text field of a posted form: its value, or `fallback` when it is absent (or a file upload). */
export function formText(form: FormData, name: string, fallback = ""): string {
  const v = form.get(name);
  return typeof v === "string" ? v : fallback;
}
