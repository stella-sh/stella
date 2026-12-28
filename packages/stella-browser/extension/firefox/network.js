/**
 * Network and Fetch debugger domains for one tab, from Firefox's webRequest.
 * Nothing listens until a domain is turned on, and only to this tab.
 */
const api = globalThis.browser;

const TYPES = {
  main_frame: "Document",
  sub_frame: "Document",
  script: "Script",
  stylesheet: "Stylesheet",
  image: "Image",
  imageset: "Image",
  font: "Font",
  media: "Media",
  xmlhttprequest: "XHR",
  websocket: "WebSocket",
  ping: "Ping",
  beacon: "Ping",
  csp_report: "CSPViolationReport",
  web_manifest: "Manifest",
};
const BODY_TYPES = new Set(["main_frame", "sub_frame", "xmlhttprequest", "script", "stylesheet"]);
const MAX_ENTRIES = 1000;

const typeOf = (details) => TYPES[details.type] ?? "Other";
const seconds = (ms) => ms / 1000;
const headerRecord = (headers = []) => {
  const record = {};
  for (const { name, value, binaryValue } of headers) {
    const text = value ?? (binaryValue ? new TextDecoder().decode(new Uint8Array(binaryValue)) : "");
    record[name] = name in record ? `${record[name]}\n${text}` : text;
  }
  return record;
};
const headerList = (headers = []) =>
  Object.entries(headerRecord(headers)).map(([name, value]) => ({ name, value }));
const headerValue = (headers, name) =>
  headers?.find((header) => header.name.toLowerCase() === name)?.value ?? "";

const base64 = (bytes) => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(text);
};

const joined = (chunks) => {
  const whole = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    whole.set(new Uint8Array(chunk), at);
    at += chunk.byteLength;
  }
  return whole;
};

function postData(requestBody) {
  if (!requestBody) return undefined;
  if (requestBody.raw) {
    const chunks = requestBody.raw.map(({ bytes }) => bytes).filter(Boolean);
    return chunks.length ? new TextDecoder().decode(joined(chunks)) : undefined;
  }
  if (requestBody.formData) {
    const form = new URLSearchParams();
    for (const [name, values] of Object.entries(requestBody.formData)) {
      for (const value of values) form.append(name, value);
    }
    return form.toString();
  }
  return undefined;
}

/** Chrome's request patterns: `*` is any text, `?` any character. */
function patternTest({ urlPattern = "*", resourceType, requestStage = "Request" }) {
  const source = urlPattern
    .replace(/\\(.)|([.+^${}()|[\]\\])|(\*)|(\?)/g, (_, escaped, special, star) => {
      if (escaped) return escaped.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (special) return `\\${special}`;
      return star ? ".*" : ".";
    });
  const url = new RegExp(`^${source}$`, "s");
  return (details, stage) =>
    stage === requestStage &&
    (!resourceType || resourceType === typeOf(details) ||
      (resourceType === "Fetch" && details.type === "xmlhttprequest")) &&
    url.test(details.url);
}

/** Only answers that would be saved instead of shown are worth holding up. */
function looksLikeDownload({ type, statusCode, responseHeaders }) {
  if (type !== "main_frame" && type !== "sub_frame") return false;
  if (statusCode < 200 || statusCode >= 300) return false;
  const disposition = headerValue(responseHeaders, "content-disposition").split(";")[0].trim().toLowerCase();
  if (disposition === "attachment") return true;
  const mime = headerValue(responseHeaders, "content-type").split(";")[0].trim().toLowerCase();
  return mime !== "" && !/^(text|image|audio|video|multipart)\/|[/+](json|xml|pdf|javascript)$/.test(mime);
}

export class NetworkWatch {
  constructor(tabId, { emit, frameName, loaderOf }) {
    this.tabId = tabId;
    this.emit = emit;
    this.frameName = frameName;
    this.loaderOf = loaderOf;
    this.enabled = false;
    this.maxTotal = 16 * 1024 * 1024;
    this.maxBody = 4 * 1024 * 1024;
    this.kept = 0;
    /** requestId → { post, sent, chunks, body, size } */
    this.requests = new Map();
    this.patterns = [];
    this.paused = new Map();
    this.nextPause = 1;
    this.streams = new Map();
    this.removers = null;
  }

  sync() {
    const wanted = this.enabled || this.patterns.length > 0;
    if (!wanted) return this.unlisten();
    if (this.removers) return;
    const filter = { urls: ["<all_urls>"], tabId: this.tabId };
    this.removers = [];
    const listen = (event, handler, extra) => {
      const listener = handler.bind(this);
      event.addListener(listener, filter, extra);
      this.removers.push(() => event.removeListener(listener));
    };
    const { webRequest } = api;
    listen(webRequest.onBeforeRequest, this.before, ["blocking", "requestBody"]);
    listen(webRequest.onSendHeaders, this.sending, ["requestHeaders"]);
    listen(webRequest.onHeadersReceived, this.headers, ["blocking", "responseHeaders"]);
    listen(webRequest.onBeforeRedirect, this.redirect, ["responseHeaders"]);
    listen(webRequest.onResponseStarted, this.response, ["responseHeaders"]);
    listen(webRequest.onCompleted, this.completed, undefined);
    listen(webRequest.onErrorOccurred, this.failed, undefined);
  }

