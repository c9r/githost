// The issue-types aspect's contract (GitHub's issue types): an organization's kinds of issue. The
// Tenant keeps them; a repository's issue carries one by id, and the Repo keeps a copy of the list
// to name it (issues/issues-types.ts).

/** GitHub's issue type colors. */
const COLORS = [
  "gray",
  "blue",
  "green",
  "yellow",
  "orange",
  "red",
  "pink",
  "purple",
] as const;
type IssueTypeColor = (typeof COLORS)[number];

/** GitHub's cap on an organization's issue types. */
const MAX_ISSUE_TYPES = 25;
/** The longest name and description, in characters. */
const MAX_NAME = 64;
const MAX_DESCRIPTION = 255;

/** An issue type, as GitHub's issue type object holds it. */
interface IssueTypeVal {
  readonly typeId: number;
  readonly name: string;
  readonly description: string | null;
  readonly color: IssueTypeColor | null;
  readonly isEnabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** POST /issue-types, or PUT /issue-types/:id (GitHub's PUT replaces the whole). */
interface IssueTypeSave {
  readonly name: string;
  readonly isEnabled: boolean;
  readonly description: string | null;
  readonly color: IssueTypeColor | null;
}

/**
 * GitHub's issue type body `{name, is_enabled, description?, color?}` as a save, or what's wrong
 * with it: one reading for the Tenant's contract and api's 422.
 */
function saveOf(
  body: Readonly<Record<string, unknown>>,
): IssueTypeSave | { readonly wrong: string } {
  const { name, is_enabled, description, color } = body;
  if (typeof name !== "string" || name.trim() === "" || name.length > MAX_NAME)
    return {
      wrong: "name is required, at most " + String(MAX_NAME) + " characters",
    };
  if (typeof is_enabled !== "boolean")
    return { wrong: "is_enabled is required, a boolean" };
  if (
    description !== undefined &&
    description !== null &&
    (typeof description !== "string" || description.length > MAX_DESCRIPTION)
  )
    return {
      wrong:
        "description must be text of at most " +
        String(MAX_DESCRIPTION) +
        " characters, or null",
    };
  const colorOf = COLORS.find((c) => c === color);
  if (color !== undefined && color !== null && colorOf === undefined)
    return { wrong: "color must be one of " + COLORS.join(", ") };
  return {
    name: name.trim(),
    isEnabled: is_enabled,
    description: typeof description === "string" ? description : null,
    color: colorOf ?? null,
  };
}

export type {
  IssueTypeColor as Color,
  IssueTypeVal as Val,
  IssueTypeSave as Save,
};
export { COLORS, MAX_ISSUE_TYPES, MAX_NAME, MAX_DESCRIPTION, saveOf };
