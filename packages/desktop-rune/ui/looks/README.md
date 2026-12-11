# Looks

A look is a whole redesign of Stella that ships inside the app. "Change how Stella looks" puts the
first one on at once (no AI call, no sign-in, no restart); the try-on pill steps through the rest;
Keep makes one the user's.

A look is ordinary interface code in its own folder, `ui/looks/<id>/`, whose `index.tsx`
default-exports a `LookDefinition` (`types.ts`). It is listed in `registry.ts` and its module loads
only when it is first tried or worn, so a look nobody wears costs nothing.

**A look frames and arranges; the app supplies the parts.** It never re-implements the composer,
the message list or a menu: it restyles and decorates the real ones, and may add its own scene and
its own docked column. That is what keeps every feature reachable under every look, and what makes
a feature added to Stella next month appear inside every look without anyone touching them.

## What a kept look is

Only its id, in `uiState` (`stella-look`). So:

- **It survives app updates.** The look's code ships with the app and is updated with it. Nothing
  of the user's is patched, so there is nothing to conflict.
- **It coexists with changes Stella's AI makes later.** Those are edits to the interface's code
  (`modify-stella`). An edit to a standard component shows under every look, because looks are
  drawn through that component. An edit that should exist only under one look goes in that look's
  folder. A look that is removed or renamed falls back to Stella's own, silently.
- **A look that fails comes off.** A throw in any part of a look (`LookBoundary`, the `try`s in
  `seams.tsx`) takes the look off and leaves Stella as itself with the user's work intact.

## The pieces of a `LookDefinition`

| Piece | What it is for |
| --- | --- |
| `modes` | The colour modes it draws. One entry holds the app in that mode while worn. |
| `palette` | A `ThemeColors` per mode. It goes through the same derivation as a theme, so every token (`t.c.*`, shadows, gradients) follows. Leave it out to keep the user's theme. |
| `tokens(t)` | Last word over the derived tokens: bubble fills, shadows, gradients. Return `{ ...t, material: { solid: true, contrast: false } }` to turn all Liquid Glass into opaque surfaces (the Reduce Transparency path every surface already has), which is the right base for a look whose surfaces are paper, blocks or panels. |
| `revision` | For a look whose colours change while it is worn (by the hour of the day): a `{ subscribe, get }` pair. `modes`, `palette` and `tokens` are read again whenever `get()` returns a new value, so they can be getters over the look's own state. |
| `fonts` | Font files beside the look (`import face from "./face.ttf"`), and optionally the family that becomes the app's text or mono face. Subset them: a display face with Latin only is 15–40 KB. Text in scripts the face lacks falls back to the system's. |
| `materials` | Restates a standard material (`chrome`, `legible`, `menu`, `dialog`, `composerShell`, `panel`, `previewCard`, `pill`): receives the standard result, returns the same shape. |
| `styler(t)` | Returns a function called with **every element** of the app's tree as plain props (`type`, `props`), which it may change in place: clamp or square `radius`, swap `family`, give presses a spring (`pressMotion`), thicken borders, replace shadows. This is how a look reaches Settings, menus and everything nobody listed. It runs on every prop update: keep it to a few branches, no allocation where avoidable. An element with `noLook` is skipped. |
| `surfaces` | Per slot (`SurfaceSlot` in `types.ts`), a function `(props, { t, variant, as, about }) => { props?, under?, over? }` (`about` is a message bubble's id, its time and `last`, true on the conversation's newest message, a top-bar button's id, the date line's time and wording (`chat.day`), a file pill's kind and name (`file.pill`), or a toast's title and description (`name`, `detail`)): props laid over the standard ones, plus drawing under and over the content (absolute children: a painted ground, corner brackets, tape, a name tag). The box and its content stay the same elements, so nothing the user was doing resets. `content` draws in place of the box's own content, for the `topbar.button` slot only (a look's own glyph and label on each of the top bar's buttons); those children hold no state. No hooks in the function itself; `under`/`over` may be components with hooks. |
| `Backdrop` | The scene behind everything, in place of the theme's gradient. Fills the window. Its own elements can take presses: a press that nothing in front handles reaches them, including behind the chat. |
| `Overlay` | A layer over the app and under dialogs, menus and toasts (drifting petals, scanlines). Make it `inert` except for pieces meant to be pressed. |
| `Dock` | A real column at the window's start edge: the chat makes room for it. |
| `EmptyChat` | Stands in for the empty chat's "Start a conversation". |
| `layout` | Where things live. See below. |