  unlisten() {
    for (const remove of this.removers ?? []) remove();
    this.removers = null;
  }

  close() {
    this.enabled = false;
    this.patterns = [];
    for (const { resume } of this.paused.values()) resume({});
    this.paused.clear();
    this.streams.clear();
    this.unlisten();
    this.requests.clear();
  }

  say(details, method, params) {
    if (this.enabled) this.emit(details.frameId, method, params);
  }

  entry(details) {
    let entry = this.requests.get(details.requestId);
    if (!entry) {
      entry = { sent: false, chunks: [], size: 0 };
      this.requests.set(details.requestId, entry);
      if (this.requests.size > MAX_ENTRIES) {
        const [oldest, dropped] = this.requests.entries().next().value;
        this.kept -= dropped.body?.length ?? 0;
        this.requests.delete(oldest);
      }
    }
    return entry;
  }

  before(details) {
    const entry = this.entry(details);
    entry.sent = false;
    entry.post = postData(details.requestBody);
    if (this.enabled && BODY_TYPES.has(details.type)) this.keepBody(details, entry);
    if (!this.patterns.some((test) => test(details, "Request"))) return undefined;
    return this.pause(details, {
      request: this.request(details, entry, []),
    });
  }

  keepBody({ requestId }, entry) {
    let filter;
    try {
      filter = api.webRequest.filterResponseData(requestId);
    } catch {
      return;
    }
    entry.chunks = [];
    entry.size = 0;
    entry.whole = new Promise((resolve) => {
      filter.ondata = ({ data }) => {
        filter.write(data);
        entry.size += data.byteLength;
        if (entry.size <= this.maxBody) entry.chunks.push(data);
        else entry.chunks = [];
      };
      filter.onstop = () => {
        filter.close();
        if (entry.size <= this.maxBody) {
          entry.body = joined(entry.chunks);
          this.kept += entry.body.length;
          this.trim();
        }
        entry.chunks = [];
        resolve();
      };
      filter.onerror = () => resolve();
    });
  }

  trim() {
    for (const entry of this.requests.values()) {
      if (this.kept <= this.maxTotal) return;
      if (!entry.body) continue;
      this.kept -= entry.body.length;
      entry.body = undefined;
    }
  }

  request({ url, method }, { post }, headers) {
    return {
      url,
      method,
      headers: headerRecord(headers),
      ...(post === undefined ? {} : { hasPostData: true, postData: post }),
      initialPriority: "Medium",
      referrerPolicy: "",
    };
  }

  announce(details, headers) {
    const entry = this.entry(details);
    if (entry.sent) return;
    entry.sent = true;
    const { redirected } = entry;
    entry.redirected = undefined;
    this.say(details, "Network.requestWillBeSent", {
      requestId: details.requestId,
      loaderId: this.loaderOf(details.frameId),
      documentURL: details.documentUrl ?? details.originUrl ?? details.url,
      request: this.request(details, entry, headers),
      timestamp: seconds(details.timeStamp),
      wallTime: seconds(details.timeStamp),
      initiator: { type: "other" },
      type: typeOf(details),
      frameId: this.frameName(details.frameId),
      ...(redirected ? { redirectResponse: redirected } : {}),
    });
    if (details.type === "websocket") {
      this.say(details, "Network.webSocketCreated", { requestId: details.requestId, url: details.url });
    }
  }

  sending(details) {
    this.announce(details, details.requestHeaders);
  }

  headers(details) {
    if (!looksLikeDownload(details)) return undefined;
    if (!this.patterns.some((test) => test(details, "Response"))) return undefined;
    return this.pause(details, {
      request: this.request(details, this.entry(details), []),
      responseStatusCode: details.statusCode,
      responseStatusText: "",
      responseHeaders: headerList(details.responseHeaders),
    });
  }

  answer(details) {
    return {
      url: details.url,
      status: details.statusCode,
      statusText: (details.statusLine ?? "").split(" ").slice(2).join(" "),
      headers: headerRecord(details.responseHeaders),
      mimeType: headerValue(details.responseHeaders, "content-type").split(";")[0].trim(),
      fromDiskCache: details.fromCache === true,
      remoteIPAddress: details.ip ?? "",
      protocol: "",
      encodedDataLength: 0,
      connectionReused: false,
      connectionId: 0,
      securityState: "unknown",
    };
  }

  redirect(details) {
    this.announce(details, []);
    const entry = this.entry(details);
    entry.redirected = this.answer(details);
    entry.sent = false;
  }

  response(details) {
    this.announce(details, []);
    this.say(details, "Network.responseReceived", {
      requestId: details.requestId,
      loaderId: this.loaderOf(details.frameId),
      timestamp: seconds(details.timeStamp),
      type: typeOf(details),
      response: this.answer(details),
      frameId: this.frameName(details.frameId),
    });
  }

