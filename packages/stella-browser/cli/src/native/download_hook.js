(() => {
  const KEY = "__KEY__";
  const RELAY = `${KEY}:relay`;
  const CHANNEL = "__CHANNEL__";
  const CHUNK = 1024 * 1024;
  const IDLE = 15_000;
  const g = globalThis;

  const apply = Reflect.apply;
  const own = Object.getOwnPropertyDescriptor;
  const EventTargetProto = EventTarget.prototype;
  const ElementProto = Element.prototype;
  const native = {
    add: EventTargetProto.addEventListener,
    remove: EventTargetProto.removeEventListener,
    dispatch: EventTargetProto.dispatchEvent,
    click: HTMLElement.prototype.click,
    getAttribute: ElementProto.getAttribute,
    setAttribute: ElementProto.setAttribute,
    removeAttribute: ElementProto.removeAttribute,
    hasAttribute: ElementProto.hasAttribute,
    createElement: Document.prototype.createElement,
    preventDefault: Event.prototype.preventDefault,
    stopImmediatePropagation: Event.prototype.stopImmediatePropagation,
    defaultPrevented: own(Event.prototype, "defaultPrevented").get,
    cancelable: own(Event.prototype, "cancelable").get,
    type: own(Event.prototype, "type").get,
    composedPath: Event.prototype.composedPath,
    detail: own(CustomEvent.prototype, "detail").get,
    button: own(MouseEvent.prototype, "button").get,
    ctrlKey: own(MouseEvent.prototype, "ctrlKey").get,
    metaKey: own(MouseEvent.prototype, "metaKey").get,
    shiftKey: own(MouseEvent.prototype, "shiftKey").get,
    altKey: own(MouseEvent.prototype, "altKey").get,
    baseURI: own(Node.prototype, "baseURI").get,
    ownerDocument: own(Node.prototype, "ownerDocument").get,
    fetch: g.fetch,
    responseBlob: Response.prototype.blob,
    responseOk: own(Response.prototype, "ok").get,
    responseHeaders: own(Response.prototype, "headers").get,
    headersGet: Headers.prototype.get,
    blobSize: own(Blob.prototype, "size").get,
    blobType: own(Blob.prototype, "type").get,
    blobSlice: Blob.prototype.slice,
    FileReader: g.FileReader,
    readAsDataURL: FileReader.prototype.readAsDataURL,
    readerResult: own(FileReader.prototype, "result").get,
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
    URL: g.URL,
    urlProtocol: own(URL.prototype, "protocol").get,
    urlOrigin: own(URL.prototype, "origin").get,
    urlHref: own(URL.prototype, "href").get,
    setTimeout: g.setTimeout,
    clearTimeout: g.clearTimeout,
    queueMicrotask: g.queueMicrotask,
    stringify: JSON.stringify,
    random: Math.random,
    now: Date.now,
    Promise: g.Promise,
    WeakSet: g.WeakSet,
    Map: g.Map,
    Proxy: g.Proxy,
    defineProperty: Object.defineProperty,
    HTMLAnchorElement: g.HTMLAnchorElement,
    HTMLAreaElement: g.HTMLAreaElement,
    CustomEvent: g.CustomEvent,
    push: Array.prototype.push,
    location: g.location,
    getRootNode: Node.prototype.getRootNode,
  };
  const setOf = (Kind) => new Kind();
  const weakAdd = WeakSet.prototype.add;
  const weakHas = WeakSet.prototype.has;
  const mapGet = Map.prototype.get;
  const mapSet = Map.prototype.set;
  const mapDelete = Map.prototype.delete;
  const call = (fn, self, args = []) => apply(fn, self, args);

  call(native.dispatch, g, [
    new native.CustomEvent(CHANNEL, { detail: { off: true } }),
  ]);

  let armed = true;
  let onClick = null;
  let polled = false;
  let poller = null;
  let idle = 0;
  let outbox = [];
  const handled = setOf(native.WeakSet);
  const bypass = setOf(native.WeakSet);
  const waiting = setOf(native.Map);

  const flush = () => {
    if (!poller || (armed && outbox.length === 0)) return;
    const resolve = poller;
    const messages = armed ? outbox : "off";
    poller = null;
    outbox = [];
    call(native.clearTimeout, g, [idle]);
    resolve(messages);
  };

  const onChannel = (event) => {
    const detail = call(native.detail, event);
    if (!detail || typeof detail !== "object" || !detail.off) return;
    armed = false;
    call(native.remove, g, [CHANNEL, onChannel, true]);
    call(native.remove, g, [KEY, onPoll, true]);
    call(native.remove, g, [RELAY, onRelay, true]);
    if (onClick) call(native.remove, g, ["click", onClick, false]);
    flush();
  };

  const onPoll = (event) => {
    const detail = call(native.detail, event);
    if (
      !detail ||
      typeof detail !== "object" ||
      typeof detail.resolve !== "function"
    )
      return;
    call(native.stopImmediatePropagation, event);
    detail.taken = true;
    polled = true;
    if (poller) {
      const stale = poller;
      poller = null;
      call(native.clearTimeout, g, [idle]);
      stale([]);
    }
    const answers = detail.answers;
    for (let index = 0; answers && index < answers.length; index += 1) {
      const answer = answers[index];
      const resolve = answer && call(mapGet, waiting, [answer.id]);
      if (!resolve) continue;
      call(mapDelete, waiting, [answer.id]);
      resolve(answer);
    }
    poller = detail.resolve;
    idle = call(native.setTimeout, g, [
      () => {
        if (!poller) return;
        const resolve = poller;
        poller = null;
        resolve([]);
      },
      IDLE,
    ]);
    flush();
  };

  call(native.add, g, [CHANNEL, onChannel, true]);
  call(native.add, g, [KEY, onPoll, true]);

  const ask = (message, ms) =>
    new native.Promise((resolve) => {
      const timer = call(native.setTimeout, g, [
        () => {
          call(mapDelete, waiting, [message.id]);
          resolve(null);
        },
        ms,
      ]);
      call(mapSet, waiting, [
        message.id,
        (detail) => {
          call(native.clearTimeout, g, [timer]);
          resolve(detail);
        },
      ]);
      call(native.push, outbox, [message]);
      flush();
    });

  const base64 = (blob) =>
    new native.Promise((resolve, reject) => {
      const reader = new native.FileReader();
      call(native.add, reader, [
        "load",
        () => {
          const text = call(native.readerResult, reader);
          resolve(text.slice(text.indexOf(",") + 1));
        },
      ]);
      call(native.add, reader, [
        "error",
        () => reject(new Error("read failed")),
      ]);
      call(native.readAsDataURL, reader, [blob]);
    });

  const isAnchor = (node) =>
    node instanceof native.HTMLAnchorElement ||
    node instanceof native.HTMLAreaElement;

  const planFor = (anchor) => {
    if (!call(native.hasAttribute, anchor, ["download"])) return null;
    const raw = call(native.getAttribute, anchor, ["href"]);
    if (raw === null) return null;
    let url;
    try {
      url = new native.URL(raw, call(native.baseURI, anchor));
    } catch {
      return null;
    }
    const scheme = call(native.urlProtocol, url);
    // location is unforgeable: the page cannot redefine its origin.
    const here = native.location.origin;
    const sameOrigin =
      (scheme === "http:" || scheme === "https:") &&
      call(native.urlOrigin, url) === here;
    // Chrome ignores `download` on a cross-origin link and navigates instead;
    // the service catches that one if the response is a download.
    if (scheme !== "blob:" && scheme !== "data:" && !sameOrigin) return null;
    return {
      href: call(native.urlHref, url),
      name: call(native.getAttribute, anchor, ["download"]) || "",
      anchor,
    };
  };

  const nativeDownload = (href, name, blobUrl) => {
    const doc = g.document;
    const anchor = call(native.createElement, doc, ["a"]);
    call(native.setAttribute, anchor, ["href", blobUrl || href]);
    call(native.setAttribute, anchor, ["download", name]);
    call(weakAdd, bypass, [anchor]);
    call(native.click, anchor);
    if (blobUrl) {
      call(native.setTimeout, g, [
        () => call(native.revokeObjectURL, URL, [blobUrl]),
        60_000,
      ]);
    }
  };

  const transfer = async (plan, response) => {
    let blob;
    let disposition = "";
    try {
      const fetched = await response;
      const scheme = plan.href.slice(0, 5);
      if (
        scheme !== "blob:" &&
        scheme !== "data:" &&
        !call(native.responseOk, fetched)
      ) {
        throw new Error("not ok");
      }
      disposition =
        call(native.headersGet, call(native.responseHeaders, fetched), [
          "content-disposition",
        ]) || "";
      blob = await call(native.responseBlob, fetched);
    } catch {
      nativeDownload(plan.href, plan.name);
      return;
    }
    const size = call(native.blobSize, blob);
    const id = `${call(native.now, Date)}-${call(native.random, Math).toString(36).slice(2)}`;
    let answer = await ask(
      {
        t: "begin",
        id,
        url: plan.href,
        name: plan.name,
        mime: call(native.blobType, blob),
        size,
        disposition,
      },
      4_000,
    );
    if (!answer || !answer.ok) {
      nativeDownload(
        plan.href,
        plan.name,
        call(native.createObjectURL, URL, [blob]),
      );
      return;
    }
    let misses = 0;
    for (;;) {
      if (answer.done) return;
      const at = answer.want;
      if (typeof at !== "number" || at < 0 || at > size) break;
      let next;
      if (at === size) {
        next = await ask({ t: "end", id }, 30_000);
      } else {
        let data;
        try {
          data = await base64(
            call(native.blobSlice, blob, [at, Math.min(size, at + CHUNK)]),
          );
        } catch {
          void ask(
            { t: "abort", id, error: "The page could not read the file" },
            1_000,
          );
          break;
        }
        next = await ask({ t: "chunk", id, at, data }, 15_000);
      }
      if (next && next.error) break;
      if (next) {
        misses = 0;
        answer = next;
      } else if (++misses > 3) {
        break;
      }
    }
    nativeDownload(
      plan.href,
      plan.name,
      call(native.createObjectURL, URL, [blob]),
    );
  };

  const relayTo = () => {
    let frame = g;
    for (let depth = 0; depth < 16; depth += 1) {
      let parent;
      try {
        parent = frame.parent;
      } catch {
        return null;
      }
      if (!parent || parent === frame) return null;
      frame = parent;
      try {
        if (frame.location.origin !== native.location.origin) continue;
        return frame;
      } catch {}
    }
    return null;
  };

  const relay = (plan, response) => {
    const target = relayTo();
    if (!target) return false;
    const detail = { plan, response, taken: false };
    try {
      call(native.dispatch, target, [
        new native.CustomEvent(RELAY, { detail }),
      ]);
    } catch {
      return false;
    }
    return detail.taken === true;
  };

  const onRelay = (event) => {
    const detail = call(native.detail, event);
    if (!detail || typeof detail !== "object" || !detail.plan || !armed) return;
    call(native.stopImmediatePropagation, event);
    if (polled) {
      detail.taken = true;
      void transfer(detail.plan, detail.response);
    } else if (relay(detail.plan, detail.response)) {
      detail.taken = true;
    }
  };
  call(native.add, g, [RELAY, onRelay, true]);

  const deliver = (plan, response) => {
    if (polled || g === g.top) {
      void transfer(plan, response);
      return true;
    }
    return relay(plan, response);
  };

  let stripped = null;
  const restore = () => {
    if (!stripped) return;
    const [anchor, href] = stripped;
    stripped = null;
    call(native.setAttribute, anchor, ["href", href]);
  };

  const take = (event, anchor) => {
    if (!armed || call(weakHas, handled, [event])) return;
    call(weakAdd, handled, [event]);
    if (
      call(native.type, event) !== "click" ||
      call(native.defaultPrevented, event)
    )
      return;
    if (call(weakHas, bypass, [anchor])) return;
    if (
      "button" in event &&
      (call(native.button, event) !== 0 ||
        call(native.ctrlKey, event) ||
        call(native.metaKey, event) ||
        call(native.shiftKey, event) ||
        call(native.altKey, event))
    ) {
      return;
    }
    const plan = planFor(anchor);
    if (!plan) return;
    // Fetch now: pages often revoke the blob URL right after click().
    let response;
    try {
      response = call(native.fetch, g, [plan.href, { credentials: "include" }]);
    } catch {
      return;
    }
    if (!deliver({ href: plan.href, name: plan.name }, response)) return;
    if (call(native.cancelable, event)) {
      call(native.preventDefault, event);
    } else {
      // An uncancelable synthetic click still follows the link unless it has
      // no href when the dispatch ends.
      restore();
      stripped = [anchor, call(native.getAttribute, anchor, ["href"])];
      call(native.removeAttribute, anchor, ["href"]);
      call(native.queueMicrotask, g, [restore]);
    }
  };

  const anchorOf = (event) => {
    const path = call(native.composedPath, event);
    for (let index = 0; index < path.length; index += 1) {
      const node = path[index];
      if (isAnchor(node)) return node;
    }
    return null;
  };

  onClick = (event) => {
    const anchor = anchorOf(event);
    if (anchor) take(event, anchor);
  };
  call(native.add, g, ["click", onClick, false]);

  const isClick = (event) => {
    try {
      return call(native.type, event) === "click";
    } catch {
      return false;
    }
  };

  // A click on an anchor outside the document (or one that cannot leave its
  // shadow root) never reaches window, so the anchor gets a listener of its
  // own for that one dispatch, added after the page's.
  const guarded = (method, picksEvent) => {
    const original = method.owner[method.name];
    const proxy = new native.Proxy(original, {
      apply(target, self, args) {
        if (!armed || !isAnchor(self) || (picksEvent && !isClick(args[0]))) {
          return apply(target, self, args);
        }
        let listener = null;
        if (
          call(native.getRootNode, self) !== call(native.ownerDocument, self)
        ) {
          listener = (event) => take(event, self);
          call(native.add, self, ["click", listener, false]);
        }
        try {
          return apply(target, self, args);
        } finally {
          if (listener) call(native.remove, self, ["click", listener, false]);
          restore();
        }
      },
    });
    native.defineProperty(method.owner, method.name, {
      ...own(method.owner, method.name),
      value: proxy,
    });
  };
  guarded({ owner: HTMLElement.prototype, name: "click" }, false);
  guarded({ owner: EventTargetProto, name: "dispatchEvent" }, true);
})();
