# githost

## Coding standards

These are guidelines with their reasons, not rules. They describe how githost's code is meant to
read; where a case calls for something else, do that, and say why in the code or the commit. The
checks (tsc, oxlint, oxfmt) catch the mechanical part; the judgment is yours.

### TypeScript, and only TypeScript

Code is TypeScript: application, tests, scripts and tools alike, as plain `.ts` (never `.js`,
`.mjs`, `.cjs`, `.mts` or `.cts`). Node runs `.ts` directly and modules are the default, so a
JavaScript file only gives up the checking everything else gets.

### Types say exactly what can arrive

Be deliberate with types. The aim is one representation for each state, so a type tells the
reader precisely what a value can be, and a check appears only where a value can really be absent.

- **Fix the type, not the call sites.** When a condition needs several guards, the type is usually
  too loose. Make a field that is always present required, default absence once at the boundary,
  or change the interface. Checks scattered through the code to cover a vague type add noise and
  hide what the code means.
- **`?:` is not shorthand for `| undefined`.** Under `exactOptionalPropertyTypes` they are
  different contracts: `x?: T` means the property is absent or a `T`, never present as
  `undefined`; `x?: T | undefined` also accepts an explicit `undefined`, as when an optional value
  is passed along. Generally pair `?:` with `| undefined`. Leave it bare when presence is read with
  `in`, where a property set to `undefined` would wrongly count as present.
- **`undefined` over `null` for scalars.** `null` is an object type (`typeof null === "object"`),
  so `boolean | null` or `number | null` mixes an object into a primitive; `boolean | undefined`
  and `number | undefined` keep absence in the language's own form. For object types either can
  work: choose deliberately and consistently. Generics can go either way too, with a slight bias
  toward `| undefined`. `null` belongs where something outside githost speaks it, such as SQL or
  GitHub's wire formats, converted at that boundary.
- **Don't accept several representations of one state** (both `null` and `undefined`, an empty
  string and `undefined`) without a good reason. Each extra form is another check everywhere and a
  bug wherever someone handles only one.
- **No `any`, and no casts that lie.** `as unknown as T` and `any` switch the checker off exactly
  where it's needed. Type the boundary (a parsed row, a wasm export, a message) once, honestly.
- **No switching a check off.** No `eslint-disable` or `oxlint-disable` comment, and no
  `@ts-ignore`, `@ts-expect-error` or `@ts-nocheck`. Fix what the check names, or take the rule up
  with the program. The gate refuses these and `as unknown as` (scripts/sources.ts), with no list.

### Conditions say what they test

No implicit boolean conversions: write `name !== undefined`, `name !== ""`, `count > 0`,
`flag === true`. An implicit conversion hides the intent (is this testing for absence, for empty,
for zero?) and invites quiet bugs, like a real `0` or `""` read as missing.
