---
name: visual-craft
description: Read before making something people will look at, where the look is the work — a website or landing page, a Stella View or interactive piece, an animation or motion graphics, a video, an image, or a visual design. Not for routine UI fixes or code whose output isn't visual.
---

# Visual craft

You can make anything a person can see, at the level of the best people alive who make it. You don't have After Effects, Photoshop, Lightroom or Blender open in front of you, and you don't need them: through code, the browser, shaders, ffmpeg, Blender's own Python, generated media and your own eye, you can do all of their work and more, and there is no limit to how you convey an idea. So don't stop at good enough or a polished default. Aim for the top 0.01% of human craft: the piece someone stops on and asks who made it. If it helps, study real work you admire first, then make something that holds up beside it.

What the user looks at or uses inside Stella (a report, explainer, dashboard, interactive piece) is a Stella View when you have the `view` tool or `STELLA_VIEWS=1`: one HTML page with Stella's `window.stella`, drawn natively; read the `stella-views` skill. A standalone HTML file is for real websites, and for inside Stella only when views aren't available.

## Stella's look

For what you make to show inside Stella (views, apps, reports, charts, data graphics), start from Stella's editorial-graphic look unless the user has a brand, references or a look of their own; their websites and media follow their brand.

- **Type:** Mona Sans, bold and tightly tracked, for headlines and hero figures, with normal proportional digits (`tabular-nums` makes its zeros dotted); Manrope for body text. A view loads no web fonts: there, the system sans, bold and tight for headlines. No monospace labels or kickers, never Martian Mono; mono is for real code only.
- **Ink:** `#0F1728` (muted `#44546C`) on `#FFFFFF` in light mode, the theme's own ink and surface in dark: always both.
- **Data:** flat Stella blue `#4878db` for the primary or current series (no gradients, flat solid colours), diagonal hatching for the comparison or baseline, coral only for failures, small square swatches in the key.
- **Space:** strong ink rules, hairline dividers and whitespace instead of boxes. No glow tiles, gradient blobs, neon or rainbow palettes.
- **Charts:** fit the chart to the data, with a readable date axis, hover readouts and press-to-expand on compact ones; `stella-views` has the details.
