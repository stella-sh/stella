# Rune Apps & Views · v1

For games, 3D and real-time canvas use [GAME.md](GAME.md) instead of this UI entry point.

Write one `.view.tsx`, no imports, no CSS or files. The first line must be exactly `// @stella/rune 1`. CommonJS in the isolated PsychoScript VM, not React. Example:

```tsx
// @stella/rune 1
const ui = require('@rune/ui');
const stella = require('@stella/view');
const rows = ['Walk','Read','Swim'];
module.exports = { render(view) {
  const done = stella.storage.get('done') || [];
  const ink = view.dark ? '#eef1f6' : '#152138', blue = view.dark ? '#6f9cf3' : '#4878db';
  const track = view.dark ? '#272b34' : '#eef2f8';
  return <col w="full" h="full" scrollY fill={view.dark ? '#101217' : '#ffffff'} pad={20} gap={16}>
    <row align="center" gap={10}>
      <text size={26} weight="bold" color={ink}>Today</text>
      <spacer/>
      <text size={15} color={blue} tabular>{done.length} of 3</text>
    </row>
    <row h={8} radius={4} fill={track} w="full" clip>
      <box w={`${done.length/3*100}%`} radius={4} h={8} fill={blue}/>
    </row>
    {rows.map(name => {
      const yes = done.includes(name);
      return <row key={name} w="full" align="center" h={48} gap={12} label={name}
        onPress={() => stella.storage.set('done', yes ? done.filter(x => x !== name) : [...done,name])}>
        <box center w={26} h={26} radius={13} fill={yes ? blue : track}>
          {yes && <icon name="check" color="#ffffff" size={16}/>}
        </box>
        <text size={17} color={ink}>{name}</text>
      </row>;
    })}
  </col>;
}};
```

`render` runs on open, after native handlers and async tasks, and on data, storage, size or theme changes. Keep state in module variables; change it directly in handlers. No hooks. Read saved values in render via `stella.storage.get(key)`; `.set(key,value)`, `.remove(key)` and `.clear()` write optimistically, returning promises. When several people or devices change one value at once, both changes are kept if a list holds objects with a stable `id`, or each item has its own key; whole numbers changed by one add up (start a counter by saving 0), so save a chosen step or page as text. `stella.data`, `stella.theme.dark`, `stella.theme.accent`, `stella.viewport.width/height`. One user action per real press. No window, document or external modules. Return one element; use string and number children only in text. Functions can return JSX, call them directly. Use stable unique string keys for repeated or interactive elements. Compose the page yourself; the API is deliberately small.

**Shortcuts.** `ui.Cards`, `ui.List`, `ui.Split`, `ui.Flow`, `ui.Pie`, `ui.Line`, `ui.Bars`, `ui.Table`, `ui.Choices`, `ui.Slider` and `ui.Checklist` are optional functions built from the same primitives; `ui.Choices` keeps the pressed option marked by itself. `const [n,set] = ui.value("tip",18)` reads a saved value and gives its setter. `view_kit` shows examples. Inline replies need no first line, just consts and JSX: `ui`, `stella` and `view` are already in scope. No network or files in replies.

**Layout.** Root is unpadded. Use `<col w="full" h="full" scrollY>` for a vertical page. Nest `<col>` vertical, `<row>` and `<box>` horizontal (use `<col>` for stacked card contents), `<spacer/>` eats remaining room. `w`/`h` accept point numbers, `"full"`, `"50%"`; omit for natural sizing. Numeric `minW`, `maxW`, `minH`, `maxH`, `grow={1}`; `align="start|center|end|stretch"` across, `justify="start|center|end|between"` along; `center` both. Numeric `gap`, `pad`, `px`, `py`, `pt/pr/pb/pl`, `m`, `mx/my`, `mt/mr/mb/ml`. For equal chart columns give children `w={0} grow={1}` or compute from viewport width. A box with `pin={{left:10,top:4}}` sits absolutely inside its parent. Avoid position hacks: design a fluid layout. Algebraic dimensions, not CSS expressions. Use `stella.viewport.width` to change layout.

