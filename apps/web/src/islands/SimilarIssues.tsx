// The New issue form's hint: under the title, once it has a few words and typing pauses, up to
// three open issues whose titles are like it ("Possibly the same as:"), each opening in a new tab
// so the form keeps what's been written. It reads GET …/similar?similar=<title> (the page's own), never
// blocks filing, and says nothing when there's nothing like it, or when the read fails. Without
// JavaScript the form files the same; only this hint needs the island.

import { useEffect, useRef, useState } from "react";
import type { SimilarIssue } from "../lib/api";

interface Props {
  /** The title field's id. */
  input: string;
  /** GET <repo>/similar, same origin (the browser's session reads it). */
  endpoint: string;
  /** An issue file's page, by its path: the repository's /issues/ prefix. */
  issueBase: string;
  /** The repository's own name, for an issue in the root project. */
  rootName: string;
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
function similarOf(body: unknown): SimilarIssue[] {
  const list: unknown =
    typeof body === "object" && body !== null && "similar" in body
      ? body.similar
      : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((r: unknown): SimilarIssue[] =>
    typeof r === "object" &&
    r !== null &&
    "path" in r &&
    typeof r.path === "string" &&
    "title" in r &&
    typeof r.title === "string" &&
    "project" in r &&
    typeof r.project === "string"
      ? [{ path: r.path, title: r.title, state: "open", project: r.project }]
      : [],
  );
}

export default function SimilarIssues({
  input,
  endpoint,
  issueBase,
  rootName,
}: Props) {
  const [rows, setRows] = useState<SimilarIssue[]>([]);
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
              <li key={r.path}>
                <a
                  href={`${issueBase}${r.path.split("/").map(encodeURIComponent).join("/")}`}
                  target="_blank"
                  rel="noopener"
                >
                  {r.title}
                </a>
                <span className="small muted">
                  {" "}
                  · Open · {r.project !== "" ? r.project : rootName}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
