/**
 * Firefox has no `chrome.debugger`. This answers the debugger methods Stella's
 * browser service uses with what a Firefox extension can do: a content script
 * per frame (agent.js) for the page itself, and browser.* for navigation,
 * screenshots and network.
 *
 * Every child frame is its own debugger session, as Chrome does for
 * cross-origin frames; a content script never reaches outside its own frame.
 */
import { NetworkWatch } from "./network.js";

const api = globalThis.browser;
const AGENT = "/firefox/agent.js";
const NAVIGATION_COMMIT_MS = 25_000;
const PAGE_ARRIVES_MS = 5_000;
const ERROR_REPORT_MS = 300;
const ABORT_SETTLES_MS = 800;
/**
 * NS_BINDING_ABORTED: a download, but also the page being left, or the same
 * address moving to another process. A real arrival follows those shortly.
 */
const ABORTED = /2152398850/;
const CONTEXT_GONE = "Cannot find context with specified id";
const NO_RECEIVER = /Receiving end does not exist|Could not establish connection/i;

const emitter = () => {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    hasListener: (listener) => listeners.has(listener),
    emit: (...args) => {
      for (const listener of listeners) {
        try {
          listener(...args);
        } catch (error) {
          console.error("[debugger] listener failed:", error);
        }
      }
    },
  };
};

const onEvent = emitter();
const onDetach = emitter();
/** tabId → Session */
const attached = new Map();

