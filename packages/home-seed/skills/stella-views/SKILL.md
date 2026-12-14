---
name: stella-views
description: Build a Stella View or App, a live mini-app or document (report, plan, dashboard, tracker, calculator, small tool, game, explainer, an app the user keeps) written as one HTML document that Stella draws natively and keeps for the user on every device. Use for anything the user opens or keeps inside Stella when you have the `view` tool or `STELLA_VIEWS=1` is set in your shell; without either, make an HTML page instead. Something that is part of one answer (a value to try, a list to tick off for this trip, a chart of these numbers) is drawn in that reply in a ```view block instead.
---

# Stella Views

A view is one complete HTML document: HTML, CSS and inline JavaScript, with 2D canvas for charts and drawings or WebGL for 3D. Desktop draws lightweight pages natively and runs WebGL in an accelerated in-app WebView where supported, without launching a browser. The page gets `window.stella` before its own scripts run: values that sync to the user's devices, the view's data, the theme, and calls into Stella (send to the chat, ask the model, files, folders, microphone, sound).

A view the `view` tool makes is the user's to keep on every device: an app (`kind: "app"`, a tool they come back to and use: a tracker, calculator, planner, game) in Apps, and anything to read or look at (a report, comparison, benchmark, chart, explainer, one-pager; the default `kind: "view"`) in Views. It keeps a version history they can undo, and they can share it as a link (visitors get their own copy of its saved values; `stella.ask` works only inside Stella). An app the user asks for, for their phone or every device, is a view.

Use HTML by default. Only when asked for a Rune-native View or App, or editing one starting with `// @stella/rune 1`, read [the Rune guide](RUNE.md) beside this file. Call the same `view` tool with that TSX source instead of HTML. Don't convert existing work between formats unless asked.

## Make one

Call `view` with a `slug`, a `title` and the whole document as `source` (starting with `<!doctype html>`), plus `data` for `stella.data` if the page shows data you have. It checks the page, saves it and keeps it in Apps or Views by its `kind` (left out on later calls, the view keeps its list). A page with problems isn't saved: the call fails with each one (`await tools.view(...)` throws in `code`), so fix the source and call again.

