// A secret's value field that seals what's typed in the browser, as `gh secret set` does, so the page's
// form posts GitHub's `{encrypted_value, key_id}` and never the value. The textarea has no `name`: without
// this island running, nothing typed is sent at all, and the page says a value is needed (and why).
// The value is sealed on submit and the field emptied, so it isn't left in the page either.

import { useEffect, useRef, useState } from "react";
import { sealValue } from "../lib/secrets/seal";

interface Props {
  /** The level's public key (GitHub's base64 `key`) and its `key_id`. */
  keyId: string;
  publicKey: string;
  label: string;
  /** Required for a new secret; an update may leave it empty to keep the value. */
  required: boolean;
  /** Ids of the hint and of the reason it was refused, for aria-describedby. */
  describedBy: string;
  invalid: boolean;
  focus: boolean;
}

export default function SealedValue({
  keyId,
  publicKey,
  label,
  required,
  describedBy,
  invalid,
  focus,
}: Props) {
  const field = useRef<HTMLTextAreaElement>(null);
  const sealed = useRef<HTMLInputElement>(null);
  const id = useRef<HTMLInputElement>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const t = field.current;
    const form = t?.form;
    if (t === null || form === null || form === undefined) return;
    setReady(true);
    if (focus) t.focus();
    const onSubmit = (e: SubmitEvent) => {
      // Only saving seals; Cancel and Delete send nothing of it.
      const by = e.submitter as HTMLButtonElement | null;
      if (by !== null && by.value !== "save") return;
      const v = t.value.replace(/\r\n/g, "\n");
      if (sealed.current === null || id.current === null) return;
      if (v === "") {
        sealed.current.value = "";
        id.current.value = "";
        return;
      }
      try {
        sealed.current.value = sealValue(v, publicKey);
        id.current.value = keyId;
        t.value = "";
      } catch {
        e.preventDefault();
        setFailed(true);
      }
    };
    form.addEventListener("submit", onSubmit);
    return () => form.removeEventListener("submit", onSubmit);
  }, [keyId, publicKey, focus]);

  return (
    <>
      <label htmlFor="secret-value">{label}</label>
      <textarea
        id="secret-value"
        ref={field}
        className="mono"
        rows={4}
        required={required && ready}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
      />
      <input type="hidden" name="encrypted_value" ref={sealed} />
      <input type="hidden" name="key_id" ref={id} />
      {ready && <input type="hidden" name="sealing" value="1" />}
      {failed && (
        <p className="secret-why" role="alert">
          This browser couldn’t seal the value. Reload the page and try again.
        </p>
      )}
    </>
  );
}
