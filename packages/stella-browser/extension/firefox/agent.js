/**
 * Stella's hands in one frame of a tab she opened. Runs as a content script, so
 * the page cannot see or change it. debugger.js sends it one message per call.
 *
 * Firefox lets an extension make events, not real key presses or clicks: they
 * carry isTrusted=false, and what the browser itself would do with a key (put a
 * letter in a field, move the caret, send a form) is done here.
 */
(() => {
  if (globalThis.stellaAgent) return;
  globalThis.stellaAgent = true;

  const page = window.wrappedJSObject;
  const run = (0, eval);
  const say = (event) => browser.runtime.sendMessage(event).catch(() => undefined);
  const emit = (method, params) => say({ stellaEvent: "event", method, params });

  // Requests a script makes here are the page's own, as they are in Chrome.
  for (const name of ["XMLHttpRequest", "WebSocket"]) globalThis[name] = content[name];
  globalThis.fetch = content.fetch.bind(content);
  // window.fetch is the extension's and cannot be replaced, so calls to it are renamed.
  const ownFetch = (source) => source.replace(/\b(?:window|self)\s*\.\s*fetch(?=\s*\()/g, "fetch");

  // ── Values handed out by id ────────────────────────────────────────────────
  const objects = new Map();
  let nextObject = 1;
  const nodeIds = new WeakMap();
  const nodes = new Map();
  let nextNode = 1;
  const searches = new Map();

  const nodeId = (node) => {
    let id = nodeIds.get(node);
    if (!id) {
      id = nextNode++;
      nodeIds.set(node, id);
      nodes.set(id, new WeakRef(node));
    }
    return id;
  };

  const isNode = (value) => {
    try {
      return typeof value === "object" && value !== null && Number.isInteger(value.nodeType) && "ownerDocument" in value;
    } catch {
      return false;
    }
  };

  const objectOf = (objectId) => {
    if (!objects.has(objectId)) throw new Error("Could not find object with given id");
    return objects.get(objectId).value;
  };

  const nodeOf = ({ objectId, backendNodeId, nodeId: id }) => {
    if (objectId) return objectOf(objectId);
    const node = nodes.get(backendNodeId ?? id)?.deref();
    if (!node) throw new Error("No node with given id found");
    return node;
  };

  const bare = (value) => {
    try {
      return value?.wrappedJSObject ?? value;
    } catch {
      return value;
    }
  };

  const describe = (value) => {
    try {
      if (value instanceof Error || typeof value?.stack === "string") {
        const head = `${value.name}: ${value.message}`;
        return `${head}\n${value.stack}`;
      }
      return String(value);
    } catch {
      return "Object";
    }
  };

  const remote = (value, { byValue = false, group } = {}) => {
    if (value === undefined) return { type: "undefined" };
    if (value === null) return { type: "object", subtype: "null", value: null };
    const type = typeof value;
    if (type === "string" || type === "boolean") return { type, value };
    if (type === "number") {
      if (Number.isFinite(value) && !Object.is(value, -0)) return { type, value, description: String(value) };
      const text = Object.is(value, -0) ? "-0" : String(value);
      return { type, unserializableValue: text, description: text };
    }
    if (type === "bigint") return { type, unserializableValue: `${value}n`, description: `${value}n` };
    if (type === "symbol") return { type, description: String(value) };
    if (byValue) {
      if (isNode(value)) return { type: "object", value: {} };
      const text = JSON.stringify(bare(value));
      return { type, value: text === undefined ? {} : JSON.parse(text) };
    }
    const objectId = `o${nextObject++}`;
    objects.set(objectId, { value, group });
    const subtype = isNode(value) ? "node" : Array.isArray(value) ? "array" : value instanceof Error ? "error" : undefined;
    return { type, ...(subtype ? { subtype } : {}), objectId, description: describe(value).slice(0, 200) };
  };

  const thrown = (error) => {
    const isError = typeof error === "object" && error !== null && "message" in error;
    return {
      result: { type: "undefined" },
      exceptionDetails: {
        exceptionId: 1,
        text: "Uncaught",
        lineNumber: 0,
        columnNumber: 0,
        exception: isError
          ? { type: "object", subtype: "error", description: describe(error) }
          : { type: typeof error, value: String(error), description: String(error) },
      },
    };
  };

  /** A promise of the page's cannot take our functions as they are. */
  const settled = (value) => {
    const promise = bare(value);
    if (promise === value || typeof promise?.then !== "function") return value;
    return new Promise((resolve, reject) => {
      promise.then(exportFunction(resolve, window), exportFunction(reject, window));
    });
  };

  /**
   * In the page's own world when its rules allow it. A page that forbids eval
   * still lets this read its variables from here, so that is the way back.
   */
  const runInPage = (source) => {
    try {
      return window.eval(source);
    } catch (error) {
      if (!/EvalError|Content Security Policy|blocked by CSP/i.test(`${error?.name} ${error?.message}`)) throw error;
      return Function("page", `with (page) { return (${source.trim().replace(/;+$/, "")}\n); }`)(page);
    }
  };

  const evaluate = async ({ expression, main, byValue, awaitPromise, group }) => {
    try {
      let value = main ? runInPage(expression) : run(ownFetch(expression));
      if (awaitPromise) value = await settled(value);
      return { result: remote(value, { byValue, group }) };
    } catch (error) {
      return thrown(error);
    }
  };

  const callFunction = async ({ declaration, objectId, args, main, byValue, awaitPromise, group }) => {
    const self = objectId ? objectOf(objectId) : undefined;
    const values = args.map((arg) => (arg.objectId ? objectOf(arg.objectId) : arg.value));
    try {
      let value = main
        ? runInPage(`(${declaration}\n)`).apply(undefined, cloneInto(values, window))
        : run(`(${declaration}\n)`).apply(self, values);
      if (awaitPromise) value = await settled(value);
      return { result: remote(value, { byValue, group }) };
    } catch (error) {
      return thrown(error);
    }
  };

  const properties = ({ objectId }) => {
    const { value, group } = objects.get(objectId) ?? {};
    if (value === undefined) throw new Error("Could not find object with given id");
    return {
      result: Object.getOwnPropertyNames(value).map((name) => ({
        name,
        value: remote(value[name], { group }),
        enumerable: true,
        configurable: true,
        isOwn: true,
      })),
    };
  };

  const release = ({ objectId, group }) => {
    if (objectId) objects.delete(objectId);
    if (group) for (const [id, held] of objects) if (held.group === group) objects.delete(id);
    return {};
  };

  // ── The document ───────────────────────────────────────────────────────────
  const shadowOf = (element) => element.openOrClosedShadowRoot ?? element.shadowRoot ?? null;

  const everywhere = (selector, root = document) => {
    const found = [...root.querySelectorAll(selector)];
    for (const element of root.querySelectorAll("*")) {
      const shadow = shadowOf(element);
      if (shadow) found.push(...everywhere(selector, shadow));
    }
    return found;
  };

  const isFrame = (element) => /^(iframe|frame)$/i.test(element?.localName ?? "");
  const frameOf = (element) => {
    try {
      return browser.runtime.getFrameId(element);
    } catch {
      return -1;
    }
  };

  const describeNode = (node, tabId) => {
    const id = nodeId(node);
    const frame = isFrame(node) ? frameOf(node) : -1;
    return {
      nodeId: id,
      backendNodeId: id,
      nodeType: node.nodeType,
      nodeName: node.nodeName,
      localName: node.localName ?? "",
      nodeValue: node.nodeValue ?? "",
      childNodeCount: node.childNodes.length,
      attributes: node.attributes ? [...node.attributes].flatMap(({ name, value }) => [name, value]) : [],
      ...(frame >= 0 ? { frameId: `T${tabId}F${frame}` } : {}),
    };
  };

  const boxModel = (element) => {
    const target = element.nodeType === Node.TEXT_NODE ? element.parentElement : element;
    const box = target?.getClientRects().length ? target.getBoundingClientRect() : null;
    if (!box) throw new Error("Could not compute box model.");
    const style = getComputedStyle(target);
    const px = (name) => parseFloat(style[name]) || 0;
    const quad = (left, top, right, bottom) => [left, top, right, top, right, bottom, left, bottom];
    const inset = (from, kind, suffix = "") => [
      from[0] + px(`${kind}Left${suffix}`),
      from[1] + px(`${kind}Top${suffix}`),
      from[2] - px(`${kind}Right${suffix}`),
      from[3] - px(`${kind}Bottom${suffix}`),
    ];
    const border = [box.left, box.top, box.right, box.bottom];
    const padding = inset(border, "border", "Width");
    const content = inset(padding, "padding");
    return {
      content: quad(...content),
      padding: quad(...padding),
      border: quad(...border),
      margin: quad(...border),
      width: Math.round(box.width),
      height: Math.round(box.height),
    };
  };

  const metrics = () => {
    const root = document.documentElement;
    const scroller = document.scrollingElement ?? root;
    const width = scroller.clientWidth || innerWidth;
    const height = scroller.clientHeight || innerHeight;
    const layout = { pageX: Math.round(scrollX), pageY: Math.round(scrollY), clientWidth: width, clientHeight: height };
    const visual = {
      offsetX: 0,
      offsetY: 0,
      pageX: scrollX,
      pageY: scrollY,
      clientWidth: width,
      clientHeight: height,
      scale: window.visualViewport?.scale ?? 1,
      zoom: 1,
    };
    const content = { x: 0, y: 0, width: scroller.scrollWidth, height: scroller.scrollHeight };
    return {
      layoutViewport: layout,
      visualViewport: visual,
      contentSize: content,
      cssLayoutViewport: layout,
      cssVisualViewport: visual,
      cssContentSize: content,
      devicePixelRatio: window.devicePixelRatio,
    };
  };

  const NAMED = "a[href],button,input,select,textarea,summary,[role],h1,h2,h3,h4,h5,h6,img[alt],[contenteditable]";
  const roleOf = (element) => {
    const given = element.getAttribute("role")?.trim().split(/\s+/)[0];
    if (given) return given;
    const tag = element.localName;
    if (tag === "input") {
      const type = element.type;
      if (["button", "submit", "reset", "image", "file"].includes(type)) return "button";
      if (type === "checkbox" || type === "radio") return type;
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "search") return "searchbox";
      return element.list ? "combobox" : "textbox";
    }
    if (tag === "select") return element.multiple || element.size > 1 ? "listbox" : "combobox";
    if (/^h[1-6]$/.test(tag)) return "heading";
    return { a: "link", button: "button", textarea: "textbox", summary: "button", img: "image" }[tag] ?? "textbox";
  };
  const nameOf = (element) => {
    const byId = (element.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => element.getRootNode().getElementById?.(id)?.textContent ?? "")
      .join(" ");
    const field = /^(input|select|textarea)$/.test(element.localName);
    const label = field ? [...(element.labels ?? [])].map((entry) => entry.textContent).join(" ") : "";
    const own = field
      ? /^(button|submit|reset)$/.test(element.type) ? element.value : ""
      : element.textContent;
    const candidates = [byId, element.getAttribute("aria-label"), label, element.getAttribute("alt"), own, element.getAttribute("placeholder"), element.getAttribute("title")];
    return (candidates.find((text) => text?.trim()) ?? "").trim().replace(/\s+/g, " ");
  };
  const axTree = () => ({
    nodes: everywhere(NAMED)
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => {
        const id = nodeId(element);
        return {
          nodeId: String(id),
          ignored: false,
          role: { type: "role", value: roleOf(element) },
          name: { type: "computedString", value: nameOf(element) },
          backendDOMNodeId: id,
          childIds: [],
        };
      }),
  });

  const dom = {
    "DOM.getDocument": (_, tabId) => ({ root: describeNode(document, tabId) }),
    "DOM.describeNode": (params, tabId) => ({ node: describeNode(nodeOf(params), tabId) }),
    "DOM.resolveNode": (params) => ({ object: remote(nodeOf(params), { group: params.objectGroup }) }),
    "DOM.getBoxModel": (params) => ({ model: boxModel(nodeOf(params)) }),
    "DOM.performSearch": ({ query }) => {
      const tag = /^<([a-z]+)>$/i.exec(query);
      const found = everywhere(tag ? tag[1] : query).map(nodeId);
      const searchId = `s${nextObject++}`;
      searches.set(searchId, found);
      if (searches.size > 20) searches.delete(searches.keys().next().value);
      return { searchId, resultCount: found.length };
    },
    "DOM.getSearchResults": ({ searchId, fromIndex, toIndex }) => ({
      nodeIds: (searches.get(searchId) ?? []).slice(fromIndex, toIndex),
    }),
    "DOM.querySelector": (params) => {
      const found = nodeOf(params).querySelector(params.selector);
      return { nodeId: found ? nodeId(found) : 0 };
    },
    "DOM.querySelectorAll": (params) => ({
      nodeIds: [...nodeOf(params).querySelectorAll(params.selector)].map(nodeId),
    }),
    "DOM.focus": (params) => {
      focusOn(nodeOf(params));
      return {};
    },
    "DOM.scrollIntoViewIfNeeded": (params) => {
      const element = nodeOf(params);
      const box = element.getBoundingClientRect();
      if (box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > innerWidth) {
        element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      }
      return {};
    },
    "DOM.getFrameOwner": ({ frame }) => {
      const owner = everywhere("iframe,frame").find((element) => frameOf(element) === frame);
      if (!owner) throw new Error("Frame with the given id was not found.");
      return { backendNodeId: nodeId(owner), nodeId: nodeId(owner) };
    },
    "Accessibility.getFullAXTree": axTree,
  };

  // ── Input ──────────────────────────────────────────────────────────────────
  const BUTTONS = { none: -1, left: 0, middle: 1, right: 2, back: 3, forward: 4 };
  let hovered = null;
  let press = null;
  let drag = null;
  let interceptDrags = false;
  let gestureAt = 0;

  const modifiersOf = (bits = 0) => ({
    altKey: (bits & 1) !== 0,
    ctrlKey: (bits & 2) !== 0,
    metaKey: (bits & 4) !== 0,
    shiftKey: (bits & 8) !== 0,
  });

  const hitAt = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    for (let shadow = hit && shadowOf(hit); shadow; shadow = shadowOf(hit)) {
      const inner = shadow.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const parentOf = (node) => node?.parentElement ?? node?.getRootNode?.().host ?? null;
  const ancestors = (node) => {
    const chain = [];
    for (let at = node; at; at = parentOf(at)) chain.push(at);
    return chain;
  };
  const closest = (node, test) => ancestors(node).find(test) ?? null;

  const mouseInit = (params, extra = {}) => ({
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: params.x,
    clientY: params.y,
    screenX: params.x + window.mozInnerScreenX,
    screenY: params.y + window.mozInnerScreenY,
    button: Math.max(0, BUTTONS[params.button ?? "none"]),
    buttons: params.buttons ?? 0,
    ...modifiersOf(params.modifiers),
    ...extra,
  });
  const pointerInit = (params, extra) => ({
    ...mouseInit(params, extra),
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    width: 1,
    height: 1,
    pressure: params.buttons ? 0.5 : 0,
  });
  const fire = (target, event) => {
    gestureAt = Date.now();
    return target.dispatchEvent(event);
  };

  const FIELD = "input,textarea,select";
  const isTextField = (element) =>
    element?.localName === "textarea" ||
    (element?.localName === "input" &&
      !["button", "submit", "reset", "checkbox", "radio", "file", "image", "color", "range", "hidden"].includes(element.type));
  const isFocusable = (element) => {
    if (element.disabled) return false;
    if (element.matches(`${FIELD},button,a[href],area[href],iframe,summary,[contenteditable]:not([contenteditable=false])`)) return true;
    return element.hasAttribute("tabindex");
  };

  /** A tab in the background gets no focus events from Firefox, so they are filled in. */
  const valueAtFocus = new WeakMap();
  const activeElement = () => {
    let active = document.activeElement;
    for (let shadow = active && shadowOf(active); shadow?.activeElement; shadow = shadowOf(active)) {
      active = shadow.activeElement;
    }
    return active;
  };
  const heard = (target, type, action) => {
    let seen = false;
    const note = () => (seen = true);
    target.addEventListener(type, note, { capture: true, once: true });
    action();
    target.removeEventListener(type, note, { capture: true });
    return seen;
  };
  const settleField = (element) => {
    if (!isTextField(element) || !valueAtFocus.has(element)) return;
    if (valueAtFocus.get(element) !== element.value) {
      valueAtFocus.set(element, element.value);
      fire(element, new Event("change", { bubbles: true }));
    }
  };
  const blurActive = (next = null) => {
    const active = activeElement();
    if (!active || active === document.body || active === next) return;
    let changed = false;
    const note = () => (changed = true);
    active.addEventListener("change", note, { capture: true, once: true });
    if (!heard(active, "blur", () => active.blur())) {
      fire(active, new FocusEvent("blur", { composed: true, relatedTarget: next }));
      fire(active, new FocusEvent("focusout", { bubbles: true, composed: true, relatedTarget: next }));
    }
    active.removeEventListener("change", note, { capture: true });
    if (!changed) settleField(active);
    valueAtFocus.delete(active);
  };
  const focusOn = (element) => {
    const previous = activeElement();
    if (previous === element) return;
    blurActive(element);
    if (!heard(element, "focus", () => element.focus({ preventScroll: true }))) {
      if (activeElement() !== element) return;
      fire(element, new FocusEvent("focus", { composed: true, relatedTarget: previous }));
      fire(element, new FocusEvent("focusin", { bubbles: true, composed: true, relatedTarget: previous }));
    }
    if (isTextField(element)) valueAtFocus.set(element, element.value);
  };

  const placeCaret = (element, params, extend) => {
    const at = document.caretPositionFromPoint(params.x, params.y);
    if (!at) return;
    if (isTextField(element) && at.offsetNode === element) {
      try {
        element.setSelectionRange(extend ? element.selectionStart : at.offset, at.offset);
      } catch {
        // Fields such as e-mail and number have no caret to set.
      }
      return;
    }
    const selection = window.getSelection();
    if (extend && selection.rangeCount) selection.extend(at.offsetNode, at.offset);
    else selection.collapse(at.offsetNode, at.offset);
  };

  const setSlider = (slider, x) => {
    const box = slider.getBoundingClientRect();
    const min = Number(slider.min || 0);
    const max = Number(slider.max || 100);
    let part = Math.min(1, Math.max(0, (x - box.left) / box.width));
    if (getComputedStyle(slider).direction === "rtl") part = 1 - part;
    const before = slider.value;
    slider.value = String(min + part * (max - min));
    if (slider.value !== before) fire(slider, new Event("input", { bubbles: true, composed: true }));
  };

  const hover = (target, params) => {
    if (target === hovered) return;
    const previous = hovered?.isConnected ? hovered : null;
    hovered = target;
    const from = ancestors(previous);
    const to = ancestors(target);
    if (previous) {
      const extra = { relatedTarget: target };
      fire(previous, new PointerEvent("pointerout", pointerInit(params, extra)));
      fire(previous, new MouseEvent("mouseout", mouseInit(params, extra)));
      for (const element of from.filter((entry) => !to.includes(entry))) {
        const leave = { ...extra, bubbles: false, cancelable: false, composed: false };
        fire(element, new PointerEvent("pointerleave", pointerInit(params, leave)));
        fire(element, new MouseEvent("mouseleave", mouseInit(params, leave)));
      }
    }
    if (target) {
      const extra = { relatedTarget: previous };
      fire(target, new PointerEvent("pointerover", pointerInit(params, extra)));
      fire(target, new MouseEvent("mouseover", mouseInit(params, extra)));
      for (const element of to.filter((entry) => !from.includes(entry)).reverse()) {
        const enter = { ...extra, bubbles: false, cancelable: false, composed: false };
        fire(element, new PointerEvent("pointerenter", pointerInit(params, enter)));
        fire(element, new MouseEvent("mouseenter", mouseInit(params, enter)));
      }
    }
  };

  /** Firefox takes a link that opens a tab from a made-up click for a pop-up. */
  const click = (target, params) => {
    const link = closest(target, (element) => element.matches?.("a[href],area[href]"));
    const newTab = link && (params.button === "middle" || (params.modifiers & 6) !== 0 ||
      (link.target && !/^_(self|top|parent)$/i.test(link.target) && !window.frames[link.target]));
    if (newTab && /^https?:/i.test(link.href) && !link.hasAttribute("download")) {
      const open = (event) => {
        if (event.defaultPrevented) return;
        event.preventDefault();
        say({ stellaEvent: "open", url: link.href });
      };
      window.addEventListener("click", open, { once: true });
      window.addEventListener("auxclick", open, { once: true });
      dispatchClick(target, params);
      window.removeEventListener("click", open);
      window.removeEventListener("auxclick", open);
      return;
    }
    dispatchClick(target, params);
  };
  const dispatchClick = (target, params) => {
    const type = (params.button ?? "left") === "left" ? "click" : "auxclick";
    fire(target, new PointerEvent(type, pointerInit({ ...params, buttons: 0 }, { detail: params.clickCount ?? 1 })));
  };

  const scrollBy = (from, dx, dy) => {
    const root = document.scrollingElement ?? document.documentElement;
    for (const element of ancestors(from)) {
      if (element === root || element === document.body) break;
      const style = getComputedStyle(element);
      const scrolls = (overflow) => /auto|scroll|overlay/.test(overflow);
      const before = [element.scrollLeft, element.scrollTop];
      if ((dy && scrolls(style.overflowY)) || (dx && scrolls(style.overflowX))) {
        element.scrollBy({ left: dx, top: dy, behavior: "instant" });
        if (element.scrollLeft !== before[0] || element.scrollTop !== before[1]) return;
      }
    }
    window.scrollBy({ left: dx, top: dy, behavior: "instant" });
  };

  const mouse = (params) => {
    const target = press?.captured ?? hitAt(params.x, params.y);
    if (!target) return {};
    if (isFrame(target)) {
      const frameId = frameOf(target);
      hover(target, params);
      if (frameId < 0) return {};
      const box = target.getBoundingClientRect();
      return {
        into: {
          frameId,
          x: (params.x - box.left) * (target.offsetWidth / box.width || 1) - target.clientLeft,
          y: (params.y - box.top) * (target.offsetHeight / box.height || 1) - target.clientTop,
        },
      };
    }
    switch (params.type) {
      case "mouseMoved": {
        hover(target, params);
        const held = press ? { ...params, buttons: params.buttons || press.buttons } : params;
        fire(target, new PointerEvent("pointermove", pointerInit(held, { button: -1 })));
        fire(target, new MouseEvent("mousemove", mouseInit(held)));
        if (press?.slider) setSlider(press.slider, params.x);
        else if (press?.selecting) placeCaret(press.selecting, params, true);
        if (press?.draggable && !drag && interceptDrags) {
          const data = new DataTransfer();
          const init = { ...mouseInit(press.params), dataTransfer: data };
          if (fire(press.draggable, new DragEvent("dragstart", init))) {
            drag = { data, source: press.draggable, over: null };
            return { dragging: { items: [], files: [], dragOperationsMask: 19 } };
          }
          press.draggable = null;
        }
        return {};
      }
      case "mousePressed": {
        hover(target, params);
        const clickCount = params.clickCount ?? 1;
        press = { target, params, buttons: params.buttons || 1, slider: null };
        fire(target, new PointerEvent("pointerdown", pointerInit(params)));
        const allowed = fire(target, new MouseEvent("mousedown", mouseInit(params, { detail: clickCount })));
        if (!allowed || !target.isConnected) return {};
        const focus = closest(target, isFocusable);
        if (focus) focusOn(focus);
        else blurActive();
        if ((params.button ?? "left") !== "left") return {};
        if (target.localName === "input" && target.type === "range" && !target.disabled) {
          press.slider = target;
          setSlider(target, params.x);
          return {};
        }
        press.draggable = closest(target, (element) => element.draggable === true);
        if (!press.draggable) {
          placeCaret(focus, params, params.modifiers & 8);
          press.selecting = focus;
        }
        if (clickCount === 2) window.getSelection().modify?.("move", "backward", "word");
        if (clickCount === 2) window.getSelection().modify?.("extend", "forward", "word");
        return {};
      }
      case "mouseReleased": {
        const started = press;
        press = null;
        fire(target, new PointerEvent("pointerup", pointerInit({ ...params, buttons: 0 })));
        fire(target, new MouseEvent("mouseup", mouseInit(params, { detail: params.clickCount ?? 1 })));
        if (started?.slider) fire(started.slider, new Event("change", { bubbles: true }));
        if (!started || drag) return {};
        const shared = ancestors(started.target).find((element) => ancestors(target).includes(element));
        if (!shared?.isConnected) return {};
        if (params.button === "right") {
          fire(shared, new PointerEvent("contextmenu", pointerInit(params)));
          return {};
        }
        click(shared, params);
        if (params.clickCount === 2 && shared.isConnected) {
          fire(shared, new MouseEvent("dblclick", mouseInit({ ...params, buttons: 0 }, { detail: 2 })));
        }
        return {};
      }
      case "mouseWheel": {
        const { deltaX = 0, deltaY = 0 } = params;
        const allowed = fire(target, new WheelEvent("wheel", { ...mouseInit(params), deltaX, deltaY, deltaMode: 0 }));
        if (allowed) scrollBy(target, deltaX, deltaY);
        return {};
      }
      default:
        throw new Error(`Unexpected mouse event type ${params.type}`);
    }
  };

  const dragOver = (params) => {
    if (!drag) return {};
    const target = hitAt(params.x, params.y);
    const send = (element, type) =>
      element?.isConnected && fire(element, new DragEvent(type, { ...mouseInit(params), dataTransfer: drag.data }));
    if (target !== drag.over) {
      send(target, "dragenter");
      send(drag.over, "dragleave");
      drag.over = target;
    }
    if (params.type === "dragOver") send(target, "dragover");
    if (params.type === "drop") {
      const refused = send(target, "dragover");
      if (!refused) send(target, "drop");
      send(drag.source, "dragend");
      drag = null;
      press = null;
    }
    return {};
  };

  const editableOf = (element) => (element?.isContentEditable ? element : null);

  const insertText = ({ text }) => {
    const target = activeElement();
    if (!isTextField(target) && !editableOf(target)) return {};
    if (target.readOnly || target.disabled) return {};
    gestureAt = Date.now();
    const before = isTextField(target) ? target.value : target.textContent;
    if (document.execCommand("insertText", false, text)) return {};
    if ((isTextField(target) ? target.value : target.textContent) !== before) return {};
    const init = { bubbles: true, cancelable: true, composed: true, data: text, inputType: "insertText" };
    if (!fire(target, new InputEvent("beforeinput", init)) || !isTextField(target)) return {};
    const { set } = Object.getOwnPropertyDescriptor(
      target.localName === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
      "value",
    );
    if (target.selectionStart === null) set.call(target, target.value + text);
    else target.setRangeText(text, target.selectionStart, target.selectionEnd, "end");
    fire(target, new InputEvent("input", { ...init, cancelable: false }));
    return {};
  };

  const submit = (field) => {
    settleField(field);
    const { form } = field;
    if (!form) return;
    const button = [...form.elements].find(
      (element) => (element.localName === "button" || element.localName === "input") && /^(submit|image)$/.test(element.type),
    );
    if (button) {
      if (!button.disabled) dispatchClick(button, { x: 0, y: 0 });
      return;
    }
    if ([...form.elements].filter(isTextField).length === 1) form.requestSubmit();
  };

  const tabStops = () =>
    everywhere(`${FIELD},button,a[href],area[href],iframe,summary,[tabindex],[contenteditable]`)
      .filter((element) => isFocusable(element) && element.tabIndex >= 0 && element.getClientRects().length > 0)
      .map((element, order) => ({ element, order }))
      .sort((a, b) => (a.element.tabIndex || Infinity) - (b.element.tabIndex || Infinity) || a.order - b.order)
      .map(({ element }) => element);

  const moveCaret = (element, direction, { extend, by }) => {
    if (isTextField(element)) {
      if (element.selectionStart === null) return;
      const back = element.selectionDirection === "backward";
      const focus = back ? element.selectionStart : element.selectionEnd;
      const anchor = back ? element.selectionEnd : element.selectionStart;
      const { value } = element;
      let to = direction < 0 ? focus - 1 : focus + 1;
      if (by === "line") to = direction < 0 ? value.lastIndexOf("\n", focus - 1) + 1 : (value.indexOf("\n", focus) + 1 || value.length + 1) - 1;
      if (by === "all") to = direction < 0 ? 0 : value.length;
      if (by === "row") {
        const start = value.lastIndexOf("\n", focus - 1) + 1;
        const column = focus - start;
        if (direction < 0) {
          const above = value.lastIndexOf("\n", start - 2) + 1;
          to = start === 0 ? 0 : Math.min(above + column, start - 1);
        } else {
          const below = value.indexOf("\n", focus) + 1;
          const end = below ? value.indexOf("\n", below) : -1;
          to = below ? Math.min(below + column, end < 0 ? value.length : end) : value.length;
        }
      }
      if (!extend && by === "character" && focus !== anchor) to = direction < 0 ? Math.min(focus, anchor) : Math.max(focus, anchor);
      to = Math.min(value.length, Math.max(0, to));
      if (extend) element.setSelectionRange(Math.min(anchor, to), Math.max(anchor, to), to < anchor ? "backward" : "forward");
      else element.setSelectionRange(to, to);
      return;
    }
    const unit = { character: "character", row: "line", line: "lineboundary", all: "documentboundary" }[by];
    window.getSelection().modify(extend ? "extend" : "move", direction < 0 ? "backward" : "forward", unit);
  };

  const stepChoice = (element, step) => {
    if (element.localName === "select") {
      const options = [...element.options];
      let index = element.selectedIndex + step;
      while (options[index]?.disabled) index += step;
      if (!options[index]) return;
      element.selectedIndex = index;
    } else if (element.type === "radio") {
      const group = [...(element.form ?? document).querySelectorAll('input[type="radio"]')]
        .filter((radio) => radio.name === element.name && !radio.disabled);
      const next = group[(group.indexOf(element) + step + group.length) % group.length];
      focusOn(next);
      dispatchClick(next, { x: 0, y: 0 });
      return;
    } else {
      element[step > 0 ? "stepUp" : "stepDown"]();
    }
    fire(element, new Event("input", { bubbles: true, composed: true }));
    fire(element, new Event("change", { bubbles: true }));
  };

  /** What the browser does with a key once the page has let it through. */
  const keyDefault = (target, { key, text, modifiers = 0 }) => {
    const extend = (modifiers & 8) !== 0;
    const command = (modifiers & 6) !== 0;
    const field = isTextField(target);
    const editing = field || editableOf(target);
    if (command) {
      const letter = key.toLowerCase();
      if (letter === "a") {
        if (field) target.select();
        else document.execCommand("selectAll");
      } else if (letter === "c" || letter === "x") {
        document.execCommand(letter === "c" ? "copy" : "cut");
      } else if (letter === "v" && editing) {
        return navigator.clipboard.readText().then((clip) => insertText({ text: clip }), () => undefined);
      } else if (letter === "z" && editing) {
        document.execCommand(extend ? "redo" : "undo");
      } else if (editing && key.startsWith("Arrow")) {
        const back = key === "ArrowLeft" || key === "ArrowUp";
        moveCaret(target, back ? -1 : 1, { extend, by: key === "ArrowUp" || key === "ArrowDown" ? "all" : "line" });
      }
      return undefined;
    }
    switch (key) {
      case "Enter":
        if (target.localName === "textarea") insertText({ text: "\n" });
        else if (editableOf(target)) document.execCommand(extend ? "insertLineBreak" : "insertParagraph");
        else if (target.matches("button,a[href],summary,input[type=button],input[type=submit],input[type=reset]")) click(target, { x: 0, y: 0 });
        else if (target.localName === "input") submit(target);
        return undefined;
      case "Backspace":
      case "Delete":
        if (editing && !target.readOnly) document.execCommand(key === "Backspace" ? "delete" : "forwardDelete");
        return undefined;
      case "Tab": {
        const stops = tabStops();
        const at = stops.indexOf(target);
        const next = extend ? stops[at < 0 ? stops.length - 1 : at - 1] : stops[at + 1] ?? stops[0];
        if (!next) return undefined;
        focusOn(next);
        if (isTextField(next)) next.select();
        return undefined;
      }
      case "ArrowLeft":
      case "ArrowRight":
      case "ArrowUp":
      case "ArrowDown": {
        const back = key === "ArrowLeft" || key === "ArrowUp";
        const upright = key === "ArrowUp" || key === "ArrowDown";
        if (target.localName === "select" || target.type === "radio") stepChoice(target, back ? -1 : 1);
        else if (target.type === "range" || (target.type === "number" && upright)) {
          stepChoice(target, (upright ? back : !back) ? 1 : -1);
        } else if (editing) moveCaret(target, back ? -1 : 1, { extend, by: upright ? "row" : "character" });
        else scrollBy(target, upright ? 0 : back ? -40 : 40, upright ? (back ? -40 : 40) : 0);
        return undefined;
      }
      case "Home":
      case "End":
        if (editing) moveCaret(target, key === "Home" ? -1 : 1, { extend, by: "line" });
        else window.scrollTo({ top: key === "Home" ? 0 : document.documentElement.scrollHeight, behavior: "instant" });
        return undefined;
      case "PageUp":
      case "PageDown":
        scrollBy(target, 0, (key === "PageUp" ? -0.9 : 0.9) * innerHeight);
        return undefined;
      case " ":
        if (editing) break;
        if (target.matches("button,summary,input")) press = { ...press, space: target };
        else scrollBy(target, 0, (extend ? -0.9 : 0.9) * innerHeight);
        return undefined;
      default:
    }
    if (text) insertText({ text });
    return undefined;
  };

  const key = async (params) => {
    const target = activeElement() ?? document.body ?? document.documentElement;
    const code = params.windowsVirtualKeyCode ?? 0;
    const init = {
      key: params.key ?? params.text ?? "",
      code: params.code ?? "",
      keyCode: code,
      which: code,
      location: params.location ?? 0,
      repeat: params.autoRepeat === true,
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      ...modifiersOf(params.modifiers),
    };
    if (params.type === "keyUp") {
      const space = press?.space;
      if (space && init.key === " ") {
        press = null;
        if (fire(target, new KeyboardEvent("keyup", init)) && space === target) click(target, { x: 0, y: 0 });
        return {};
      }
      fire(target, new KeyboardEvent("keyup", init));
      return {};
    }
    if (params.type === "char") {
      insertText({ text: params.text ?? "" });
      return {};
    }
    if (!fire(target, new KeyboardEvent("keydown", init))) return {};
    const { text } = params;
    if (text || init.key === "Enter") {
      const character = init.key === "Enter" ? 13 : text.codePointAt(0);
      const pressed = { ...init, keyCode: character, charCode: character, which: character };
      if (!fire(target, new KeyboardEvent("keypress", pressed))) return {};
    }
    await keyDefault(activeElement() ?? target, { ...params, key: init.key });
    return {};
  };

  // ── The page while Stella works in it ──────────────────────────────────────
  // In Chrome a debugged tab counts as visible and focused, and Stella answers
  // its dialogs. Firefox has neither, so the page is told so here, and only
  // for as long as she is attached.
  let undo = [];

  const define = (object, name, descriptor) => {
    const own = Object.getOwnPropertyDescriptor(object, name);
    Object.defineProperty(object, name, { ...descriptor, configurable: true });
    undo.push(() => {
      if (own) Object.defineProperty(object, name, own);
      else delete object[name];
    });
  };
  const exported = (call) => exportFunction(call, window);

  const replace = (name, make) => {
    const original = page[name];
    define(page, name, { value: exported(make(original)), writable: true, enumerable: true });
  };

  const dialog = (type, answer) => () => (message = "") => {
    const text = String(message);
    emit("Page.javascriptDialogOpening", { url: location.href, message: text, type, hasBrowserHandler: false });
    return answer;
  };

  const visible = () => {
    const doc = page.document;
    define(doc, "hidden", { get: exported(() => false) });
    define(doc, "visibilityState", { get: exported(() => "visible") });
    define(doc, "hasFocus", { value: exported(() => true), writable: true });
    const silence = (event) => {
      if (event.isTrusted) event.stopImmediatePropagation();
    };
    window.addEventListener("visibilitychange", silence, true);
    undo.push(() => window.removeEventListener("visibilitychange", silence, true));
  };

  /**
   * A tab in the background draws, and runs its timers, once a second or less.
   * The extension's own page is not held back, so it keeps the time.
   */
  const animate = () => {
    const pending = new Map();
    let next = 1;
    let waiting = false;
    const keepTime = () => {
      if (waiting || !document.hidden) return;
      waiting = true;
      void say({ stellaEvent: "tick", ms: 40 }).then(() => {
        waiting = false;
        for (const { step } of [...pending.values()]) step(performance.now());
      });
    };
    replace("requestAnimationFrame", () => (callback) => {
      const id = next++;
      const step = (time) => {
        const held = pending.get(id);
        if (!held) return;
        pending.delete(id);
        cancelAnimationFrame(held.frame);
        callback(time);
      };
      pending.set(id, { step, frame: window.requestAnimationFrame(step) });
      keepTime();
      return id;
    });
    replace("cancelAnimationFrame", () => (id) => {
      const held = pending.get(id);
      if (!held) return;
      pending.delete(id);
      cancelAnimationFrame(held.frame);
    });
  };

  const openTabs = () => {
    replace("open", (original) => (url, target, features) => {
      const address = url === undefined || url === "" ? "" : new URL(String(url), document.baseURI).href;
      const named = target !== undefined && (/^_(self|top|parent)$/i.test(target) || window.frames[target]);
      if (!address || named || Date.now() - gestureAt > 5_000) {
        return original.call(page, url, target, features);
      }
      say({ stellaEvent: "open", url: address });
      return null;
    });
  };

  let consoleUndo = [];
  const watchConsole = (on) => {
    for (const step of consoleUndo.splice(0)) step();
    if (!on) return;
    for (const type of ["log", "info", "warn", "error", "debug"]) {
      const original = page.console[type];
      const reported = exported((...args) => {
        emit("Runtime.consoleAPICalled", {
          type: type === "warn" ? "warning" : type,
          args: args.map((arg) => {
            const isObject = typeof arg === "object" && arg !== null;
            return isObject ? { type: "object", description: describe(arg).slice(0, 2_000) } : remote(arg);
          }),
          timestamp: Date.now(),
          executionContextId: 1,
        });
        return original.apply(page.console, cloneInto(args, window, { wrapReflectors: true, cloneFunctions: true }));
      });
      page.console[type] = reported;
      consoleUndo.push(() => (page.console[type] = original));
    }
    const failed = ({ message, filename, lineno, colno }) =>
      emit("Runtime.exceptionThrown", {
        timestamp: Date.now(),
        exceptionDetails: { exceptionId: 1, text: message, url: filename, lineNumber: lineno, columnNumber: colno },
      });
    window.addEventListener("error", failed);
    consoleUndo.push(() => window.removeEventListener("error", failed));
  };

  const start = ({ console: watching, scripts }) => {
    if (undo.length === 0) {
      visible();
      animate();
      openTabs();
      replace("alert", dialog("alert", undefined));
      replace("confirm", dialog("confirm", false));
      replace("prompt", dialog("prompt", null));
    }
    watchConsole(watching);
    for (const { source } of scripts) script({ source });
    return {};
  };
  const stop = () => {
    watchConsole(false);
    for (const step of undo.splice(0).reverse()) step();
    objects.clear();
    searches.clear();
    press = drag = hovered = null;
    return {};
  };
  const script = ({ source }) => {
    try {
      runInPage(source);
    } catch (error) {
      console.error("[stella] page script failed:", error);
    }
    return {};
  };

  const operations = {
    start,
    stop,
    script,
    console: ({ on }) => (watchConsole(on), {}),
    evaluate,
    callFunction,
    properties,
    release,
    metrics,
    mouse,
    drag: dragOver,
    key,
    insertText,
    interceptDrags: ({ on }) => {
      interceptDrags = on;
      if (!on) drag = null;
      return {};
    },
    focusedFrame: () => {
      const active = activeElement();
      return { frame: isFrame(active) ? frameOf(active) : -1 };
    },
  };

  browser.runtime.onMessage.addListener((message) => {
    const operation = operations[message?.stellaAgent] ?? dom[message?.stellaAgent];
    if (!operation) return undefined;
    return (async () => {
      try {
        return { ok: await operation(message.args, message.tabId) };
      } catch (error) {
        return { failed: String(error?.message || error) };
      }
    })();
  });
})();
