/** Appended only to the private game module, inside the player's own sandbox.
 * Check before presentation (WebGL can discard the buffer) and before the HUD
 * is composited. Nothing in this probe runs in a card or saved game. */
export const GAME_REVIEW = `
;(function (game) {
  const play = game.play;
  module.exports = { play(args) {
    let reported = false, context, frames = 0, pending = 0;
    function report(message) {
      if (reported) return;
      reported = true;
      const event = { type: 'stella:game-review', message: String(message).slice(0, 1024) };
      if (window.__stellaBridge) window.__stellaBridge.post(event, '*');
      else window.parent.postMessage(event, '*');
    }
    function inspect(gl) {
      const names = new Map(), locate = gl.getUniformLocation;
      gl.getUniformLocation = function (program, name) {
        const location = locate.call(gl, program, name);
        names.set(location, name);
        return location;
      };
      function watch(method, size) {
        const upload = gl[method];
        if (!upload) return;
        gl[method] = function (location) {
          if (!reported && location != null) {
            const matrix = size > 0, vector = method.endsWith('v');
            const data = vector ? arguments[matrix ? 2 : 1] : arguments;
            const offset = vector ? arguments[matrix ? 3 : 2] || 0 : 1;
            const count = Math.min((vector && arguments[matrix ? 4 : 3]) || data.length - offset, data.length - offset);
            const where = () => method + ' ' + (names.get(location) || 'uniform');
            if (matrix && count % size) report(where() + ': expected multiples of ' + size + ' values, got ' + count);
            for (let i = 0; i < count; i++) {
              if (!Number.isFinite(Number(data[offset + i]))) {
                report(where() + '[' + i + '] is ' + data[offset + i] + '. Check matrix lengths and arithmetic.');
                break;
              }
            }
          }
          return upload.apply(gl, arguments);
        };
      }
      for (let n = 1; n <= 4; n++) {
        for (const type of ['f','fv','i','iv','ui','uiv']) watch('uniform' + n + type, 0);
        if (n > 1) for (let m = 2; m <= 4; m++) watch('uniformMatrix' + n + (n === m ? '' : 'x' + m) + 'fv', n*m);
      }
    }
    const canvas = args.canvas, get = canvas.getContext;
    canvas.getContext = function () {
      const ctx = get.apply(canvas, arguments);
      if (ctx && !context) {
        context = ctx;
        if (ctx.getUniformLocation) inspect(ctx);
      }
      return ctx;
    };
    function checkPixels() {
      if (reported) return;
      if (!context) return report('No drawing context on the main game canvas. Draw the scene on startup.');
      try {
        const w = canvas.width, h = canvas.height;
        if (w*h < 64 || w*h > 4194304) return;
        let pixels;
        if (context.readPixels) {
          if (context.getParameter(context.FRAMEBUFFER_BINDING)) return;
          pixels = new Uint32Array(w*h);
          pixels[0] = 1; // A failed read must not look like an empty canvas.
          context.readPixels(0,0,w,h,context.RGBA,context.UNSIGNED_BYTE,new Uint8Array(pixels.buffer));
        } else pixels = new Uint32Array(context.getImageData(0,0,w,h).data.buffer);
        for (let i = 1; i < pixels.length; i++) if (pixels[i] !== pixels[0]) return;
        report('The main ' + (context.readPixels ? 'WebGL' : '2D') + ' canvas is one flat colour behind the HUD. Draw the scene on startup.');
      } catch (_) { /* Pixel reads are optional on some players. */ }
    }
    const request = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = function (fn) {
      pending++;
      return request(function (time) {
        pending--;
        try { fn.call(window, time); } catch (error) { report(error); throw error; }
        if (++frames === 3 || (!pending && frames < 3)) checkPixels();
      });
    };
    let result;
    try { result = play.call(game, args); } catch (error) { report(error); throw error; }
    if (result && typeof result.then === 'function') return result.then(() => { if (!pending) checkPixels(); }, report);
    if (!pending) checkPixels();
  }};
})(module.exports);`;