- **Look at the picture.** Each create or edit returns a picture of the first screen as the user sees it: the side panel, about 480 px wide and up to 800 tall, in their theme. Fix what's off (cut-off text, overflow, an empty chart, an error) before you call it done. A WebGL page belongs in the in-app WebView; keep ordinary reports native. Never build your own preview or screenshot Stella's window.
- **Change part of it** with `edits` instead of `source`: `[{ oldString, newString }]`, each `oldString` copied exactly from the current source with enough around it to match once (or `replaceAll: true`), applied in order, all or none. For a view you didn't just write (a task's, another device's, the cloud's), `view({ slug, read: true })` returns its newest source and changes nothing. To rewrite it, send the whole new document. Open copies reload to it with their saved values.
- **Change only its data** with `view({ slug, data })` and no source: every open copy on every device gets the new `stella.data` live, code and saved values unchanged. Stella, a task, a scheduled task or a watch can do it, so a schedule keeps a dashboard current.
- **Remove one** when the user asks to remove or delete a view or App: `view({ slug, remove: true })`. It leaves Apps and Views on every device for the user's Recently deleted (Files), with its data, saved values and helper, where they can restore it or delete it for good; only they delete one for good. It doesn't touch files, folders or media the App worked with. Moving an App to Views (`kind: "view"`) is not removing it.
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
  :root {
    --display: "Mona Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --sans: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --page: #f6f7f9; --surface: #ffffff; --line: #e3e6eb; --ink: #0f1728; --muted: #5d687a;
    --blue: #4878db; --coral: #e5484d;
  }
  .stella-dark {
    --page: #0e1014; --surface: #171a20; --line: #272b34; --ink: #eef1f6; --muted: #98a3b5;
    --blue: #6f9cf3; --coral: #ff6b61;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--page); color: var(--ink); font: 15px/1.5 var(--sans); }
  main { max-width: 1040px; margin: 0 auto; padding: 20px 16px calc(24px + var(--stella-inset-bottom, 0px)); }
  h1 { font: 700 24px/1.15 var(--display); letter-spacing: -0.02em; margin: 0; }
  h2 { font: 600 15px/1.3 var(--display); letter-spacing: -0.01em; margin: 0 0 12px; }
  .sub { color: var(--muted); font-size: 14px; margin: 2px 0 16px; }
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 10px; }
  .layout { display: grid; grid-template-columns: 1fr; gap: 10px; }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; }
  .label { color: var(--muted); font-size: 13px; }
  .value { font: 700 28px/1.1 var(--display); letter-spacing: -0.02em; margin-top: 4px; }
  .value.bad { color: var(--coral); }
  canvas { display: block; width: 100%; height: 150px; }
  .row { display: flex; justify-content: space-between; align-items: baseline; padding: 8px 0; border-top: 1px solid var(--line); font-variant-numeric: tabular-nums; }
  .row:first-child { border-top: none; }
  .empty { color: var(--muted); font-size: 14px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
  button { font: 600 14px/1 var(--sans); padding: 10px 14px; border-radius: 8px; border-width: 1px; border-style: solid; border-color: var(--line); background: var(--surface); color: var(--ink); }
  button.primary { background: var(--blue); border-color: var(--blue); color: #fff; }
  @media (min-width: 760px) {
    main { padding: 28px 28px calc(32px + var(--stella-inset-bottom, 0px)); }
    h1 { font-size: 28px; }
    .layout { grid-template-columns: 2fr 1fr; }
    canvas { height: 220px; }
  }
</style>
</head>
<body>
<main>
  <h1>Water</h1>
  <div class="sub">Goal: 8 glasses a day</div>
  <div class="stats">
    <div class="card"><div class="label">Today</div><div class="value" id="today">0</div></div>
    <div class="card"><div class="label">Average</div><div class="value" id="avg">0</div></div>
    <div class="card"><div class="label">Days on goal</div><div class="value" id="streak">0</div></div>
  </div>
  <div class="layout">
    <section class="card">
      <h2>Last 7 days</h2>
      <canvas id="week"></canvas>
      <div class="actions">
        <button class="primary" id="add">Add a glass</button>
        <button id="share">Send my week to the chat</button>
      </div>
    </section>
    <section class="card">
      <h2>Today</h2>
      <div id="list"></div>
    </section>
  </div>
</main>
<script>
  var DAY = 86400000, GOAL = 8;
  var key = function (t) { var d = new Date(t); return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate(); };
  var log = stella.storage.get("log") || {};
  var count = function (t) { return (log[key(t)] || []).length; };
  function week() {
    var out = [];
    for (var i = 6; i >= 0; i--) { var t = Date.now() - i * DAY; out.push({ label: new Date(t).toLocaleDateString(undefined, { weekday: "short" }), v: count(t) }); }
    return out;
  }
  function draw() {
    var c = document.getElementById("week"), w = c.clientWidth, h = c.clientHeight, dpr = window.devicePixelRatio || 1;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    var g = c.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    var dark = stella.theme.dark, line = dark ? "#272b34" : "#e3e6eb", muted = dark ? "#98a3b5" : "#5d687a", blue = dark ? "#6f9cf3" : "#4878db";
    var days = week(), max = Math.max(GOAL + 2, Math.max.apply(null, days.map(function (d) { return d.v; }))), plot = h - 22, step = w / days.length;
    var y = function (v) { return Math.round(plot - plot * v / max) + 0.5; };
    g.strokeStyle = line; g.lineWidth = 1;
    g.beginPath(); g.moveTo(0, y(0)); g.lineTo(w, y(0)); g.stroke();
    g.setLineDash([3, 3]); g.beginPath(); g.moveTo(0, y(GOAL)); g.lineTo(w, y(GOAL)); g.stroke(); g.setLineDash([]);
    g.font = "11px system-ui, sans-serif"; g.textAlign = "center";
    days.forEach(function (d, i) {
      var bw = Math.min(28, step * 0.55), x = i * step + (step - bw) / 2, bh = plot * d.v / max;
      if (bh > 0) { g.fillStyle = blue; g.beginPath(); g.roundRect(x, plot - bh, bw, bh, [4, 4, 0, 0]); g.fill(); }
      g.fillStyle = muted; g.fillText(d.label, i * step + step / 2, h - 6);
    });
    g.textAlign = "right"; g.fillText("Goal " + GOAL, w - 2, y(GOAL) - 4);
  }
  function render() {
    var days = week(), today = log[key(Date.now())] || [];
    document.getElementById("today").textContent = today.length;
    document.getElementById("avg").textContent = (days.reduce(function (s, d) { return s + d.v; }, 0) / 7).toFixed(1);
    document.getElementById("streak").textContent = days.filter(function (d) { return d.v >= GOAL; }).length;
    var list = document.getElementById("list");
    list.innerHTML = today.length ? "" : '<div class="empty">Nothing yet today.</div>';
    today.slice().reverse().forEach(function (t, i) {
      var row = document.createElement("div"); row.className = "row";
      row.innerHTML = "<span>Glass " + (today.length - i) + '</span><span class="label">' + new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) + "</span>";
      list.appendChild(row);
    });
    draw();
  }
  document.getElementById("add").addEventListener("click", function () {
    var k = key(Date.now()); log[k] = (log[k] || []).concat(Date.now());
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
- **Play private Drive audio inline:** use `const track = stella.audio("stella://drive/Music/Track%201.mp3")` in a saved HTML View or App. From a button press `await track.play()`; `track.pause()`, `track.paused`, `track.currentTime = seconds` (also before play), `track.duration` (seconds, initially NaN), `track.addEventListener("timeupdate", draw)` and play, pause, loadedmetadata, ended, error events. Draw your own controls. One playing track per page; no autoplay, helper, import, signed URL or other computer needed. Only the owner's own Views and Apps can play; not shared or saved-from-share pages. Use MP3 for all platforms.
- **Drive files:** a link `<a href="stella://drive/<path>">` opens that file of the user's Drive in Stella's file preview when pressed (`stella.openDrive(path)` does the same from a click handler), and `<img src="stella://drive/<path>">` draws a Drive picture (png, jpg, gif, webp, svg), also when a script adds it later. Write the path inside Drive with each part URL-encoded (`stella://drive/Marketing/Spring%20launch/cover.jpg`); no `..`, `.` or empty parts. They work only in the user's own Stella: on a shared link Drive links do nothing and Drive pictures don't load. Never put Drive files into the page or its data as base64.

## What a page can use

- Plain inline `<script>` and `<style>`, the DOM, events, `ResizeObserver`, `requestAnimationFrame`, `matchMedia`, `Intl` and `toLocale…String`, a 2D `<canvas>`, `<img>` from https or data: URLs or the user's Drive (`stella://drive/<path>`), inline `<svg>`.
- Not available: `<script src>` (no CDN scripts; bundle dependencies inline), `type="module"` scripts, iframes, WebSocket, Workers, `document.write`. Use `stella.fetch`, `stella.storage`, `stella.sound` and `stella.record` rather than the browser's own fetch, localStorage, Web Audio or `getUserMedia`.
- Not drawn natively yet, so avoid them (they move the page to the WebView or look wrong): `<video>`, `<audio controls>`, canvas `ctx.filter`, `opacity` on inline elements (put it on a block), `::placeholder` colours, SVG `fill="var(--x)"`/`stroke="var(--x)"` attributes (set `fill: var(--x)` in CSS instead), and a `var()` inside a button's `border` shorthand (set `border-color: var(--x)` on its own).
- Canvas: size the backing store by `devicePixelRatio` (as in the example), and redraw on resize (`ResizeObserver`) and on `stella.onTheme`.

## 3D and games

- Use `canvas.getContext("webgl2")` or inline Three.js (bundle to one classic script with Bun or esbuild). Show a useful message if context creation fails. Cap resolution, use modest texture and shadow maps, pause animation and sound when hidden. Never launch Chrome or add a helper for graphics.
- Keep synced source under 256 KiB. For a larger, self-contained desktop game, save a single offline HTML file in Drive (up to 48 MiB, inline scripts/styles and embedded assets). Compute the SHA-256 of those exact bytes. Pass `kind: "app"` and a small HTML cover as `source`, starting exactly with `<!doctype html><html data-stella-bundle="sha256:HEX stella://drive/Games/Game.html">` (replace HEX with the 64 hex digits and use the real, URL-encoded Drive path). The cover is the preview; include a title, artwork and “Open in Stella desktop”. Re-pin after any change. Don't use this for a shared or phone game.
- Only the owner's live desktop tab runs that pinned file. It has an opaque origin and **no** `window.stella`, storage, network resources, helpers or file access. Use embedded media and Web Audio after a press. The cover and a regular inline WebGL View still have the usual Stella API.

## Helper (desktop Apps)

Only for what the page can't do: running a program installed on this computer (ffmpeg, OBS, a CLI) or a long-lived local service. Give `view` a `helper` (`{ language: "python" | "bun", source }`) with `kind: "app"`; Stella runs it on 127.0.0.1 while the App is open. In the page, `const base = await stella.helper()`, then `stella.fetch(base + "/path")` (it adds the helper's token); a picked folder's or file's `path` tells it where. On the user's other devices `stella.helper()` gives an address that reaches this computer while it's on, so talk to it only with text or JSON (pictures inline as base64), and show the message of a rejected call (it says "Needs <computer>" when this computer is off). Saving starts the helper once and refuses one that crashes or doesn't answer HTTP on `PORT`. Change it by calling `view` again with the whole `helper`.

## Existing TSX views

Views made before HTML (a `.view.tsx` source with `export default function`, such as Business Pulse) still open and still save. To change one, use `read: true` and `edits` on its TSX source as it is; rebuild it as HTML only when the user asks for a rebuild. The ```view blocks drawn inside a chat reply are a different thing: bare JSX with the kit (see `view_kit`), not a view.

## Design

Design it like a top product designer would for this exact content, in Stella's own product look: clean, modern UI with a calm page, a few well-made surfaces, crisp type and precise charts.

- **First screen** answers what the user needs to know or decide; detail folds behind a click (`<details>` or a toggle), never the answer or what they must act on.
- **Shapes are drawn:** a trend, split, comparison or sequence is a chart or table, not prose.
- **Responsive, narrow-first:** it opens in the side panel (about 420–480 px), on phones (about 390) and expanded to 960 px and wider. Build the narrow layout first, then let it open up with `@media (min-width: …)`: stat tiles in a row, the main chart beside a side card, a table gaining columns. Centre it with a `max-width` around 1040. Nothing scrolls sideways at 390.
- **Type:** Mona Sans for headings, titles and hero figures, through the stack `"Mona Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`, weight 600–700 and slightly tight (`letter-spacing: -0.02em`, line-height about 1.15). Stella provides Mona Sans to the page on desktop (no `@font-face` or web font needed); elsewhere the stack falls back cleanly to the system sans. Body text in the system sans (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`), 14–15 px. Numbers in body text, tables, lists, counters and readouts get `font-variant-numeric: tabular-nums` so they line up and don't jump; Mona Sans hero figures keep its normal digits (its tabular ones are monospaced with a dotted zero). Hierarchy from size, weight and space; labels are plain sentence case, with no monospace or uppercase kickers.
- **Light and dark surfaces:** set page, surface, line (hairline border), ink and muted colours as CSS variables on `:root` with a `.stella-dark` override (as in the example), and pick canvas colours from `stella.theme.dark`. Never a hardcoded white page alone.
- **Surfaces and space:** a clean page with subtle elevated cards: a step off the page colour, a 1 px hairline border, 10–12 px radius, 14–16 px inside, 10–16 px between. Cards group what belongs together (stat tiles, a chart with its controls, a side list); one level only, no cards in cards, no heavy shadows. A document can also be plain sections on the page, separated by space and hairlines.
- **Colour:** Stella's five accents, flat and solid: `#00aad8`, `#3493d9`, `#4878db` (Stella blue, `#6f9cf3` in dark), `#7449c5`, `#be57a4`. Stella blue is the main series and the one primary action; the others are further series or categories, in that order. Coral (`#e5484d` light / `#ff6b61` dark) only for errors, failures and negatives. Everything else is neutral ink, muted and line colours. No gradients, glows, blobs, neon or rainbow palettes, no coloured side rails or coloured outlines, and no pills with status dots (a plain small dot beside text is fine).
- **Pick the chart for the question:** a trend is a line or area with a 7-day average; now vs before is accent bars beside muted baseline bars (the line colour); progress toward a goal is a pacing bar with a threshold tick; a conversion path is a funnel; money in vs out is diverging bars around zero (coral for out); incidents are coral marks on a timeline; stat tiles carry a sparkline.
- **Every chart:** a readable date axis (`Mon 3`, `Nov 12`; 10–11 px, muted), room to breathe (about 150 px for a main chart, taller when wide; 56 for a mini), a pointer readout of the exact value and date (on `pointermove`, find the index, draw a faint band and the value), gridlines only at zero, the goal or half and max as hairlines, slightly rounded bar tops (`roundRect`), and a compact chart with more detail opens larger on press. Keys are small square swatches beside plain labels, in one row under the chart.
- **Labels:** no subtext that restates its label.
- **Documents:** a report or plan is a view too: headline and answer first, prose in paragraphs, figures in stat tiles, tables and charts, the rest folded.
- **The user's taste wins:** their own brand, references or a look they ask for replace these defaults.