**Paint.** Color strings `#rrggbb` or `#rrggbbaa`; always set text and background if you choose a light or dark palette. `fill`, `border` (color), `borderWidth`, `radius`, `opacity` 0–1, `clip`, `gradient={['#4466ff','#58c4e5']} angle={90}`; `shadow="sm"` or `"md"`, `"lg"`. `<glass w="full" pad={12} gap={4} radius={16} blur={18} fill="#ffffff99">...</glass>` is a translucent column for use over color. `<icon name="arrow-up-right" size={18} color="#183653"/>` named Lucide icon in kebab case. Compose with boxes and inline vector paths (example below), not raw SVG/Canvas or CSS. Text: `<text color="#182234" size={18} weight="semibold">{name}</text>` with `weight` regular/medium/semibold/bold, `tracking`, `lineHeight`, `mono`, `tabular`, `truncate`, `noWrap`, `textAlign="start|center|end"`. For inline styling use `<rich>{["Total ", {text: value, bold: true}]}</rich>`. For paragraphs use `<text w="full" ...>` to wrap inside columns. In a row, give long text `minW={0} grow={1}`. Prefer normal weights to fixed lineHeight. Use numeric JS expressions in braces. `ui.text(value,props)`, `ui.col(props,childrenArray)` etc also work.

**Links.** Use `<text href="stella://drive/Trip/Map%20guide.pdf">Open the guide</text>` for files or `<text href="https://example.org/">Visit the site</text>` for web pages. Use a descriptive label, without `onPress`. Drive links stay plain text in shared copies.

**Drive media.** In a saved View or App, put existing files inline: `<image src="stella://drive/Trip/Blue%20lake.jpg" w="full" h={200} fit="contain" alt="Blue lake"/>`, `<video src="stella://drive/Trip/Walk.mp4" w="full" h={210}/>`, `<audio src="stella://drive/Trip/Field.m4a" title="Field notes"/>`. Use a Drive link (encode each path segment) or a local file literal on the authoring computer; the View tool converts it to a private Drive link on save. Never use signed URLs. Image and video take `fit="cover"` or `"contain"` and numeric `radius`; playback has built-in controls. Only the owner's saved copy loads private media, not a shared copy, inline reply or private first picture. Reserve space and keep captions meaningful without media.

**Interaction.** `onPress={() => { ... }}` on a row/col/box with `label="..."`; `hover` and `press` are colors, `pressScale={0.98}`. Real input: `let draft='';` then `<input key="task" w="full" h={44} pad={10} fill="#eef2f8" radius={9} color="#182234" placeholder="Task" value={draft} onInput={e=>{draft=e.value}}/>`. Also `onSubmit={e=>{...}}`. Give inputs unique stable string keys, don't overlap controls. Nothing outside the tag/prop list here is needed. No React events, className, `style`, lowercase HTML tags or `onClick`. A design should show its purpose immediately and give a clear next action. Choose type, space, visual hierarchy and color suited to the content.

**Charts and illustration.** Draw purposeful, distinctive artwork, symbols or chart lines with a sized path surface. Use a zero-origin viewBox (optional; defaults to w,h). Numeric w,h from 1 to 4096. Paths use standard SVG path commands and plain decimal coordinates. Color is #rrggbb or #rrggbbaa. Supply fill or stroke on each path; for a line use stroke only. No SVG document, URL, text, curves from a library or filters. Up to 128 paths, 8192 ASCII characters each, 32768 total. Wrap a vector in a box with `onPress` for interaction; use real text for labels. Give bars `onHover={e=>{if(e.entered) selected=i}}` and `onPress` for an exact readout on desktop and touch. Example (JSX):

```tsx
<vector w={144} h={58} viewBox={[0,0,144,58]} paths={[
  {d:'M2 45 L32 32 L56 38 L83 13 L110 22 L142 4 L142 57 L2 57 Z', fill:'#4878db26'},
  {d:'M2 45 L32 32 L56 38 L83 13 L110 22 L142 4', stroke:'#4878db', strokeWidth:3},
]}/>
```

Live data can change: read stella.data in render, or subscribe once with stella.onData(fn), stella.onTheme(fn), stella.storage.onChange((key,value)=>...). These subscriptions return a function to stop listening. For updates use stella.setTimeout(fn,ms) / stella.clearTimeout(handle), stella.setInterval / stella.clearInterval. The normal stella.fetch, clipboard, share, ask, send, openUrl, pickFile, pickFolder, saveFile, sound and helper calls have the same permission checks; see [the shared call signatures](HTML.md#windowstella) for details (use the required `stella` module, not `window.stella`). Visitors on a public link don't get access to the owner's private storage or Stella actions. Don't depend on the DOM, Drive media, raw paths or browser events.
