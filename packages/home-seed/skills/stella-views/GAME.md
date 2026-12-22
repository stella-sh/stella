# Rune games and 3D

Use `tools.view` as in [Save and show](SKILL.md#save-and-show), `kind: "app"` for a game. For a scene, simulation or real-time drawing use this same format. This is a **saved** Rune file, not a reply block. No markup, React, CSS or `render` in the game. The player calls `play` once on open. Use plain JS or TypeScript, CommonJS, no runtime imports. Draw a real first frame immediately, including how to start.

## A playable synced source

The first two lines are exact. Tap as the moon crosses the gold gate; each hit speeds it up.

```ts
// @stella/rune 1
// @rune/game
module.exports = { play({ canvas, stella }) {
  const c = canvas.getContext('2d');
  let w, h, r, angle = -1, last, score = 0;
  let best = stella.storage.get('best') || 0;
  function resize() {
    const rect = canvas.getBoundingClientRect(), d = window.devicePixelRatio || 1;
    w = rect.width; h = rect.height; r = Math.min(w,h) * .34;
    canvas.width = Math.round(w*d); canvas.height = Math.round(h*d);
    c.setTransform(d,0,0,d,w*d/2,h*d/2);
  }
  function tap() {
    if (Math.abs(angle) < .3) {
      if (++score > best) stella.storage.set('best', best = score);
      stella.sound('pop');
    } else { score = 0; stella.sound('tick'); }
    angle = -Math.PI;
  }
  function frame(t) {
    const dt = Math.min(.05, (t - (last ?? t)) / 1000); last = t;
    angle += dt * (1.6 + Math.min(5, score * .25));
    if (angle > .3) { angle = -Math.PI; score = 0; }
    c.fillStyle = '#10142b'; c.fillRect(-w/2,-h/2,w,h);
    c.lineWidth = 3; c.strokeStyle = '#344065';
    c.beginPath(); c.arc(0,0,r,0,2*Math.PI); c.stroke();
    c.lineWidth = 12; c.strokeStyle = '#ffbd52';
    c.beginPath(); c.arc(0,0,r,-.3,.3); c.stroke();
    c.fillStyle = '#f8fbff'; c.beginPath();
    c.arc(r*Math.cos(angle),r*Math.sin(angle),10,0,2*Math.PI); c.fill();
    c.textAlign = 'center'; c.font = 'bold 38px sans-serif'; c.fillText(String(score),0,2);
    c.font = '15px sans-serif'; c.fillText('Best ' + best,0,28);
    c.fillText('Tap on gold',0,r+36);
  }
  window.addEventListener('resize',resize);
  canvas.addEventListener('pointerdown',tap);
  window.addEventListener('keydown',e => { if (e.code === 'Space' && !e.repeat) tap(); });
  resize(); frame(0); last = undefined;
  function loop(t) { frame(t); requestAnimationFrame(loop); }
  requestAnimationFrame(loop);
}};
```

- `play({canvas, hud, stella})`: `canvas` fills the viewport in CSS pixels. `hud` is a transparent canvas over it, ignoring pointer input. Size each backing store you use on resize, not per frame. For pointer coordinates subtract the canvas rect's left/top from `clientX/Y`. Handle `pointercancel` and release held keys on blur. Include touch controls, not just keys. With WebGL, `preventDefault()` on `webglcontextlost` and rebuild your GL objects on `webglcontextrestored`, so a graphics driver restart costs a blink, not the run.
- Keyboard: listen on `window`, track held `event.code`s on keydown/up, click to focus. For free look call `canvas.requestPointerLock()` from a click, observe `document.pointerLockElement` and `movementX/Y`, and keep drag controls for unavailable or refused lock. Escape releases it. Check `navigator.getGamepads?.()` for standard controllers (native Mac, platform-dependent elsewhere); keep keyboard/touch controls. Don't assume a controller is connected.
- For fast 2D, reuse paths, buffers and sprites; batch draws, not UI updates. Use one `requestAnimationFrame` loop, a bounded time step and a fixed simulation tick for physics. Pause motion and sound while hidden. Keep score and animations in memory; save progress at checkpoints, not on every frame.
- Synced games receive `globalThis.stella` as `stella`. Use `stella.data`, `stella.onData(fn)`, `stella.storage.get/set` (JSON), `stella.sound('chime')`. Start audio on a real press. Desktop engines with game support run natively; older engines, phones and shared web players use a sandboxed frame. Stick to canvas, window events and self-contained assets.

## WebGL / Three.js

Use `canvas.getContext('webgl2')` directly for compact synced 3D. Show context errors on the HUD. A mat4 needs 16 finite values, column-major. For Z rotation: `function rotZ(a){const c=Math.cos(a),s=Math.sin(a);return [c,s,0,0, -s,c,0,0, 0,0,1,0, 0,0,0,1]}`. A missing entry can hide the whole scene. For Three.js, work in a scratch folder. Start `game.ts` **without** the two marker lines, e.g.:

```ts
import { WebGLRenderer, Scene, PerspectiveCamera, Mesh, TorusKnotGeometry, MeshNormalMaterial } from 'three';
module.exports = { play({canvas}) {
  const renderer = new WebGLRenderer({canvas, antialias:true});
  const scene = new Scene(), camera = new PerspectiveCamera(45,1,.1,100);
  camera.position.z = 6;
  const knot = new Mesh(new TorusKnotGeometry(1,.32,160,24), new MeshNormalMaterial());
  scene.add(knot);
  function resize() {
    const {width:w,height:h} = canvas.getBoundingClientRect();
    renderer.setPixelRatio(window.devicePixelRatio || 1);
    renderer.setSize(w,h,false); camera.aspect = w/Math.max(1,h);
    camera.position.z = 6 / Math.min(1,camera.aspect); camera.updateProjectionMatrix();
  }
  window.addEventListener('resize',resize); resize();
  function draw(t) { knot.rotation.y = t*.0006; renderer.render(scene,camera); requestAnimationFrame(draw); }
  draw(0);
}};
```

```sh
bun add three esbuild
bunx esbuild game.ts --bundle --platform=browser --format=cjs --target=es2019 --minify --outfile=Game.js
wc -c Game.js
```

For a synced game keep the whole source under 256 KiB. Prefer readable source. If the bundle is larger, gzip it (up to 1 MiB unpacked). This works with Three.js on desktop, phone and share links without loading scripts over the network. In the code cell that saves the game:

```js
const js = await import("node:fs").then(fs => fs.readFileSync("Game.js"));
const { gzipSync } = await import("node:zlib");
const source = "// @stella/rune 1\n// @rune/game gzip\n" + gzipSync(js, {level:9}).toString("base64");
if (source.length > 256 * 1024) throw Error("Too large to sync");
await tools.view({slug:"orbit", title:"Orbit", kind:"app", source});
```

Keep the editable project in your workspace; rebuild and repack changes. To recover a packed module, call `gunzipSync(Buffer.from(source.split("\n")[2], "base64")).toString("utf8")` from the same zlib module. For games too large to sync, use the desktop pin only when the game needn't play on phones or share links. Don't silently drop requested features or platforms.

## Larger offline game · owner's desktop only

Bundle everything into one file (no imports, external assets, network, Stella bridge or helpers). Export `module.exports.play` as above. Use Web Audio after input where supported.

For large music, images or models, **don't compile base64 inside JS string literals**. Keep one pinned file, up to 256 MiB. Prepend each asset's raw bytes to the bundled script (from byte zero, no blanks, at most 2,048 of up to 32 MiB each): `// @rune/asset-bytes <type> <byte length>\n<bytes>\n`. `play({canvas, hud, assets, stella})` receives them in order as `{type, size, url, bytes(offset?, length?)}`:

- `url` works in `new Image()` and `new Audio()` (play on a press).
- `await asset.bytes()` gives an `ArrayBuffer`, read off the game's thread; several reads can be open while the game runs. Nothing takes script memory until asked for, so load models and textures as they are needed.

Older games' `// @rune/asset data:…` lines still arrive as strings; they and the script share a 48 MiB limit. To pack before hashing:

```js
// Run with Bun in your scratch folder.
const files = [['intro.mp3', 'audio/mpeg'], ['city.webp', 'image/webp'], ['city.bin', 'application/octet-stream']];
const parts = [];
for (const [name, type] of files) {
  const bytes = await Bun.file(name).bytes();
  parts.push(`// @rune/asset-bytes ${type} ${bytes.length}\n`, bytes, '\n');
}
await Bun.write('Game.js', new Blob([...parts, await Bun.file('game-bundled.js').text()]));
```

`stella.storage` keeps up to 1 MB of JSON for the App on this computer, across closing and new versions of the game: `stella.storage.get('best')` is synchronous from the first line of `play` (`undefined` when unset), `await stella.storage.set('best', {time: 61.2})` saves at once, and `remove(key)` and `clear()` forget. Nothing else of `stella` exists here.

A pinned game may hold 512 MB of vertex and index buffers and 512 MB of textures (a synced one 256 MB each; one buffer at most 64 MB). `WEBGL_multi_draw` is there for every game. In the native player a pinned one also gets `WEBGL_draw_instanced_base_vertex_base_instance`, its multi-draw form, and `EXT_disjoint_timer_query_webgl2` (elapsed time only). Always check `getExtension`: they depend on the computer.

Save in the user's Drive and hash those exact bytes:

```sh
mkdir -p "$STELLA_DRIVE/Games"
cp Game.js "$STELLA_DRIVE/Games/Orbit.js"
bun -e 'console.log(new Bun.CryptoHasher("sha256").update(await Bun.file(process.argv[1]).arrayBuffer()).digest("hex"))' "$STELLA_DRIVE/Games/Orbit.js"
```

Pass a small Rune **cover** as `source` instead. Replace `HEX` with the 64 hex digits and URL-encode each Drive path component. Re-pin after every bundle change. Only the owner's live desktop tab runs the bundle. The preview and other players show the ordinary [Rune UI](RUNE.md) cover; design it with artwork, title and where to play.

```tsx
// @stella/rune 1
// @rune/game sha256:HEX stella://drive/Games/Orbit.js
const ui = require('@rune/ui');
module.exports = { render() {
  return <col w="full" h="full" fill="#10142b" pad={32} gap={12}>
    <text color="#ffbd52" size={36} weight="bold">Orbit</text>
    <text color="#f8fbff">Play in Stella desktop</text>
  </col>;
}};
```