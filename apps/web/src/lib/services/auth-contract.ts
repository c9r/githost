// auth's contract as web uses it: its wire types, and `verifiable`, which reads which Account a
// credential names from its text alone.

export type * as Account from "@githost/auth/account";
export type * as Credential from "@githost/auth/credential";
export type * as Rate from "@githost/auth/ratelimit";
export type * as AuthRoutes from "@githost/auth/routes";
export type * as AuthService from "@githost/auth/service";
export { verifiable } from "@githost/auth/credential";
export { objectName as accountObjectName } from "@githost/auth/account";
