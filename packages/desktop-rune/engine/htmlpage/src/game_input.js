// Game-only input. Native code owns focus, activation, pointer capture and escape.
// No security decision is based on JS state or on a script-supplied event.
globalThis.__installGameInput(function (N, g, canvas, fire, handlerProp) {
  'use strict';
  const doc = g.document, held = new Map(), pads = [];
  let focused = false, locked = false, pending = null, releasing = false;
  let x = 0, y = 0, buttons = 0, inside = false, captured = false, compat = true;
  function handler(target, type) {
    const pair = handlerProp(type);
    Object.defineProperty(target, 'on' + type, { get: pair[0], set: pair[1], configurable: true });
  }
  ['pointerdown', 'mousedown', 'pointercancel', 'contextmenu'].forEach(t => handler(g, t));
  ['pointerlockchange', 'pointerlockerror'].forEach(t => handler(doc, t));
  ['pointercancel', 'gotpointercapture', 'lostpointercapture'].forEach(t => handler(canvas, t));
  doc.hasFocus = () => focused;
  Object.defineProperty(doc, 'pointerLockElement', { get: () => locked ? canvas : null });
  Object.defineProperty(doc, 'activeElement', { get: () => focused ? canvas : doc.body });
  canvas.requestPointerLock = function () {
    if (locked && !releasing) return Promise.resolve();
    if (pending) return pending.promise;
    if (!focused || releasing || !N.gameLock(true)) {
      Promise.resolve().then(() => fire(doc, 'pointerlockerror'));
      return Promise.reject(new DOMException('Click the game canvas to lock the pointer.', 'NotAllowedError'));
    }
    const next = {};
    next.promise = new Promise((resolve, reject) => { next.resolve = resolve; next.reject = reject; });
    pending = next;
    return next.promise;
  };
  doc.exitPointerLock = function () {
    if (!locked && !pending) return;
    N.gameLock(false);
    releasing = true;
    if (!locked) lockChanged(false);
  };
  function lockChanged(on) {
    const request = pending, changed = locked !== on;
    pending = null;
    locked = on;
    if (!on) releasing = false;
    if (request) {
      if (on) request.resolve();
      else {
        request.reject(new DOMException('The pointer could not be locked.', 'NotAllowedError'));
        fire(doc, 'pointerlockerror');
      }
    }
    if (changed) {
      if (!on) cancelPointer();
      fire(doc, 'pointerlockchange');
    }
  }
  function mods(m) {
    return { view:g, ctrlKey:!!(m & 2), shiftKey:!!(m & 1), altKey:!!(m & 4), metaKey:!!(m & 8) };
  }
  function key(down, code, text, flags, repeat) {
    if (down) held.set(code, text);
    else if (!held.delete(code)) return;
    const location = code.startsWith('Numpad') ? 3 : /^(Shift|Control|Alt|Meta)Left$/.test(code) ? 1 : /^(Shift|Control|Alt|Meta)Right$/.test(code) ? 2 : 0;
    fire(canvas, down ? 'keydown' : 'keyup', true, true, KeyboardEvent,
      Object.assign(mods(flags), { key:text, code, location, repeat }));
  }
  function mouse(button, flags, dx, dy) {
    return Object.assign(mods(flags), {
      clientX:x, pageX:x, offsetX:x, screenX:x, clientY:y, pageY:y, offsetY:y, screenY:y,
      movementX:dx || 0, movementY:dy || 0, button, buttons, pressure:buttons ? 0.5 : 0
    });
  }
  function capture(on) {
    if (captured === on) return;
    captured = on;
    fire(canvas, on ? 'gotpointercapture' : 'lostpointercapture', true, false, PointerEvent, mouse(-1));
  }
  canvas.setPointerCapture = id => { if (id === 1 && buttons) capture(true); };
  canvas.releasePointerCapture = id => { if (id === 1) capture(false); };
  canvas.hasPointerCapture = id => id === 1 && captured;
  function cancelPointer() {
    if (buttons) {
      const old = buttons;
      buttons = 0;
      fire(canvas, 'pointercancel', true, false, PointerEvent, mouse(-1));
      [1, 4, 2].forEach((mask, i) => { if (old & mask) fire(canvas, 'mouseup', true, true, MouseEvent, mouse(i)); });
    }
    capture(false);
    compat = true;
  }
  function hover(on, flags) {
    if (inside === on) return;
    inside = on;
    const init = mouse(-1, flags);
    fire(canvas, on ? 'pointerover' : 'pointerout', true, true, PointerEvent, init);
    fire(canvas, on ? 'pointerenter' : 'pointerleave', false, false, PointerEvent, init);
    init.button = 0;
    fire(canvas, on ? 'mouseover' : 'mouseout', true, true, MouseEvent, init);
    fire(canvas, on ? 'mouseenter' : 'mouseleave', false, false, MouseEvent, init);
  }
  function move(dx, dy, flags) {
    const init = mouse(-1, flags, dx, dy);
    fire(canvas, 'pointermove', true, true, PointerEvent, init);
    init.button = 0;
    if (compat) fire(canvas, 'mousemove', true, true, MouseEvent, init);
  }
  function button(down, b, mask, flags) {
    const before = buttons;
    buttons = mask;
    const init = mouse(b, flags);
    if (down && !before) compat = fire(canvas, 'pointerdown', true, true, PointerEvent, init);
    else fire(canvas, !down && !buttons ? 'pointerup' : 'pointermove', true, true, PointerEvent, init);
    if (compat) fire(canvas, down ? 'mousedown' : 'mouseup', true, true, MouseEvent, init);
    if (down && b === 2) fire(canvas, 'contextmenu', true, true, MouseEvent, init);
    if (!down) {
      if (!buttons) { capture(false); compat = true; }
      if (before & [1, 4, 2][b]) fire(canvas, b ? 'auxclick' : 'click', true, true, MouseEvent, init);
    }
  }
  const hasPads = N.gamepads();
  let wantPads = false;
  if (hasPads) {
    ['gamepadconnected', 'gamepaddisconnected'].forEach(t => handler(g, t));
    g.navigator.getGamepads = function () {
      if (!wantPads) { wantPads = true; N.gamepads(); }
      return pads.slice();
    };
  }
  function pad(index, values) {
    const old = pads[index];
    if (!values && !old) return;
    const p = old || { index, id:'Standard Gamepad', mapping:'standard', axes:[], buttons:[] };
    p.connected = !!values;
    p.timestamp = performance.now();
    if (values) {
      for (let i = 0; i < 4; i++) p.axes[i] = values[i];
      for (let i = 4; i < values.length; i++) {
        const v = values[i];
        p.buttons[i - 4] = { value:v, pressed:v >= 0.5, touched:v > 0 };
      }
    }
    pads[index] = values ? p : null;
    if (!old || !values) {
      const event = new Event(values ? 'gamepadconnected' : 'gamepaddisconnected');
      event.gamepad = p;
      g.dispatchEvent(event);
    }
  }
  return function (type, a, b, c, d, e) {
    switch (type) {
      case 'focus':
        focused = a;
        if (!focused) {
          lockChanged(false);
          held.forEach((k, code) => key(false, code, k, 0, false));
          cancelPointer();
          hover(false);
          pads.forEach((_, i) => pad(i, null));
        } else if (hasPads && (wantPads || g.ongamepadconnected || (g._l && g._l.$gamepadconnected))) N.gamepads();
        fire(g, focused ? 'focus' : 'blur', false, false, FocusEvent);
        return;
      case 'key': key(a, b, c, d, e); return;
      case 'lock': lockChanged(a); return;
      case 'cancel': cancelPointer(); return;
      case 'pad': pad(a, b); return;
      case 'relative': if (locked) move(a, b, c); return;
      case 'leave': if (!captured && !locked) hover(false); return;
      case 'move': {
        if (locked) return;
        const dx = inside ? a - x : 0, dy = inside ? b - y : 0;
        x = a; y = b; buttons = c;
        hover(true, d);
        move(dx, dy, d);
        return;
      }
      case 'down': case 'up':
        if (!locked) { x = a; y = b; }
        hover(true, e);
        button(type === 'down', c, d, e);
        return;
      case 'wheel':
        if (!locked) { x = a; y = b; }
        fire(canvas, 'wheel', true, true, WheelEvent, Object.assign(mouse(0, e), { deltaX:c, deltaY:d }));
    }
  };
});