  async completed(details) {
    const entry = this.entry(details);
    if (entry.whole) await entry.whole;
    this.say(details, "Network.loadingFinished", {
      requestId: details.requestId,
      timestamp: seconds(details.timeStamp),
      encodedDataLength: details.responseSize ?? entry.size,
    });
  }

  failed(details) {
    this.announce(details, []);
    this.say(details, "Network.loadingFailed", {
      requestId: details.requestId,
      timestamp: seconds(details.timeStamp),
      type: typeOf(details),
      errorText: details.error,
      canceled: /ABORT|BLOCKED/i.test(details.error ?? ""),
    });
  }

  pause(details, params) {
    const requestId = `pause-${this.nextPause++}`;
    return new Promise((resolve) => {
      this.paused.set(requestId, {
        details,
        resume: (answer) => {
          this.paused.delete(requestId);
          resolve(answer);
        },
      });
      this.emit(details.frameId, "Fetch.requestPaused", {
        requestId,
        networkId: details.requestId,
        frameId: this.frameName(details.frameId),
        resourceType: typeOf(details),
        ...params,
      });
    });
  }

  held(params) {
    const held = this.paused.get(params.requestId);
    if (!held) throw new Error("Invalid InterceptionId.");
    return held;
  }

  /** The answer again, with the user's cookies, so it can be saved whole. */
  async refetch({ url, method }) {
    if (method !== "GET") throw new Error("Only a download that is a plain link can be saved this way");
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) throw new Error(`The download answered ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  fulfill(held, { responseCode, responseHeaders = [], body = "" }) {
    if (responseCode >= 300 && responseCode < 400) {
      const location = responseHeaders.find(({ name }) => name.toLowerCase() === "location")?.value;
      if (location) return held.resume({ redirectUrl: new URL(location, held.details.url).href });
    }
    if (responseCode !== 200) {
      throw new Error("Firefox can only stand in for a request with status 200");
    }
    const mime = responseHeaders.find(({ name }) => name.toLowerCase() === "content-type")?.value ?? "text/plain";
    return held.resume({ redirectUrl: `data:${mime.replace(/\s/g, "")};base64,${body}` });
  }

  async handle(frameId, method, params) {
    switch (method) {
      case "Network.enable":
        this.maxTotal = params.maxTotalBufferSize ?? this.maxTotal;
        this.maxBody = params.maxResourceBufferSize ?? this.maxBody;
        this.enabled = true;
        this.sync();
        return {};
      case "Network.disable":
        if (frameId !== 0) return {};
        this.enabled = false;
        this.sync();
        return {};
      case "Network.getResponseBody": {
        const entry = this.requests.get(params.requestId);
        if (entry?.whole) await entry.whole;
        if (!entry?.body) throw new Error("No data found for resource with given identifier");
        try {
          return { body: new TextDecoder("utf-8", { fatal: true }).decode(entry.body), base64Encoded: false };
        } catch {
          return { body: base64(entry.body), base64Encoded: true };
        }
      }
      case "Network.getRequestPostData": {
        const post = this.requests.get(params.requestId)?.post;
        if (post === undefined) throw new Error("No post data available for the request");
        return { postData: post };
      }

      case "Fetch.enable":
        // One set of rules serves the whole tab; frames are sent the same ones.
        this.patterns = (params.patterns ?? [{}]).map(patternTest);
        this.sync();
        return {};
      case "Fetch.disable":
        this.patterns = [];
        for (const { resume } of [...this.paused.values()]) resume({});
        this.sync();
        return {};
      case "Fetch.continueRequest": {
        const held = this.held(params);
        held.resume(params.url && params.url !== held.details.url ? { redirectUrl: params.url } : {});
        return {};
      }
      case "Fetch.continueResponse":
        this.held(params).resume({});
        return {};
      case "Fetch.failRequest":
        this.held(params).resume({ cancel: true });
        return {};
      case "Fetch.fulfillRequest":
        this.fulfill(this.held(params), params);
        return {};
      case "Fetch.takeResponseBodyAsStream": {
        const bytes = await this.refetch(this.held(params).details);
        const stream = crypto.randomUUID();
        this.streams.set(stream, { bytes, at: 0 });
        return { stream };
      }
      case "Fetch.getResponseBody":
        return { body: base64(await this.refetch(this.held(params).details)), base64Encoded: true };
      case "IO.read": {
        const stream = this.streams.get(params.handle);
        if (!stream) throw new Error("Invalid stream handle");
        const chunk = stream.bytes.subarray(stream.at, stream.at + (params.size ?? 1024 * 1024));
        stream.at += chunk.length;
        return { data: base64(chunk), base64Encoded: true, eof: stream.at >= stream.bytes.length };
      }
      case "IO.close":
        this.streams.delete(params.handle);
        return {};
      default:
        throw new Error(`${method} is not available in Firefox`);
    }
  }
}
