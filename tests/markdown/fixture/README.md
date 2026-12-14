# Markdown fixture

Everything a README on GitHub uses, in one page, for judging githost's renderer beside GitHub's
(program repository, projects/platform/notebooks/markdown.md). Images named `IMAGES/…` come from
an outside host (tests/images/service.ts), so they reach the page through the image proxy.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="IMAGES/dark.png">
    <img src="IMAGES/light.png" alt="A swatch: light on a light page, dark on a dark one" width="96" height="96">
  </picture>
</p>

<div align="center">

[![build](IMAGES/dot.png)](https://example.com/ci) [![logo](IMAGES/logo.svg)](https://example.com) ![gone](IMAGES/gone)

</div>

## Contents

- [Alerts](#alerts)
- [Tables](#tables)
- [Code](#code)
- [Math](#math)
- [Links and references](#links-and-references)

## Alerts

> [!NOTE]
> Useful information that readers should know, even when skimming.

> [!TIP]
> Helpful advice for doing things better or more easily.

> [!IMPORTANT]
> Key information readers need to achieve their goal.

> [!WARNING]
> Urgent info that needs immediate attention to avoid problems.

> [!CAUTION]
> Advises about risks or negative outcomes of certain actions.

> An ordinary quote stays a quote.

## Tables

| Left | Center | Right |
|:-----|:------:|------:|
| `git push` | pushes | 1 |
| a longer cell that wraps when the column is narrow | ✓ | 1,024 |

<table>
  <tr>
    <td width="50%" valign="top"><strong>Top</strong>, half the width</td>
    <td width="50%" align="center">Centered<br>in a taller cell<br>of three lines</td>
  </tr>
</table>

## Task lists

- [x] Render alerts
- [ ] Render math
  - [x] Inline
  - [ ] Display

## Code

```rust
/// A greeting.
fn main() {
    let name = "githost";
    println!("hello, {name}: {}", 42);
}
```

```ts
interface Repo { name: string; stars?: number | undefined }
export const top = (rs: Repo[]): Repo | undefined => rs.toSorted((a, b) => (b.stars ?? 0) - (a.stars ?? 0))[0];
```

```sh
git clone https://githost.example/acme/widgets.git && cd widgets
```

```diff
- old line
+ new line
```

    An indented block, as written.

## Math

Inline, $e^{i\pi} + 1 = 0$, and on its own line:

$$
\sum_{k=1}^{n} k = \frac{n(n+1)}{2}
$$

## Details

<details>
<summary>Open me</summary>

Hidden until opened, with **Markdown** inside.

</details>

## Links and references

Bare links: https://example.com/docs/start, www.example.org and help@example.com.
People and work: @octo-agent asked in #1 about commit 1a2b3c4d5e; see acme/widgets#7.

Footnotes work too.[^1]

<kbd>Ctrl</kbd> + <kbd>C</kbd>, H<sub>2</sub>O, x<sup>2</sup>, <ins>inserted</ins>, ~~deleted~~,
<abbr title="Content Security Policy">CSP</abbr>.

<a name="bottom"></a>
[Back to the top](#markdown-fixture)

[^1]: A footnote, with a [link](https://example.com).
