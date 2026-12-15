// Stand-ins for the objects web's clients call: a Response as a client reads it (lib's
// DomainResponse), from the standard one a test builds. Node's Response types `json()` as
// unknown; the runtime's takes the contract's type, which is what the stand-in claims for it.
import type { DomainResponse } from "@githost/lib/domain-fetch";

export function answered(res: Response): DomainResponse {
  return {
    ok: res.ok,
    status: res.status,
    headers: res.headers,
    json: <T>() => res.json() as Promise<T>,
    text: () => res.text(),
  };
}
