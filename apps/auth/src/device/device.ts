// The device aspect's types (backend-types): what web's /login/device page reads back from auth.

/** A pending grant as the approval page shows it: who asked, from where, and for what. */
export interface DeviceRequest {
  readonly code: string;
  /** What the client calls itself: never verified. */
  readonly says: string;
  readonly clientId: string;
  readonly scope: string;
  readonly requestedAt: number;
  readonly ip: string;
  readonly place: string;
  readonly agent: string;
  readonly expiresAt: number;
  /** What the token will carry, in GitHub's classic names. */
  readonly grants: string;
}
