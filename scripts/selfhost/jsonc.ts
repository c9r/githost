// JSON with comments and trailing commas, as wrangler and githost.config.jsonc are written.
// Strips // and /* */ comments outside strings, then trailing commas, then JSON.parse.

/** Parse JSONC text. Throws with the file name on a syntax error. */
export function parseJsonc<T = unknown>(text: string, name = "input"): T {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      // Copy a string whole, escapes included.
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // Trailing commas: a comma followed only by whitespace before } or ]. Strings are intact above,
  // so do it with the same string-aware walk.
  let clean = "";
  for (let k = 0; k < out.length; k++) {
    const c = out[k];
    if (c === '"') {
      let j = k + 1;
      while (j < out.length && out[j] !== '"') j += out[j] === "\\" ? 2 : 1;
      clean += out.slice(k, j + 1);
      k = j;
    } else if (c === ",") {
      let j = k + 1;
      while (j < out.length && /\s/.test(out.charAt(j))) j++;
      if (out[j] !== "}" && out[j] !== "]") clean += c;
    } else clean += c;
  }
  try {
    return JSON.parse(clean) as T;
  } catch (e) {
    throw new Error(`${name}: ${(e as Error).message}`);
  }
}