### Layout: giving Stella another shape

A look is not a skin over one skeleton. Where the places, the top bar's controls, the conversation,
the composer and the look's own panels sit should come from the look's world, as long as everything
stays easy to find and use. These are the seams for that; all are optional and compose freely.

| Seam | What it does |
| --- | --- |
| `Dock`, `layout.docks.{end,top,bottom}` | Real columns and bands around the app's content region: the content makes room. They render under the chat's runtime, so their panels can show live work (see `live.ts`). |
| `layout.stage` | Props laid over the content region itself (`#content-area`: the chat with its composer, and the pages that take its place): margins, `maxW`, `selfAlign`, a border or fill, so it sits as a pane inside the composition instead of filling the window. Same element under every look, so nothing in it resets. |
| `layout.chat` | `{ maxW, composerMaxW, composerPadX, align, composer, composerGround, railClearance }`: how wide the messages' column and the composer may grow (800 each by default), and how far the composer's row sits in from the pane's edges when it has room (48 by default). A command line across the foot of a console is `composerMaxW: 4000`; `composerPadX: 24` lines its ends up with the messages' text. `composer: "box"` keeps the composer in its taller shape, the field above its row of controls, instead of a one-line pill. `composerGround` is props for a ground drawn behind the composer and what stacks above it, rising 8 pt over them (`{ fill: "#000" }`), for a look whose messages should scroll out at the composer's edge rather than pass behind it; the newest message then stops above the ground. `align: "start"` holds the column, the composer and what stacks above it to the region's start edge instead of centring them (writing that begins at a page's margin); the look keeps that edge clear, since the column no longer pads itself around the floating rail. `railClearance: false` drops the room the messages keep at the window's start edge for the floating rail, for a centred column in a look that puts nothing there. |
| `layout.viewerFrame` | `{ top, start, end, bottom, bay }`, or a function of the window's size returning it: `top` is where the file viewer and the pages that take the stage may start (the top bar's height by default), `start` and `end` how far a staged one stands in from the window's edges, so it fills the look's main pane and leaves its docks showing. `bottom` ends them that far above the window's bottom edge instead of above the composer; `bay: true` marks the frame as a bay beside the chat, which a floating viewer opens filling edge to edge. All four are measured from the window's edges, also when the look's top or bottom dock shortens the content region. |
| `layout.places(places)` | Draws the places (Files, Apps, Stella, Search…) itself, in any shape and anywhere: a hotbar, index tabs, function keys, an app grid. Each `LookPlace` carries `label`, `icon` (for the kit's `<Icon icon>`), `open`, `active` and `button`, the props to spread on the element that is its button. The app's panels open anchored to that element; `layout.placePanels` says which way (`side`, `align`, `gap`). Replaces the floating rail. Position the result `absolute` or `fixed`. |
| `layout.viewerRect(room)` | Where the viewer first opens when it floats: a rect in window points from the room there is (`viewportWidth`, `viewportHeight`, `topbar`, `floor`), for a look whose conversation is not centred and has open room beside it. The user can still move and resize it. Centred over the composer by default. |
| `layout.rail: "hidden"` | Removes the floating rail without drawing the places elsewhere, for a look whose dock lists them its own way (Studio). With this or `layout.places`, the chat no longer keeps the rail's clearance at its start edge in a narrow window. |
| `layout.topBar(parts)` | Arranges the top bar: by its three built groups (`start`, `center`, `end`) or control by control (`parts.controls`: `notifications`, `schedule`, `update`, `stella`, `models`, `account`, `settings`, `window`). Use one or the other. Every control must still be shown. |
| `layout.topBarFrame` | Where that arranged container sits, in place of the 52 pt strip across the top: e.g. `{ fixed: true, absolute: { left: 0, bottom: 0, right: 0 }, h: 40 }` for a foot bar, or a zero-size frame whose children are `fixed` for controls scattered to the corners. Keep a strip with `windowDrag` somewhere along the top so the window can be moved. |

Live data for a look's own panels is in `live.ts`: `useTasksSummary()`, `useAppRows()`,
`useFileRows()`, `useUpcomingSchedules()`, `useMinute()`. They read the stores the app's own lists
read, and each row carries its `open()`. A panel built from them is a real part of Stella, not
decoration: prefer one real instrument over three invented ones. Outside a dock, wrap what uses the
task hooks in `WithChat` (`chat-reach.tsx`).

The try-on pill sits in the stack above the composer; wherever a look puts the composer, the pill
goes with it and must stay fully visible and pressable.

Hooks for scenes, in `seams.tsx`:

- `useSceneLive()` — false when the window is hidden or unfocused, or the user asked for reduced
  motion. A scene that is not live holds a still frame.
- `useSceneIdle()` — true once the user has left Stella alone for about 15 s. Checked every 2 s (each
  check costs the engine a frame), so call `wakeScene()` from a scene's own press handlers to answer
  a press at once.
- `useSceneTick(fn, { fps, idleFps })` — a clock that runs at `fps` while live, `idleFps` when
  idle (0 holds still) and not at all otherwise. Drive elements through refs
  (`ref.current.set({ x, y, rotate, opacity })`), never React state.
- `useSceneEvery(ms, read)` — a value recomputed every `ms` while live (the hour of the day).
- `useLookText(table)` — the look's own words by locale (`{ en: {...}, fr: {...}, ... }`): English
  complete, all 28 of Stella's locales beside it, in the look's folder.
- `useLook()`, `<Surface slot>`, `lookMaterial()` — the seams themselves, for the standard
  interface.

## Rules a look keeps

1. **Everything still works and is reachable**: send, attachments, tasks, views, files, apps,
   search, schedules, notifications, the AI picker, settings, window controls. If a look hides a
   standard piece, its own piece does the same job by rendering the app's own component.
2. **Readable**: body text at 4.5:1 or better against what is behind it, in every mode it draws,
   over every part of its scene.
3. **Modes**: light and dark where the look has both (`modes`), and it follows the user's switch.
4. **Liquid Glass on or off**: look right with `t.material.solid` false and true
   (`RUNE_REDUCE_TRANSPARENCY=1`). A look that sets `material.solid` itself is the same in both.
5. **Narrow**: the window goes down to about 480 pt wide; nothing overlaps or clips.
6. **Idle-cheap**. Rune draws nothing at rest: an idle chat is 0 frames and 0% CPU, and an
   engine `loop` or an animated `fx` fill redraws at display refresh (240 Hz on some displays).
   So: paint the scene once (`vector` with `cache`, an `svg` document, gradients), move a few
   small things with `useSceneTick` at a low rate, drop to a few frames a second or a still frame
   when `useSceneIdle()`, stop when not `useSceneLive()`, and burst smoothly on interaction. A
   continuous engine `loop` is only for something small, and only while live and not idle.
7. **The try-on pill is not yours.** It stays Stella's own glass under every look (`noLook`).
8. **Original art, drawn in code**: vector paths, SVG documents, gradients, the engine's `fx`
   fills and lighting. No bitmaps of someone else's work, no logos, characters or names from the
   reference; our own names for everything. This is also why a look is kilobytes.
9. **Own folder.** A look's code, art, fonts and words live in `ui/looks/<id>/`. If a look needs
   a seam that does not exist, add it to the standard interface as a general one (a new
   `<Surface slot>`, a new material) with Stella's own look unchanged.