const frameName = (tabId, frameId) => `T${tabId}F${frameId}`;
const frameNumber = (tabId, name) => {
  const prefix = `T${tabId}F`;
  if (typeof name !== "string" || !name.startsWith(prefix)) return null;
  const id = Number(name.slice(prefix.length));
  return Number.isInteger(id) ? id : null;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const toBase64 = (dataUrl) => dataUrl.slice(dataUrl.indexOf(",") + 1);

class Session {
  constructor(tabId) {
    this.tabId = tabId;
    /** frameId → { loader, url, parent } */
    this.frames = new Map();
    /** debugger context id → { frameId, loader, main } */
    this.contexts = new Map();
    this.nextContext = 1;
    this.scripts = new Map();
    this.nextScript = 1;
    this.announced = new Set();
    this.attachFrames = new Set();
    this.console = false;
    this.pendingLoader = null;
    this.committed = emitter();
    this.input = Promise.resolve();
    this.network = new NetworkWatch(tabId, {
      emit: (frameId, method, params) => this.emit(frameId, method, params),
      frameName: (frameId) => frameName(tabId, frameId),
      loaderOf: (frameId) => this.frames.get(frameId)?.loader ?? "",
    });
  }

  emit(frameId, method, params) {
    const known = frameId === 0 || this.announced.has(frameId);
    const source = known && frameId !== 0
      ? { tabId: this.tabId, sessionId: frameName(this.tabId, frameId) }
      : { tabId: this.tabId };
    onEvent.emit(source, method, params);
  }

  async readFrames() {
    const frames = (await api.webNavigation.getAllFrames({ tabId: this.tabId })) ?? [];
    const seen = new Set();
    for (const { frameId, parentFrameId, url } of frames) {
      seen.add(frameId);
      const known = this.frames.get(frameId);
      if (known) {
        known.parent = parentFrameId;
        // Address changes inside a document keep its loader.
        known.url = url;
      } else {
        this.frames.set(frameId, { loader: crypto.randomUUID(), url, parent: parentFrameId });
      }
    }
    for (const frameId of [...this.frames.keys()]) {
      if (frameId !== 0 && !seen.has(frameId)) this.dropFrame(frameId);
    }
    if (!this.frames.has(0)) {
      const tab = await api.tabs.get(this.tabId);
      this.frames.set(0, { loader: crypto.randomUUID(), url: tab.url ?? "", parent: -1 });
    }
  }

  dropFrame(frameId) {
    this.frames.delete(frameId);
    if (!this.announced.delete(frameId)) return;
    onEvent.emit({ tabId: this.tabId }, "Target.detachedFromTarget", {
      sessionId: frameName(this.tabId, frameId),
      targetId: frameName(this.tabId, frameId),
    });
  }

  describeFrame(frameId) {
    const frame = this.frames.get(frameId);
    const parent = frame && frame.parent >= 0 ? frameName(this.tabId, frame.parent) : null;
    return {
      id: frameName(this.tabId, frameId),
      ...(parent ? { parentId: parent } : {}),
      loaderId: frame?.loader ?? "",
      url: frame?.url ?? "",
      securityOrigin: "",
      mimeType: "text/html",
    };
  }

  announceChildren(parentId) {
    for (const [frameId, frame] of this.frames) {
      if (frame.parent !== parentId || this.announced.has(frameId)) continue;
      this.announced.add(frameId);
      const name = frameName(this.tabId, frameId);
      const source = parentId === 0
        ? { tabId: this.tabId }
        : { tabId: this.tabId, sessionId: frameName(this.tabId, parentId) };
      onEvent.emit(source, "Target.attachedToTarget", {
        sessionId: name,
        targetInfo: { targetId: name, type: "iframe", title: "", url: frame.url, attached: true },
        waitingForDebugger: false,
      });
    }
  }

  async inject(frameId) {
    const script = { file: AGENT, frameId, matchAboutBlank: true, runAt: "document_start" };
    const deadline = Date.now() + PAGE_ARRIVES_MS;
    try {
      // Between two pages there is briefly no document an extension may enter.
      for (;;) {
        try {
          await api.tabs.executeScript(this.tabId, script);
          break;
        } catch (error) {
          const { status } = await api.tabs.get(this.tabId);
          if (status !== "loading" || Date.now() > deadline) throw error;
          await sleep(30);
        }
      }
    } catch (error) {
      const url = this.frames.get(frameId)?.url || "this page";
      throw new Error(
        `Firefox does not let extensions work on this page (${url}): ${error?.message || error}`,
      );
    }
    await this.message(frameId, "start", {
      console: this.console,
      scripts: [...this.scripts].map(([id, source]) => ({ id, source })),
    });
  }

  message(frameId, op, args) {
    return api.tabs.sendMessage(this.tabId, { stellaAgent: op, tabId: this.tabId, args }, { frameId });
  }

  /** One call into a frame. It is only sent again when no script was there to get it. */
  async call(frameId, op, args = {}) {
    let answer;
    try {
      answer = await this.message(frameId, op, args);
    } catch (error) {
      if (!NO_RECEIVER.test(String(error?.message || error))) {
        throw new Error("Execution context was destroyed.");
      }
      await this.inject(frameId);
      try {
        answer = await this.message(frameId, op, args);
      } catch {
        throw new Error("Execution context was destroyed.");
      }
    }
    if (answer === undefined) throw new Error("Execution context was destroyed.");
    if (answer?.failed) throw new Error(answer.failed);
    return answer.ok ?? {};
  }

  context(frameId, main) {
    const loader = this.frames.get(frameId)?.loader;
    if (!loader) throw new Error("No frame for given id found");
    const id = this.nextContext++;
    this.contexts.set(id, { frameId, loader, main });
    return id;
  }

  /** The world a call names: no context is the page's own. */
  world(frameId, contextId) {
    if (contextId === undefined || contextId === null) return { frameId, main: true };
    const context = this.contexts.get(contextId);
    if (!context || this.frames.get(context.frameId)?.loader !== context.loader) {
      this.contexts.delete(contextId);
      throw new Error(CONTEXT_GONE);
    }
    return context;
  }

  async navigate(url) {
    const loader = crypto.randomUUID();
    const outcome = new Promise((resolve) => {
      const done = (result) => {
        this.committed.removeListener(done);
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => done({}), NAVIGATION_COMMIT_MS);
      this.committed.addListener(done);
    });
    this.pendingLoader = loader;
    this.arrived = false;
    this.goingTo = URL.canParse(url) ? new URL(url).href : url;
    try {
      await api.tabs.update(this.tabId, { url });
    } catch (error) {
      this.pendingLoader = null;
      this.committed.emit({});
      return { frameId: frameName(this.tabId, 0), errorText: String(error?.message || error) };
    }
    const { sameDocument, errorText } = await outcome;
    this.pendingLoader = null;
    const frameId = frameName(this.tabId, 0);
    if (errorText) return { frameId, loaderId: loader, errorText };
    return sameDocument ? { frameId } : { frameId, loaderId: loader };
  }

  onCommitted({ frameId, parentFrameId, url }) {
    const loader = (frameId === 0 && this.pendingLoader) || crypto.randomUUID();
    if (frameId === 0) {
      for (const child of [...this.frames.keys()]) if (child !== 0) this.dropFrame(child);
      this.contexts.clear();
    }
    this.frames.set(frameId, { loader, url, parent: parentFrameId });
    if (this.attachFrames.has(parentFrameId)) this.announceChildren(parentFrameId);
    if (frameId === 0) this.arrived = true;
    const ready = this.inject(frameId);
    this.emit(frameId, "Page.frameNavigated", { frame: this.describeFrame(frameId), type: "Navigation" });
    if (frameId !== 0) return void ready.catch(() => undefined);
    // Firefox reports its own error page as an arrival; only a script finds out.
    void ready.then(
      () => this.committed.emit({}),
      () => sleep(ERROR_REPORT_MS).then(() =>
        this.committed.emit({ errorText: `${url} could not be opened, or Firefox keeps extensions off it` })),
    );
  }

  async screenshot({ format = "png", quality, clip }) {
    if (format !== "png" && format !== "jpeg") format = "png";
    const metrics = await this.call(0, "metrics");
    const options = { format, ...(format === "jpeg" ? { quality: quality ?? 80 } : {}) };
    if (clip) {
      options.rect = { x: clip.x, y: clip.y, width: clip.width, height: clip.height };
      options.scale = (clip.scale ?? 1) * metrics.devicePixelRatio;
    }
    const image = await api.tabs.captureTab(this.tabId, options);
    return { data: toBase64(image) };
  }

  /** Input lands on the frame under the point, whatever its origin. */
  async pointer(frameId, op, params) {
    let at = { frameId, x: params.x, y: params.y };
    for (let depth = 0; depth < 16; depth += 1) {
      const result = await this.call(at.frameId, op, { ...params, x: at.x, y: at.y });
      if (!result.into) return result;
      at = result.into;
    }
    return {};
  }

  async keyboardFrame(frameId) {
    let current = frameId;
    for (let depth = 0; depth < 16; depth += 1) {
      const { frame } = await this.call(current, "focusedFrame");
      if (!Number.isInteger(frame) || frame < 0) return current;
      current = frame;
    }
    return current;
  }

  inOrder(step) {
    const run = this.input.then(step);
    this.input = run.catch(() => undefined);
    return run;
  }

  async dispatchInput(frameId, method, params) {
    try {
      if (method === "Input.dispatchMouseEvent" || method === "Input.dispatchDragEvent") {
        const op = method === "Input.dispatchMouseEvent" ? "mouse" : "drag";
        const { dragging } = await this.pointer(frameId, op, params);
        if (dragging) this.emit(frameId, "Input.dragIntercepted", { data: dragging });
        return {};
      }
      const target = await this.keyboardFrame(frameId);
      const op = method === "Input.insertText" ? "insertText" : "key";
      await this.call(target, op, params);
      return {};
    } catch (error) {
      // The page went to another one because of this very input.
      if (/Execution context was destroyed/.test(error.message)) return {};
      throw error;
    }
  }

  async send(frameId, method, params) {
    if (method.startsWith("Network.") || method.startsWith("Fetch.") || method.startsWith("IO.")) {
      return this.network.handle(frameId, method, params);
    }
    switch (method) {
      case "Page.enable":
      case "Page.disable":
      case "DOM.enable":
      case "DOM.disable":
      case "DOM.discardSearchResults":
      case "Overlay.enable":
      case "Overlay.disable":
      case "Overlay.highlightQuad":
      case "Overlay.hideHighlight":
      case "Emulation.setFocusEmulationEnabled":
      case "Page.setWebLifecycleState":
      case "Accessibility.enable":
      case "Accessibility.disable":
      // Dialogs are answered in the page; see agent.js.
      case "Page.handleJavaScriptDialog":
        return {};

      case "Page.getFrameTree":
        await this.readFrames();
        if (!this.frames.has(frameId)) throw new Error("Session with given id not found.");
        return { frameTree: { frame: this.describeFrame(frameId), childFrames: [] } };
      case "Target.setAutoAttach":
        if (params.autoAttach === false) {
          this.attachFrames.delete(frameId);
          return {};
        }
        await this.readFrames();
        this.attachFrames.add(frameId);
        this.announceChildren(frameId);
        return {};
      case "Page.createIsolatedWorld": {
        const frame = frameNumber(this.tabId, params.frameId);
        if (frame === null) throw new Error("No frame for given id found");
        if (!this.frames.has(frame)) await this.readFrames();
        return { executionContextId: this.context(frame, false) };
      }
      case "Page.navigate":
        return this.navigate(params.url);
      case "Page.reload":
        await api.tabs.reload(this.tabId, { bypassCache: params.ignoreCache === true });
        return {};
      case "Page.stopLoading":
        await this.call(0, "evaluate", { expression: "window.stop()", main: false, byValue: true });
        return {};
      case "Page.getNavigationHistory": {
        const tab = await api.tabs.get(this.tabId);
        return { currentIndex: 0, entries: [{ id: 0, url: tab.url ?? "", title: tab.title ?? "" }] };
      }
      case "Page.bringToFront": {
        const tab = await api.tabs.update(this.tabId, { active: true });
        await api.windows.update(tab.windowId, { focused: true });
        return {};
      }
      case "Page.getLayoutMetrics":
        return this.call(frameId, "metrics");
      case "Page.captureScreenshot":
        return this.screenshot(params);
      case "Page.addScriptToEvaluateOnNewDocument": {
        const identifier = String(this.nextScript++);
        this.scripts.set(identifier, params.source);
        if (params.runImmediately) {
          await this.readFrames();
          for (const id of this.frames.keys()) {
            await this.call(id, "script", { id: identifier, source: params.source }).catch(() => undefined);
          }
        }
        return { identifier };
      }
      case "Page.removeScriptToEvaluateOnNewDocument":
        this.scripts.delete(String(params.identifier));
        return {};

      case "Runtime.enable":
      case "Runtime.disable":
        this.console = method === "Runtime.enable";
        await this.readFrames();
        for (const id of this.frames.keys()) {
          await this.call(id, "console", { on: this.console }).catch(() => undefined);
        }
        return {};
      case "Runtime.evaluate": {
        const world = this.world(frameId, params.contextId);
        return this.call(world.frameId, "evaluate", {
          expression: params.expression,
          main: world.main,
          byValue: params.returnByValue === true,
          awaitPromise: params.awaitPromise === true,
          group: params.objectGroup,
        });
      }
      case "Runtime.callFunctionOn": {
        const world = params.objectId
          ? { frameId, main: false }
          : this.world(frameId, params.executionContextId);
        return this.call(world.frameId, "callFunction", {
          declaration: params.functionDeclaration,
          objectId: params.objectId,
          args: params.arguments ?? [],
          main: world.main,
          byValue: params.returnByValue === true,
          awaitPromise: params.awaitPromise === true,
          group: params.objectGroup,
        });
      }
      case "Runtime.getProperties":
        return this.call(frameId, "properties", { objectId: params.objectId });
      case "Runtime.releaseObject":
      case "Runtime.releaseObjectGroup":
        return this.call(frameId, "release", { objectId: params.objectId, group: params.objectGroup });

      case "DOM.getDocument":
      case "DOM.describeNode":
      case "DOM.resolveNode":
      case "DOM.getBoxModel":
      case "DOM.performSearch":
      case "DOM.getSearchResults":
      case "DOM.querySelector":
      case "DOM.querySelectorAll":
      case "DOM.focus":
      case "DOM.scrollIntoViewIfNeeded": {
        const frame = params.executionContextId !== undefined
          ? this.world(frameId, params.executionContextId).frameId
          : frameId;
        return this.call(frame, method, params);
      }
      case "DOM.getFrameOwner":
        return this.call(frameId, method, { frame: frameNumber(this.tabId, params.frameId) });
      case "DOM.setFileInputFiles":
        throw new Error(
          "Uploading files is not possible in Firefox or Zen: an extension there cannot read files from this computer. Nothing was uploaded. Ask the user to choose the file themselves.",
        );
      case "Accessibility.getFullAXTree":
        return this.call(frameId, method, {});

      case "Input.setInterceptDrags":
        return this.call(frameId, "interceptDrags", { on: params.enabled === true });
      case "Input.dispatchMouseEvent":
      case "Input.dispatchDragEvent":
      case "Input.dispatchKeyEvent":
      case "Input.insertText":
        return this.inOrder(() => this.dispatchInput(frameId, method, params));

      case "Page.printToPDF":
        throw new Error("Saving a page as PDF is not possible in Firefox or Zen without its own save window. Take a full-page screenshot instead.");
      default:
        throw new Error(`${method} is not available in Firefox`);
    }
  }

  async close() {
    this.network.close();
    for (const frameId of this.frames.keys()) {
      await this.message(frameId, "stop", {}).catch(() => undefined);
    }
  }
}

const sessionOf = (tabId) => {
  const session = attached.get(tabId);
  if (!session) throw new Error("Debugger is not attached to the tab with id: " + tabId + ".");
  return session;
};

export const firefoxDebugger = {
  onEvent,
  onDetach,
  async attach({ tabId }) {
    if (attached.has(tabId)) throw new Error("Another debugger is already attached to the tab with id: " + tabId + ".");
    const session = new Session(tabId);
    attached.set(tabId, session);
    try {
      await session.readFrames();
      // A page that is still opening has nothing to put a script in yet.
      const tab = await api.tabs.get(tabId);
      if (!/^about:blank$/.test(tab.url ?? "")) await session.inject(0);
    } catch (error) {
      attached.delete(tabId);
      session.network.close();
      throw error;
    }
  },
  async detach({ tabId }) {
    const session = sessionOf(tabId);
    attached.delete(tabId);
    await session.close();
  },
  async sendCommand({ tabId, sessionId }, method, params = {}) {
    const session = sessionOf(tabId);
    const frameId = sessionId ? frameNumber(tabId, sessionId) : 0;
    if (frameId === null || (frameId !== 0 && !session.frames.has(frameId))) {
      throw new Error("Session with given id not found.");
    }
    return session.send(frameId, method, params);
  },
  getTargets: async () =>
    [...attached.keys()].map((tabId) => ({ tabId, attached: true, type: "page" })),
};

const watch = (event, handle) =>
  event.addListener((details) => {
    const session = attached.get(details.tabId);
    if (session) handle(session, details);
  });

watch(api.webNavigation.onCommitted, (session, details) => session.onCommitted(details));
/** A new tab's empty page may finish after the page that took its place arrived. */
const leftBehind = (session, { frameId, url }) =>
  url === "about:blank" && session.frames.get(frameId)?.url !== url;
for (const [event, method] of [
  [api.webNavigation.onDOMContentLoaded, "Page.domContentEventFired"],
  [api.webNavigation.onCompleted, "Page.loadEventFired"],
]) {
  watch(event, (session, details) => {
    if (leftBehind(session, details)) return;
    session.emit(details.frameId, method, { timestamp: details.timeStamp / 1000 });
  });
}
watch(api.webNavigation.onErrorOccurred, (session, { frameId, url, error }) => {
  if (frameId !== 0) return;
  if (!ABORTED.test(error)) {
    session.committed.emit({ errorText: String(error || "net::ERR_FAILED") });
    return;
  }
  const { pendingLoader } = session;
  if (!pendingLoader || url !== session.goingTo) return;
  setTimeout(() => {
    if (session.pendingLoader === pendingLoader && !session.arrived) {
      session.committed.emit({ errorText: "net::ERR_ABORTED" });
    }
  }, ABORT_SETTLES_MS);
});
for (const event of [api.webNavigation.onHistoryStateUpdated, api.webNavigation.onReferenceFragmentUpdated]) {
  watch(event, (session, { frameId, url }) => {
    const frame = session.frames.get(frameId);
    if (frame) frame.url = url;
    session.emit(frameId, "Page.navigatedWithinDocument", { frameId: frameName(session.tabId, frameId), url });
    if (frameId === 0) session.committed.emit({ sameDocument: true });
  });
}
api.tabs.onRemoved.addListener((tabId) => {
  const session = attached.get(tabId);
  if (!session) return;
  attached.delete(tabId);
  session.network.close();
  onDetach.emit({ tabId }, "target_closed");
});

/** What a frame's agent has to say without being asked. */
api.runtime.onMessage.addListener((message, sender) => {
  if (!message?.stellaEvent || !sender.tab) return undefined;
  const session = attached.get(sender.tab.id);
  if (!session) return undefined;
  if (message.stellaEvent === "open") {
    if (!/^https?:/i.test(message.url)) return undefined;
    return api.tabs
      .create({
        url: message.url,
        active: false,
        openerTabId: sender.tab.id,
        windowId: sender.tab.windowId,
        cookieStoreId: sender.tab.cookieStoreId,
      })
      .then(() => sleep(0));
  }
  if (message.stellaEvent === "tick") return sleep(message.ms);
  if (message.stellaEvent === "event") session.emit(sender.frameId, message.method, message.params);
  return undefined;
});
