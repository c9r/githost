// The New issue form's hint: under the title, once it has a few words and typing pauses, up to
// three open issues and pull requests whose titles are like it ("Possibly the same as:"), each opening in a new tab
// so the form keeps what's been written. It reads GET …/similar?similar=<title> (the page's own), never
// blocks filing, and says nothing when there's nothing like it, or when the read fails. Without
// JavaScript the form files the same; only this hint needs the island.

import { useEffect, useRef, useState } from "react";

interface Alike {
  readonly number: number;
  readonly title: string;
  readonly pull: boolean;
}

interface Props {
  /** The title field's id. */
  input: string;
  /** GET <repo>/similar, same origin (the browser's session reads it). */
  endpoint: string;
  /** The repository's page: an issue is at /issues/<n> under it, a pull request at /pull/<n>. */
  repoBase: string;
}

/** How long typing has to pause before the hint asks. */
const PAUSE_MS = 400;
/** How many are shown. */
const SHOWN = 3;
/** A title says enough to compare once it has two words of three letters or more. */
const enough = (title: string): boolean =>
  title.split(/\s+/).filter((w) => w.replace(/\W/g, "").length >= 3).length >=
  2;

/** The rows of `{similar}` that are what it says, from JSON read as unknown. */
function similarOf(body: unknown): Alike[] {
  const list: unknown =
    typeof body === "object" && body !== null && "similar" in body
      ? body.similar
      : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((r: unknown): Alike[] =>
    typeof r === "object" &&
    r !== null &&
    "number" in r &&
    typeof r.number === "number" &&
    "title" in r &&
    typeof r.title === "string" &&
    "pull" in r &&
    typeof r.pull === "boolean"
      ? [{ number: r.number, title: r.title, pull: r.pull }]
      : [],
  );
}

export default function SimilarIssues({ input, endpoint, repoBase }: Props) {
  const [rows, setRows] = useState<Alike[]>([]);
  const asked = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const field = document.getElementById(input);
    if (!(field instanceof HTMLInputElement)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (title: string) => {
      asked.current?.abort();
      if (!enough(title)) {
        setRows([]);
        return;
      }
      const ctl = new AbortController();
      asked.current = ctl;
      fetch(`${endpoint}?${new URLSearchParams({ similar: title })}`, {
        signal: ctl.signal,
        credentials: "same-origin",
        headers: { accept: "application/json" },
      })
        .then(async (res) => (res.ok ? similarOf(await res.json()) : []))
        .then((found) => {
          if (!ctl.signal.aborted) setRows(found.slice(0, SHOWN));
        })
        .catch(() => {
          // A hint: a failed or cancelled read shows nothing.
        });
    };
    const typed = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => ask(field.value.trim()), PAUSE_MS);
    };
    field.addEventListener("input", typed);
    // A title already there (the form came back with an error) is compared at once.
    if (field.value.trim() !== "") ask(field.value.trim());
    return () => {
      field.removeEventListener("input", typed);
      if (timer !== undefined) clearTimeout(timer);
      asked.current?.abort();
    };
  }, [input, endpoint]);

  return (
    <div className="similar" aria-live="polite">
      {rows.length > 0 && (
        <>
          <p className="similar-h small muted">Possibly the same as:</p>
          <ul className="similar-list">
            {rows.map((r) => (
              <li key={r.number}>
                <a
                  href={`${repoBase}/${r.pull ? "pull" : "issues"}/${String(r.number)}`}
                  target="_blank"
                  rel="noopener"
                >
                  {r.title}
                </a>
                <span className="small muted">
                  {" "}
                  #{r.number} · {r.pull ? "Open pull request" : "Open"}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
