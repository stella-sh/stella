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
})(globalThis);