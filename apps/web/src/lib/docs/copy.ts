// What a code block's copy button copies (client and tests; no Node imports).

/** The text a copy button puts on the clipboard: shell prompts (`$ `) dropped from each command
 * line, and their output lines with them when a block mixes the two. */
export function copyText(code: string, lang: string | undefined): string {
  const shell =
    lang === undefined ||
    ["sh", "shell", "bash", "zsh", "console", "shell-session"].includes(lang);
  if (!shell) return code;
  const lines = code.split("\n");
  if (!lines.some((l) => /^\s*\$ /.test(l))) return code;
  return lines
    .filter((l) => /^\s*\$ /.test(l))
    .map((l) => l.replace(/^\s*\$ /, ""))
    .join("\n");
}
