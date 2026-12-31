# HTML report

Write one static file at `<tmpdir>/architecture-review-<timestamp>.html`.
Use `$TMPDIR`, falling back to `/tmp`, or `%TEMP%` on Windows.

## Layout

Use Tailwind for spacing and type. Leave room around the diagrams and
use colour sparingly. Load only the two scripts in this scaffold.

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Architecture review for {{repo name}}</title>
    <script src="https://cdn.tailwindcss.com"></script>
    <script type="module">
      import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
      mermaid.initialize({ startOnLoad: true, theme: "neutral" });
    </script>
  </head>
  <body class="bg-stone-50 text-slate-900">
    <main class="max-w-5xl mx-auto px-6 py-12 space-y-12">
      <header>...</header>
      <section id="candidates" class="space-y-10">...</section>
      <section id="top-recommendation">...</section>
    </main>
  </body>
</html>
```

Open with the repository name, date and a compact legend. A solid box
is a module, a dashed line a seam, a red arrow a leak and a thick dark
box a deep module.

Give each candidate an `<article>` with an anchor. Lead with the change
as a short title, such as “Collapse the Order intake pipeline”. Follow
with these elements in order.

- A strength badge in emerald for Strong, amber for Worth exploring or
  slate for Speculative. Tag the dependency category as `in-process`,
  `local-substitutable`, `ports & adapters` or `mock`.
- The files in monospace.
- **Before** and **After** diagrams side by side.
- **Problem** and **Solution**, one sentence each.
- **Wins** in bullets of up to six words each. Name concrete gains such
  as “Test pricing through one interface”.
- An amber callout for any ADR the proposal challenges.

Close with a larger **Top recommendation** card linking to the candidate
and giving the reason in one sentence.

## Draw the change

Mix Mermaid with CSS and inline SVG. Choose the simplest picture that
shows where complexity goes. Keep each pair around 320 pixels high,
with the same labels on both sides.

- Draw dependencies as Mermaid flowcharts and round trips as sequences
  in `<pre class="mermaid">`.
- For a stack of pass-throughs, replace thin horizontal bands with one
  thick band labelled with the responsibility it absorbs.
- For a shallow module, draw rectangles for interface and implementation.
  Show the interface shrinking as decisions move inside.
- For scattered calls, collapse a tree of boxes into one deep module,
  fading the now-private calls inside it.

For example, to show pricing leaking into Order intake, mark the call
that forces the caller to understand pricing.

```html
<pre class="mermaid">
  flowchart LR
    A[Order intake] --> B[Price Order]
    A -. fetch rates .-> C[Rates]
    linkStyle 1 stroke:#dc2626,stroke-width:2px
</pre>
```

In the second drawing, move the call inside the pricing module. Keep
Rates visible so the reader sees who now owns the call.
