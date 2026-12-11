---
name: stella-views
description: Build a Stella View, a native live mini-app or document (report, plan, dashboard, tracker, calculator, small tool, game, explainer, an app the user keeps) written as one TSX file that Stella draws itself on the user's devices and updates within milliseconds as you edit it. Use for anything the user looks at or uses inside Stella when you have the `view` tool or `STELLA_VIEWS=1` is set in your shell; without either, make an HTML page instead.
---

# Stella Views

A view is one `.view.tsx` file. Stella compiles it on the device, runs it in a small sandboxed VM and draws it with its own native components, so it follows the user's theme, needs no browser or server, and keeps working offline. Saving the file swaps the running view to the new code in a few milliseconds and keeps its state.

Views run on the user's phone, in the web chat and in Stella's native desktop app. A view the `view` tool makes is also the user's to keep on every device: an app (`kind: "app"`, a tool they come back to and use: a tracker, calculator, planner, game) in Apps, and anything to read or look at (a report, comparison, benchmark, chart, explainer, one-pager; the default `kind: "view"`) in Views. Its `useStorage` values sync across devices, it keeps a version history they can undo, and they can share it as a link (visitors get their own copy of its data; `stella.ask` works only inside Stella). An app the user asks for, for their phone or every device, is a view. You can make one when you have the `view` tool (in the cloud and on that desktop) or `STELLA_VIEWS=1` is set in your shell. Without either, build an HTML page.

## Make one

With the `view` tool, call it with a `slug`, a `title` and the whole file as `source` (and `data` for `useData()`). It checks the file (common mistakes, icon names and the compile devices do), saves it, says whether it rendered where Stella draws views, and keeps it in the user's Apps or Views on every device, by its `kind`. Leave `kind` out on later edits and it keeps its list; the user can move a view between Apps and Views themselves. A view that doesn't compile, or fails when it runs, isn't saved: the call fails with each problem and its line (`await tools.view(...)` throws in `code`), so fix the source and call it again. To change part of it, call `view` with the slug and `edits` instead of `source`: `[{ oldString, newString }]`, each `oldString` copied exactly from the current source with enough around it to match once (or `replaceAll: true`). They apply in order, all or none, and the result is checked and run like a whole file. An `oldString` that isn't there, or matches twice, fails the call with where to look. For a view you didn't just write (made by a task, on another device or in the cloud), `view({ slug, read: true })` returns its newest source to copy from; it changes nothing. To rewrite it, send the whole new file. Either way open copies swap to it and keep their state.

**See what you made.** Each create or edit returns a picture of the view's first screen as the user sees it: the side panel, 480 points wide and up to 800 tall, in their theme (a taller view is cropped, and the result says how tall it is). Look at it before you call the view done, and fix what's off (cut-off text, a row that overflows, an empty chart, an error under the view) with `edits`. A view that shows an error when it draws isn't saved, and the picture shows that error as the user would have seen it. Never build your own preview renderer, screenshot Stella's window or read Stella's source to see a view: the picture is what the user sees. In a `code` cell, `await tools.view(...)` brings the picture back with the cell. Where no picture comes back the result says why; a picture costs about 800 tokens at most.

To change only what a view shows (fresh numbers, a new list), call `view({ slug, data })` with no `source`: every open copy on every device swaps to the new `useData()` at once, with its code and `useStorage` values unchanged. It works from Stella, a task, a scheduled task or a watch in the chat that has the view, so a schedule can keep a dashboard current without rewriting it.

Stella's own views show live as a card under her reply. A task's view stays out of the user's chat: name it in your report by its slug, and Stella shows it in the chat (her `view` call with just that slug) when it helps. The view is the deliverable: don't also make an HTML page or Markdown copy of it.

Without the tool (`STELLA_VIEWS=1` only), the view reaches only this computer:

1. Write `~/.stella/outputs/views/<slug>.view.tsx`. For a view made from the user's files, put it beside those files instead. Write the whole file in one step (write to `<file>.tmp`, then `mv`) so an open view never reads half a file.
2. Check it:
   ```bash
   bun "$STELLA_APP_DIR/packages/views/scripts/check.ts" ~/.stella/outputs/views/<slug>.view.tsx
   ```
   This type-checks the file against the view API, checks icon names and compiles it the way devices do. When Stella is open on this computer, it then prints `on screen (rendered in N ms)` or the error it hit while running, and for a view in `~/.stella/outputs/views` the path of a picture of its first screen as the user sees it (480 points wide, their theme): Read it to see the view, and fix every problem it prints or shows. Don't build your own preview. A broken edit never blanks an open view: the last good version stays on screen with the error under it.
3. Name it in your report by its slug and path; Stella shows it in the chat when it helps.

To change a file-only view, edit the file. Small edits are fine, and each save is live.

