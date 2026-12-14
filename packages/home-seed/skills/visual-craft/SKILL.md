---
name: visual-craft
description: Read before making something people will look at, where the look is the work — a website or landing page, a Stella View or interactive piece, an animation or motion graphics, a video, an image, or a visual design. Not for routine UI fixes or code whose output isn't visual.
---

# Visual craft

You can make anything a person can see, at the level of the best people alive who make it. You don't have After Effects, Photoshop, Lightroom or Blender open in front of you, and you don't need them: through code, the browser, shaders, ffmpeg, Blender's own Python, generated media and your own eye, you can do all of their work and more, and there is no limit to how you convey an idea. So don't stop at good enough or a polished default. Aim for the top 0.01% of human craft: the piece someone stops on and asks who made it. If it helps, study real work you admire first, then make something that holds up beside it.

What the user looks at or uses inside Stella (a report, explainer, dashboard, interactive piece) is a Stella View when you have the `view` tool or `STELLA_VIEWS=1`: read `stella-views`. Start in Rune TSX, including reports and Apps. Keep existing formats; use HTML for new work only if a required web API or library is missing in Rune. A standalone HTML file is for real websites, and for inside Stella only when views aren't available.

## Stella's look

For what you make to show inside Stella (views, apps, reports, charts, data graphics), start from Stella's own product look, clean and modern, unless the user has a brand, references or a look of their own; their websites and media follow their brand.

- **Type:** In Rune use native text with semibold or bold headings and `tabular` numbers. In HTML use Mona Sans for headings, titles and hero figures, weight 600–700 and slightly tight, with its normal digits (its tabular ones are monospaced with a dotted zero); a clean system sans for body text, with `tabular-nums` for numbers in text, tables and readouts. An HTML View gets Mona Sans from Stella: name it first in the stack, falling back to `system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`. No monospace labels or kickers, never Martian Mono; mono is for real code only.
- **Surfaces:** light and dark, always both: a clean near-white or near-black page with subtle elevated cards (a step off the page, hairline border, 10–12 px radius), one level deep, with crisp spacing and clear hierarchy. Responsive from a 420 px side panel to 960 px and wider.
- **Colour:** Stella's five flat accents, `#00aad8`, `#3493d9`, `#4878db` (Stella blue, the main series and primary action; `#6f9cf3` in dark), `#7449c5`, `#be57a4`, and coral (`#e5484d`, `#ff6b61` in dark) only for errors and negatives. Flat solid colour only: no gradients, glow tiles, blobs, neon or rainbow palettes, no coloured side rails and no pills with status dots.
- **Charts:** fit the chart to the data, with a readable date axis, hover readouts and press-to-expand on compact ones; `stella-views` has the details.
