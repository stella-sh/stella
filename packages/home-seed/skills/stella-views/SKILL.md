---
name: stella-views
description: Build a Stella View or App, a live mini-app or document (report, plan, dashboard, tracker, calculator, small tool, game, explainer, an app the user keeps) written as one HTML document that Stella draws natively and keeps for the user on every device. Use for anything the user opens or keeps inside Stella when you have the `view` tool or `STELLA_VIEWS=1` is set in your shell; without either, make an HTML page instead. Something that is part of one answer (a value to try, a list to tick off for this trip, a chart of these numbers) is drawn in that reply in a ```view block instead.
---

# Stella Views

A view is one complete HTML document: HTML, CSS and inline JavaScript, with a 2D `<canvas>` for charts and drawings. On desktop Stella draws it natively with its own engine (no browser); phones and the web chat show it in the platform WebView. The page gets `window.stella` before its own scripts run: values that sync to the user's devices, the view's data, the theme, and calls into Stella (send to the chat, ask the model, files, folders, microphone, sound).

A view the `view` tool makes is the user's to keep on every device: an app (`kind: "app"`, a tool they come back to and use: a tracker, calculator, planner, game) in Apps, and anything to read or look at (a report, comparison, benchmark, chart, explainer, one-pager; the default `kind: "view"`) in Views. It keeps a version history they can undo, and they can share it as a link (visitors get their own copy of its saved values; `stella.ask` works only inside Stella). An app the user asks for, for their phone or every device, is a view.

## Make one

Call `view` with a `slug`, a `title` and the whole document as `source` (starting with `<!doctype html>`), plus `data` for `stella.data` if the page shows data you have. It checks the page, saves it and keeps it in Apps or Views by its `kind` (left out on later calls, the view keeps its list). A page with problems isn't saved: the call fails with each one (`await tools.view(...)` throws in `code`), so fix the source and call again.

- **Look at the picture.** Each create or edit returns a picture of the first screen as the user sees it: the side panel, about 480 px wide and up to 800 tall, in their theme. Fix what's off (cut-off text, overflow, an empty chart, an error) before you call it done. When the engine can't draw the page itself, the result says it "opens in the slower WebView" and why: change what it names, so the page stays native. Never build your own preview or screenshot Stella's window.
- **Change part of it** with `edits` instead of `source`: `[{ oldString, newString }]`, each `oldString` copied exactly from the current source with enough around it to match once (or `replaceAll: true`), applied in order, all or none. For a view you didn't just write (a task's, another device's, the cloud's), `view({ slug, read: true })` returns its newest source and changes nothing. To rewrite it, send the whole new document. Open copies reload to it with their saved values.
- **Change only its data** with `view({ slug, data })` and no source: every open copy on every device gets the new `stella.data` live, code and saved values unchanged. Stella, a task, a scheduled task or a watch can do it, so a schedule keeps a dashboard current.
- **Showing it:** Stella's own views show live as a card under her reply. A task's view stays out of the chat: name it in your report by its slug and Stella shows it. The view is the deliverable: no HTML file or Markdown copy beside it.

Without the tool (`STELLA_VIEWS=1` only), the view reaches only this computer: write the document to `~/.stella/outputs/views/<slug>.view.tsx` (the file keeps that name; its content is the HTML), in one step (write `<file>.tmp`, then `mv`), check it with `bun "$STELLA_APP_DIR/packages/views/scripts/check.ts" <file>`, which prints its problems, then the path of a picture of it when Stella is open (Read it), and name it in your report by slug and path. Data goes in `<slug>.data.json` beside it.

## A complete App

```html
<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { --ink: #0f1728; --muted: #44546c; --page: #ffffff; --blue: #4878db; }
  .stella-dark { --ink: #eef1f6; --muted: #98a3b5; --page: #0c0e13; --blue: #6f9cf3; }
  body { margin: 0; background: var(--page); color: var(--ink); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 640px; margin: 0 auto; padding: 20px 20px calc(24px + var(--stella-inset-bottom, 0px)); }
  h1 { font-size: 26px; line-height: 1.1; font-weight: 800; letter-spacing: -0.02em; margin: 0 0 14px; padding-bottom: 10px; border-bottom: 1.5px solid var(--ink); }
  .hero { font-size: 48px; line-height: 1; font-weight: 800; letter-spacing: -0.03em; }
  .muted { color: var(--muted); }
  canvas { display: block; width: 100%; height: 140px; margin: 18px 0; }
  button { font: inherit; font-weight: 600; padding: 9px 14px; margin-right: 8px; border-radius: 8px; border-width: 1px; border-style: solid; border-color: var(--ink); background: var(--page); color: var(--ink); }
  button.primary { background: var(--blue); border-color: var(--blue); color: #fff; }
</style>
</head>
<body>
<main>
  <h1>Water</h1>
  <div class="hero" id="today">0</div>
  <div class="muted">glasses today, goal 8</div>
  <canvas id="week"></canvas>
  <button class="primary" id="add">Add a glass</button>
  <button id="share">Send my week to the chat</button>
</main>
<script>
  var DAY = 86400000;
  var key = function (t) { var d = new Date(t); return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate(); };
  var log = stella.storage.get("log") || {};
  function week() {
    var out = [];
    for (var i = 6; i >= 0; i--) { var t = Date.now() - i * DAY; out.push({ label: new Date(t).toLocaleDateString(undefined, { weekday: "short" }), v: log[key(t)] || 0 }); }
    return out;
  }
  function draw() {
    var c = document.getElementById("week"), w = c.clientWidth, h = c.clientHeight, dpr = window.devicePixelRatio || 1;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    var g = c.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    var dark = stella.theme.dark, ink = dark ? "#eef1f6" : "#0f1728", muted = dark ? "#98a3b5" : "#44546c", blue = dark ? "#6f9cf3" : "#4878db";
    var days = week(), max = 8, plot = h - 22, step = w / days.length, goal = plot - plot * Math.min(1, 8 / max);
    days.forEach(function (d, i) {
      var bh = plot * Math.min(1, d.v / max);
      g.fillStyle = blue; g.fillRect(i * step + 6, plot - bh, step - 12, bh);
      g.fillStyle = muted; g.font = "11px system-ui, sans-serif"; g.textAlign = "center";
      g.fillText(d.label, i * step + step / 2, h - 6);
    });
    g.strokeStyle = ink; g.lineWidth = 1; g.beginPath(); g.moveTo(0, plot + 0.5); g.lineTo(w, plot + 0.5); g.stroke();
    g.setLineDash([3, 3]); g.beginPath(); g.moveTo(0, goal + 0.5); g.lineTo(w, goal + 0.5); g.stroke(); g.setLineDash([]);
  }
  function render() { document.getElementById("today").textContent = log[key(Date.now())] || 0; draw(); }
  document.getElementById("add").addEventListener("click", function () {
    log[key(Date.now())] = (log[key(Date.now())] || 0) + 1;
    stella.storage.set("log", log); stella.haptic("light"); render();
  });
  document.getElementById("share").addEventListener("click", function () {
    stella.send("My water this week: " + week().map(function (d) { return d.label + " " + d.v; }).join(", "));
  });
  stella.storage.onChange(function (k, v) { if (k === "log") { log = v || {}; render(); } });
  stella.onTheme(draw);
  new ResizeObserver(draw).observe(document.getElementById("week"));
  render();
</script>
</body>
</html>
```

## `window.stella`

- **Saved values:** `stella.storage.get(key)` (synchronous, ready when your script runs), `.set(key, value)`, `.remove(key)`, `.keys()`, `.all()`, `.clear()`; JSON values. They belong to the view (per chat and slug, so the same slug keeps them), survive restarts and edits, and sync to the user's devices; `.onChange((key, value) => …)` (or the `stella:storage` window event) fires when another device changes one. Never store bytes or `dataUrl`s in them.
- **Data:** `stella.data` is the view's data (the tool's `data`, `null` until it has some), live; `stella.onData(fn)` (or `stella:data`) fires when it changes.
- **Theme:** `stella.theme` is `{ dark, accent, platform }`, `stella.onTheme(fn)` fires on a change, plus `stella.platform` and `stella.kind`. The root element has class `stella-dark` or `stella-light` and the CSS variables `--stella-accent` and `--stella-inset-top/right/bottom/left`; `prefers-color-scheme` follows Stella's mode on desktop. Phones put controls over the bottom of the page: pad it with `calc(16px + var(--stella-inset-bottom, 0px))`.
- **Calls** (each returns a Promise):
  - `stella.fetch(url, init)` reaches any public http(s) URL with no CORS limits and resolves `{ ok, status, headers, text(), json() }`. On a shared link visitors fetch from their own browser, so only CORS-enabled sites work there.
  - `stella.ask(prompt, { system, images, schema, onStream })` asks Stella's model and resolves its reply text. `schema` makes it resolve checked JSON instead: a shape such as `{ merchant: "string", total: "number", date: "string?", category: ["food", "travel", "other"] }` (`"?"` optional, a list of strings is a choice) or a JSON Schema. `images` (up to 6) takes picked files, their `dataUrl`, a `keepFile` src or https URLs. `onStream(text, delta, partial)` gets the reply as it's written.
  - From a click or key handler only (within 10 s of a real press; they reject otherwise): `stella.send(text)` posts a message into the view's chat, marked as from the view, one per press; `openUrl(url)`; `share(content)`; `location()` (`{ latitude, longitude, accuracy }` or null; ask from a "Use my location" button); `clipboard.readText()`; `pickFolder()`; `record(...)`. `clipboard.writeText(text)` works within a minute of a press. `notify(title, { body })` works once the user has pressed something in the view (a timer they started can notify when it ends).
  - `stella.haptic(kind)` and `stella.sound(name)` never throw. Sounds are made on the device: `"chime"`, `"bell"`, `"click"`, `"tap"`, `"tick"`, `"pop"`, `"success"`, `"complete"`, `"notify"`, `"error"`, `"warning"`, `"alarm"`, `"start"`, `"stop"`, a note (`"A4"`, `440`), `{ note, duration, wave, volume, to }`, or an array of those as a tune.
  - Files: `pickFile({ accept, imageSize })` resolves one file or null, `pickFiles(...)` an array (up to 30); `accept` takes `"images"`, MIME types or extensions. A file has `name`, `type`, `size`, `text` (text files up to 4 MB), and for images `width`, `height` and `dataUrl` (show it in an `<img>`); `await file.bytes()` / `base64()` read it whole. `saveFile(name, content)` exports text, JSON, a data: URL, bytes or a picked file. `keepFile(file, { imageSize })` keeps it in the user's Drive and resolves `{ src }` to store (for `ask`, `transcribe` and `removeFile(src)`).
  - Folders (desktop): `pickFolder()` resolves a folder or null, and `folders()` gives back the ones the App already has after a restart (check it on open before asking again). A folder has `list(path?, { recursive, max, hidden })`, `stat`, `exists`, `readText`, `readBytes`, `file(path, { imageSize })`, `writeText`, `writeBytes`, `mkdir`, `move`/`rename(from, to, { overwrite })`, `copy`, `remove` (to the Trash). Paths are relative to the folder; `..` and absolute paths are refused.
  - Microphone: `record({ onLevel, onState, maxSeconds })` resolves a recorder with `pause()`, `resume()`, `stop()` (resolves the audio: a 16 kHz WAV file with `duration` and `bytes()`), `cancel()`; `onLevel(level 0–1, ms)` comes about 20 times a second for a waveform. `transcribe(audio)` resolves `{ text, segments: [{ start, end, text }] }` from a recording, a picked, folder or kept file, or WAV bytes.
  - `stella.helper()`: see Helper below.

## What a page can use

- Plain inline `<script>` and `<style>`, the DOM, events, `ResizeObserver`, `requestAnimationFrame`, `matchMedia`, `Intl` and `toLocale…String`, a 2D `<canvas>`, `<img>` from https or data: URLs, inline `<svg>`.
- Not available: `<script src>` (no CDNs or libraries: draw charts yourself on a canvas), `type="module"` scripts, iframes, WebSocket, Workers, WebGL, `document.write`. Use `stella.fetch`, `stella.storage`, `stella.sound` and `stella.record` rather than the browser's own fetch, localStorage, Web Audio or `getUserMedia`.
- Not drawn natively yet, so avoid them (they move the page to the WebView or look wrong): `<video>`, `<audio controls>`, canvas `ctx.filter`, `opacity` on inline elements (put it on a block), `::placeholder` colours, SVG `fill="var(--x)"`/`stroke="var(--x)"` attributes (set `fill: var(--x)` in CSS instead), and a `var()` inside a button's `border` shorthand (set `border-color: var(--x)` on its own).
- Canvas: size the backing store by `devicePixelRatio` (as in the example), and redraw on resize (`ResizeObserver`) and on `stella.onTheme`.

## Helper (desktop Apps)

Only for what the page can't do: running a program installed on this computer (ffmpeg, OBS, a CLI) or a long-lived local service. Give `view` a `helper` (`{ language: "python" | "bun", source }`) with `kind: "app"`; Stella runs it on 127.0.0.1 while the App is open. In the page, `const base = await stella.helper()`, then `stella.fetch(base + "/path")` (it adds the helper's token); a picked folder's or file's `path` tells it where. On the user's other devices `stella.helper()` gives an address that reaches this computer while it's on, so talk to it only with text or JSON (pictures inline as base64), and show the message of a rejected call (it says "Needs <computer>" when this computer is off). Saving starts the helper once and refuses one that crashes or doesn't answer HTTP on `PORT`. Change it by calling `view` again with the whole `helper`.

## Existing TSX views

Views made before HTML (a `.view.tsx` source with `export default function`, such as Business Pulse) still open and still save. To change one, use `read: true` and `edits` on its TSX source as it is; rebuild it as HTML only when the user asks for a rebuild. The ```view blocks drawn inside a chat reply are small HTML documents too (sized to their content, at most 96 KB, laid on the reply's bubble, `stella.storage`/`send`/`sound`/`haptic`/`openUrl` only), but they belong to that message, not a view; older replies' blocks in bare JSX with the kit still draw (`view_kit` looks up the kit to change one).

## Design

Design it like a top information designer would for this exact content, in Stella's editorial-graphic look: a well-set page of bold type, ink rules and precise charts.

- **First screen** answers what the user needs to know or decide; detail folds behind a click (`<details>` or a toggle), never the answer or what they must act on.
- **Shapes are drawn:** a trend, split, comparison or sequence is a chart or table, not prose.
- **Narrow-first:** it shows in the side panel (about 420–480 px), on phones (about 390) and up to 960 when expanded. One column, `max-width` around 640 and centred, nothing that needs a wide screen.
- **Type:** the system sans (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`); headlines and hero figures in it bold and tight (`font-weight: 800; letter-spacing: -0.02em`, line-height about 1.1), with a short plain caption under each figure. Hierarchy from size, weight and space. Labels are plain sentence case: no monospace or uppercase kickers. No web fonts.
- **Light and dark:** set ink and page colours as CSS variables with a `.stella-dark` override (as in the example) and pick canvas colours from `stella.theme.dark`. Never a hardcoded white page alone.
- **Structure:** a 1.5 px ink rule under the header and above the key, hairlines between sections, generous whitespace. No cards in cards, tinted boxes, coloured side rails, pills with dots, glows, gradient blobs or rainbow palettes. Colour is for data and the one primary action.
- **Data colours**, flat and solid (no gradients):
  - **Now / primary:** Stella blue, `#4878db` light / `#6f9cf3` dark.
  - **Before / baseline / target:** diagonal hatching in ink with a thin outline; a comparison bar is solid to the value with the hatched remainder running on to the baseline.
  - **Bad** (failed, over budget, negative): coral, `#e5484d` light / `#ff6b61` dark, sparingly.
  - **Keys:** small square swatches (blue, hatched, coral) beside plain labels, in one row under the chart.
- **Pick the chart for the question:** a trend is an area or line with a 7-day average; now vs before is solid bars over hatched prior bars; progress toward a goal is a pacing bar with a threshold tick; a conversion path is a funnel; money in vs out is diverging bars around zero; incidents are coral marks on a timeline; stat tiles carry a sparkline.
- **Every chart:** a readable date axis (`Mon 3`, `Nov 12`; 10–11 px, muted), room to breathe (about 140 px for a main chart, 56 for a mini), a pointer readout of the exact value and date (on `pointermove`, find the index, draw a faint band and the value), gridlines only at zero, half and max as hairlines, and a compact chart with more detail opens larger on press.
- **Hatching on a canvas:**
  ```js
  function hatch(g, x, y, w, h, ink, gap) { gap = gap || 4; g.save(); g.strokeStyle = ink; g.lineWidth = 0.9; g.beginPath(); g.rect(x, y, w, h); g.clip(); g.beginPath(); for (var k = -h; k < w; k += gap) { g.moveTo(x + k, y + h); g.lineTo(x + k + h, y); } g.stroke(); g.restore(); g.save(); g.strokeStyle = ink; g.lineWidth = 0.9; g.strokeRect(x + 0.45, y + 0.45, w - 0.9, h - 0.9); g.restore(); }
  ```
- **Labels:** no subtext that restates its label.
- **Documents:** a report or plan is a view too: headline and answer first, prose in paragraphs, figures in tables and charts, the rest folded.
- **The user's taste wins:** their own brand, references or a look they ask for replace these defaults.