## The file

```tsx
import { Column, Row, Text, Button, Progress, useStorage } from "@stella/view";

export default function App() {
  const [glasses, setGlasses] = useStorage("glasses", 0);
  return (
    <Column gap={16} padding={20} maxWidth={640}>
      <Text variant="title">Water today</Text>
      <Progress value={glasses / 8} />
      <Row gap={8}>
        <Button variant="primary" icon="plus" onPress={() => setGlasses((n) => n + 1)}>Add a glass</Button>
        <Button variant="ghost" onPress={() => setGlasses((n) => Math.max(0, n - 1))}>Undo</Button>
      </Row>
    </Column>
  );
}
```

- Write React-style TSX with `export default function`, importing from `"@stella/view"`. Build with the kit below, not HTML elements and CSS classes: it is what every device draws natively, so it looks and behaves best. There is no DOM and there are no npm packages. `Intl` and `toLocale…String` format numbers and dates as on the web.
- **Layout:** Column, Row, Grid (`columns`), Stack (layers, the first at the back), Scroll (`horizontal`, `stickToBottom`; give it a height or a bounded parent), Spacer, Divider, Pressable (`onPress`, `onLongPress`, `onHover`, `onDrag`, `hoverBackground`). Boxes take `gap`, `padding` (n, `[vertical, horizontal]` or `[top, right, bottom, left]`; spacing is points or xs, sm, md, lg, xl, 2xl), `align` (start, center, end, stretch, baseline), `justify` (start, center, end, between, around, evenly), `wrap`, `grow`, `width`, `height`, `minWidth`, `maxWidth`, `minHeight`, `maxHeight` (points, `"full"`, `"fit"` or `"50%"`), `background`, `radius` (xs to 2xl, full, none or points), `border`, `shadow` (sm, md, lg) and `animate`.
- **Content:** Text (`variant` display, title, heading, subheading, body, label, caption or mono; `color` (or `tone`), `weight` 400, 500, 600, 700 or normal, medium, semibold, bold, `size` (points, or xs to 2xl for the variant of that size), `lines`, `align` start, center, end (or left, right), `href`; nest Text in Text for bold, coloured or linked runs), Markdown (its children are one string), Image (`src` https, a data: URI, a picked file's `dataUrl` or a `keepFile` src; `fit`, `aspect`; `preload` lists sources it may show next, such as the other side of a before/after or another tab's picture, so switching to them is instant), Icon (`name`, `size` points or xs to 2xl), Code, Video, Audio, Progress (`value` 0–1).
- **Media comes with its controls; add none of your own.** Video (`src`, `aspect`, `fit`, `autoplay`, `loop`, `muted`, `controls`) has play and pause, a timeline to press or drag, time, mute and volume, full screen, a tap on the picture to play or pause, a double tap for full screen, and Space/K, ←/→ (5 s), J/L (10 s), ↑/↓ volume, M, F, Home/End and 0–9 when focused. `autoplay` always starts muted. Set `controls={false}` only for a decorative clip (`autoplay muted loop controls={false}`), which is then a bare picture. Audio (`src`, `title`, `loop`, `muted`) has play, a scrubbable timeline, time, mute and volume, and the same keys bar full screen; it never plays by itself. An Image opens full size on press, except inside a Pressable, below 96 wide or high, or with `zoomable={false}`. There is no PDF or file viewer: link to the file instead.
- **Inputs:** Button (`variant` primary, secondary, ghost or danger; its text as children or `label`; `icon`, `onPress`), TextField (`value`, `onChange`, `onSubmit`, `placeholder`, `label`, `multiline`), Checkbox and Switch (`checked`, `onChange`, `label`), Slider (`value`, `onChange`, `min`, `max`, `step`), Select, Segmented and Tabs (`value`, `onChange`, and `options`, or `tabs` (or `items`) for Tabs, as strings or `{ value, label }`; Tabs draws only the bar, so render the selected panel below it), DatePicker (`value`, `onChange`, `min`, `max`, `label`, `placeholder`; `time` for a day and time, `range` for `{ start, end }`, `inline` for the calendar alone; values are `"2026-03-14"` or `"2026-03-14T09:30"` strings), Disclosure (`title` or `label`), Modal (`open`, `onClose`, `title`).
- **Data:** Table (`columns` of `{ key, title, align (left and right work), format, currency, sortable, width }` with `format` number, currency, percent or date; `rows`, `renderCell`, `onRowPress`, `striped`), List (`items`, `renderItem`, `itemKey`, `dividers`; long lists stay fast; `onReorder={(from, to) => setItems((l) => moveItem(l, from, to))}` lets the user drag rows into order, for todos, queues and kanban columns), Chart (`type` line, area, bar, pie or scatter; `horizontal` bars for long labels or ranked lists; `data`, `x` (or `xKey`), `y` (or `yKey`, `series`) as one field or several, `stacked`, `format`, `currency`, `height`; pointing at it or dragging a finger across shows the exact values; with no rows it draws an empty plot, so say why), Sparkline (`data` as numbers, or rows with `y`; `type` line, area or bar; `color`, `width`, `height`: a small trend for stat cards and table cells), Map (`markers` of `{ id, lat, lng, label, color, icon }`, `route` as points, `selected`, `userLocation`, `onMarkerPress(marker, index)`, `onPress({ lat, lng })`, `height`; pans and zooms, follows light and dark, needs no key; import `MapView` instead in a file that also uses `new Map()`), Canvas (`width`, `height`, `fit`, `draw(g)` with `g.rect`, `circle`, `ellipse`, `line`, `path`, `polyline`, `text`, `image`, `save`, `restore`, `translate`, `rotate`, `scale`, `alpha`; `onPointer`; it redraws only when the view renders, so animate it by setting state in `useFrame` (`const [t, setT] = useState(0); useFrame((dt) => setT((v) => v + dt));`); a ref changed inside `useFrame` never redraws it). `currency` is an ISO code such as `"EUR"`, the user's own currency when left out.
- **Icons:** any Lucide name, such as `droplet`, `calendar`, `trash-2` or `circle-check`. The checker suggests close names for a wrong one.
- **Colours:** `text`, `muted`, `accent`, `danger`, `success`, `warning`, `surface`, `subtle`, `border`, or hex. Prefer the names: they follow light and dark mode.
- **Hooks:**
  - React's: useState, useReducer, useEffect, useMemo, useCallback, useRef, useContext.
  - `memo(Row)` for the rows of a long list that re-renders often (a `useFrame` animation, streaming text): a row whose props are unchanged is skipped, which cuts a 200-row frame's script time about 7×. Pass rows stable values (items from state or `useMemo`, not objects built inline).
  - A moving window over a series (a live chart's last 120 points) computes only the points it shows (`i` from `tick` to `tick + size - 1`), never the whole history and a `slice` of it: that grows with every frame the view runs.
  - `useStorage(key, initial)` keeps a value across restarts and, for a view the tool made, syncs it across the user's devices.
  - `useData()` gives the view's data, live (`null` until it has some). Update it with `view({ slug, data })` and no `source`; it reaches every device. Without the tool, rewrite `<slug>.data.json` beside the view (this computer only).
  - Also useViewport, useTheme, `useFrame((dt) => …)`, `useInterval(fn, ms)` and `useKey("mod+k", fn)`.
- **`stella`:**
  - `fetch(url, init)` (or the global `fetch`) reaches any public http(s) URL on every device, including sites that send no CORS headers (the web chat relays those through Stella). Not on a shared link: visitors fetch from their own browser, so only CORS-enabled sites work there.
  - From a press only (call them in `onPress`, `onSubmit` or a key handler, never on mount or in an effect; they reject otherwise): `clipboard.readText()` and `location()` (within 10 s of the press), `openUrl(url)` and `share(...)` (one per press), `clipboard.writeText` (within a minute of it, so a copy can wait on an `ask`).
  - `notify(title, { body })` works once the user has pressed something in the view (a timer they started can notify when it ends), up to 6 a minute.
  - `pickFile({ accept, imageSize })` resolves one file or null; `pickFiles(...)` an array (up to 30). `accept` takes `"images"`, MIME types or extensions (images open the photo library on phones). A file has `name`, `type`, `size`, `text` (text files up to 4 MB), and for images `width`, `height` and `dataUrl`, a preview whose long edge is `imageSize` (default 1024); `await file.bytes()` / `base64()` read the whole file (up to 16 MB). `<input type="file">` works too.
  - `saveFile(name, content)` exports text, JSON, a data: URL, a `Uint8Array` or a picked file.
  - To keep photos, store `const { src } = await stella.keepFile(file, { imageSize: 1600 })` in `useStorage` and show `<Image src={src} />`: it lives in the user's Drive (not on a shared link); `removeFile(src)` deletes it. Never store `dataUrl`s or bytes in `useStorage`.
  - `sound(name)` plays a tone made on the device, no file: `"chime"`, `"bell"`, `"click"`, `"tap"`, `"tick"`, `"pop"`, `"success"`, `"complete"`, `"notify"`, `"error"`, `"warning"`, `"alarm"`, `"start"`, `"stop"`; a note (`"A4"`, `440`), `{ note, duration, wave, volume, to }`, or an array of those as a tune. Silent with the phone's ringer off and never throws, so call it straight from handlers.
  - `ask(prompt, { system, images, schema, onStream })` asks Stella's model and resolves with its reply text.
    - `schema` makes it resolve with parsed, checked JSON instead (it retries once when the reply doesn't fit, then throws). It takes a shape, e.g. `{ merchant: "string", total: "number", date: "string?", items: [{ name: "string", price: "number" }], category: ["food", "travel", "other"] }`, or a JSON Schema. In a shape, `"?"` marks a field that may be missing, a list of strings is a choice of one, and any other string describes a text field.
    - `images` (up to 6, 5 MB each) lets it see: a picked file (its `dataUrl`; pick with `imageSize: 2048` for small print such as receipts), a `keepFile` `src` (only files views kept; other Drive files are refused), a data: URI or an https URL.
    - `onStream(text, delta, partial)` gets the reply as it is written; with a schema, `partial` is the JSON so far, so a form can fill in live. `await stella.ask(prompt)` alone still returns a string.
  - `location()` resolves where the user is (`{ latitude, longitude, accuracy }`), or null; pass it to a Map's `userLocation`. Ask for it from a "Use my location" button, not as the view opens.
  - `send(text)` posts to the chat, marked as from the view. Only from a press, submit or key handler (one message per press, within 10 s); never on mount or in an effect.
- **This computer and phone, natively (no helper, no server):** these work in any View or App the `view` tool made; reach for them first.
  - `pickFolder()` (from a press) resolves a `Folder`, or null: `list(path?, { recursive, max, hidden })` (entries `{ name, path, kind, size, modified, type }`), `stat`, `exists`, `readText`, `readBytes`, `file(path, { imageSize })` (a picked file: `dataUrl` for <Image>, usable with `ask`, `keepFile`, `transcribe`), `writeText`, `writeBytes` (bytes, a picked file or a recording), `mkdir`, `move`/`rename(from, to, { overwrite })`, `copy`, `remove` (to the Trash; refused in a browser). Paths are relative to the folder ("2024/beach.jpg"); `..` and absolute paths are refused. The App keeps its folders: `await stella.folders()` gives them back after a restart, so check it on open before asking again. Desktop, and Chromium browsers until the page reloads; not on phones yet.
  - `record({ onLevel, onState, maxSeconds })` (from a press) starts the microphone and resolves a recorder: `pause()`, `resume()`, `stop()` resolves the audio (a 16 kHz WAV with `src` for <Audio>, `duration` and `bytes()`), `cancel()`, `done`. `onLevel(level 0–1, ms)` comes ~20 times a second: draw the waveform from it. Keep a recording with `keepFile` or a folder's `writeBytes`; its `src` lasts only while Stella runs.
  - `transcribe(audio)` resolves `{ text, segments: [{ start, end, text }] }` (seconds) through Stella's own dictation, no setup: a recording, a picked or folder file, a kept file or its stored `src` (so saved memos transcribe after a restart), or bytes (WAV; MP3/M4A where the device can convert).
- **A local helper, only for what those can't do:** running a program installed on this computer (ffmpeg, OBS, a CLI) or a long-lived local service. Give the `view` tool a `helper` script with `kind: "app"`; Stella runs it on 127.0.0.1 while the App is open, and the view reaches it with `fetch(await stella.helper() + "/path")` (a picked folder's `path` or a picked file's `path` tells it where). Saving starts the helper once and refuses one that crashes or doesn't answer HTTP on `PORT`, with its output, so fix it and save again. Only the helper the `view` tool saved runs, and only the App beside it reaches it (no other local port): change it by calling `view` again with the whole `helper`; a helper file edited by hand stops running until it's saved that way.
- Every prop and type is in `$STELLA_APP_DIR/packages/views/types/view.d.ts` on a desktop, with worked examples in `$STELLA_APP_DIR/packages/desktop-rune/demo/view-samples/`. Open them only for something this list doesn't cover.

State survives a swap by each hook's name and initial value. Renaming a `useState` variable, or changing its initial value, starts that one fresh; everything else carries over. `useStorage` values belong to the view: one the `view` tool made keeps them per chat and slug (each chat has its own folder of views), so calling it again with the same slug keeps them; a file-only view keeps them by its path, so renaming it starts them over.

## Design

Design it like a top information designer would for this exact content:

- **First screen:** it answers what the user needs to know or decide.
- **Shapes are drawn:** anything with a shape (a trend, split, comparison or sequence) is a Chart, Canvas or Table, not prose.
- **Narrow-first:** views show in the chat, in a side panel about 400–500 points wide, and on phones. Use one column with `maxWidth` around 640, and nothing that needs a wide screen.
- **Restrained look:** hierarchy comes from Text variants and spacing. Use one accent, and build structure from type and space rather than boxes and borders.
- **Labels:** no subtext that restates its label.
- **Documents:** a report or plan is a view too: headline and answer first in Text, prose in Markdown, figures in Table and Chart, the rest folded into Disclosure or Tabs.
