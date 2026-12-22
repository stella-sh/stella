// Native Rune game boot. Both backing stores stay lazy until the game asks for a context.
// Keep standard sizing/event targets so libraries can use the supplied canvases unchanged.
(function (g) {
  const root = document.documentElement, body = document.body;
  root.style.cssText = body.style.cssText = 'margin:0;padding:0;width:100%;height:100%;overflow:hidden';
  function layer(overlay) {
    const target = document.createElement('canvas');
    target.style.cssText = 'display:block;position:absolute;left:0;top:0;width:100%;height:100%;touch-action:none' + (overlay ? ';pointer-events:none' : '');
    body.appendChild(target);
    return target;
  }
  g.canvas = layer(false);
  g.hud = layer(true);

  // What a pinned game keeps between runs. The WebView fallback has the same (desktop-rune/ui/views/pinned-game.ts).
  function gameStorage(saved, save) {
    let kept = new Map();
    try {
      for (const [key, value] of Object.entries(JSON.parse(saved || '{}'))) kept.set(key, JSON.stringify(value));
    } catch { /* not a save file: start empty */ }
    // The whole store goes out on each change. A store that is too big throws here, before anything changes.
    const keep = next => {
      save('{' + [...next].map(([key, json]) => JSON.stringify(key) + ':' + json).join(',') + '}');
      kept = next;
    };
    return Object.freeze({
      get: key => kept.has(String(key)) ? JSON.parse(kept.get(String(key))) : undefined,
      async set(key, value) {
        const json = JSON.stringify(value), next = new Map(kept);
        if (json === undefined) next.delete(String(key)); else next.set(String(key), json);
        keep(next);
      },
      async remove(key) { const next = new Map(kept); next.delete(String(key)); keep(next); },
      async clear() { keep(new Map()); },
    });
  }
  // The extra arguments of a pinned game's play(). The loader takes this off the global before the game's script runs.
  const N = g.__stellaNative.dom;
  g.__stellaPinnedGame = function (list, saved) {
    const assets = list.map((entry, n) => {
      if (typeof entry === 'string') return entry;
      const [type, size] = entry;
      return Object.freeze({
        type, size, url: 'stella-asset:' + n,
        async bytes(offset = 0, length = size - offset) {
          if (!(offset >= 0 && length >= 0 && offset + length <= size)) throw new RangeError('Outside the asset');
          const read = await N.assetRead(n, Math.trunc(offset), Math.trunc(length));
          return read.byteLength === read.buffer.byteLength ? read.buffer : read.slice().buffer;
        },
      });
    });
    return saved === undefined ? { assets } : { assets, stella: { storage: gameStorage(saved, json => N.gameSave(json)) } };
  };
})(globalThis);