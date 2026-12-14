// Shared by the kit VM and native Rune sandbox. Only call() crosses to the host.
const hidden = (target, name, value) => Object.defineProperty(target, name, { value, enumerable: false });

function viewCapabilities(call, guard) {
  function response(reply) {
    const status = reply.status;
    const body = typeof reply.body === "string" ? reply.body : "";
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: reply.statusText || "",
      headers: reply.headers || {},
      url: reply.url,
      text: () => Promise.resolve(body),
      json: () => Promise.resolve(JSON.parse(body)),
    };
  }

  const toBase64 = (bytes) => {
    if (typeof bytes.toBase64 === "function") return bytes.toBase64();
    const parts = [];
    for (let i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 8192))));
    return btoa(parts.join(""));
  };
  const fromBase64 = (text) => {
    if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(text);
    const s = atob(text);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  };

  const fileIds = new Map();
  const rememberFile = (key, id) => {
    if (typeof key !== "string" || !key) return;
    fileIds.delete(key);
    fileIds.set(key, id);
    if (fileIds.size > 2000) fileIds.delete(fileIds.keys().next().value);
  };

  function pickedFile(reply) {
    if (!reply || typeof reply !== "object") return null;
    const file = {};
    for (const k in reply) if (k !== "id") file[k] = reply[k];
    const id = reply.id;
    rememberFile(reply.src, id);
    rememberFile(reply.path, id);
    const read = () => call("file.read", [id]);
    hidden(file, "$file", id);
    hidden(file, "base64", read);
    hidden(file, "bytes", () => read().then(fromBase64));
    return file;
  }

  function fileContent(content) {
    if (content instanceof Uint8Array) return { $bytes: toBase64(content) };
    if (content && typeof content === "object" && !Array.isArray(content)) {
      if (typeof content.$file === "string") return { $file: content.$file };
      const known = (typeof content.src === "string" && fileIds.get(content.src)) || (typeof content.path === "string" && fileIds.get(content.path));
      if (known) return { $file: known };
      if (typeof content.name === "string" && typeof content.size === "number") {
        if (typeof content.dataUrl === "string") return content.dataUrl;
        if (typeof content.text === "string") return content.text;
      }
    }
    return content;
  }
  const fileName = (content, fallback) => (content && typeof content === "object" && typeof content.name === "string" && content.name ? content.name : fallback);

  function playSound(sound, options) {
    return call("sound.play", [sound === undefined || sound === null ? "chime" : sound, options || {}]).then(
      () => undefined,
      () => undefined,
    );
  }
  const sound = (s, options) => playSound(s, options);
  sound.play = playSound;

  function askImage(image) {
    if (image instanceof Uint8Array) return { $bytes: toBase64(image) };
    if (image && typeof image === "object") {
      if (typeof image.dataUrl === "string") return image.dataUrl;
      if (typeof image.src === "string") return image.src;
      if (typeof image.url === "string") return image.url;
      if (typeof image.uri === "string") return image.uri;
    }
    return image;
  }

  function ask(prompt, options) {
    const o = options && typeof options === "object" && !Array.isArray(options) ? options : typeof options === "string" ? { system: options } : {};
    const onStream = typeof o.onStream === "function" ? o.onStream : typeof o.onText === "function" ? o.onText : typeof o.onPartial === "function" ? o.onPartial : null;
    const onDelta = typeof o.onDelta === "function" ? o.onDelta : typeof o.onChunk === "function" ? o.onChunk : typeof o.onToken === "function" ? o.onToken : null;
    const send = {};
    for (const key in o) if (typeof o[key] !== "function" && key !== "signal") send[key] = o[key];
    if (o.images !== undefined || o.image !== undefined) {
      const given = o.images !== undefined ? o.images : o.image;
      send.images = (Array.isArray(given) ? given : [given]).map(askImage);
      delete send.image;
    }
    const streaming = Boolean(onStream || onDelta);
    if (streaming) send.stream = true;
    let text = "";
    let streamed = false;
    const tell = (all, delta, partial) => {
      if (onStream) guard("event", () => onStream(all, delta, partial));
      if (onDelta && delta) guard("event", () => onDelta(delta, all));
    };
    const progress = streaming
      ? (v) => {
          if (!v || typeof v !== "object") return;
          streamed = true;
          const delta = typeof v.delta === "string" ? v.delta : "";
          text = typeof v.text === "string" ? v.text : text + delta;
          tell(text, delta, v.partial);
        }
      : undefined;
    return call("ask", [String(prompt === undefined || prompt === null ? "" : prompt), send], progress).then((value) => {
      if (streaming && !streamed) {
        const all = typeof value === "string" ? value : JSON.stringify(value);
        tell(all, all, typeof value === "string" ? undefined : value);
      }
      return value;
    });
  }

  function folderHandle(reply) {
    if (!reply || typeof reply !== "object") return null;
    const folder = {};
    for (const k in reply) folder[k] = reply[k];
    const id = reply.id;
    const op = (name, args) => call("folder", [id, name].concat(args));
    const rel = (path) => (path === undefined || path === null ? "" : String(path));
    hidden(folder, "list", (path, options) => {
      if (path && typeof path === "object") return op("list", ["", path]);
      return op("list", [rel(path), options || {}]);
    });
    hidden(folder, "stat", (path) => op("stat", [rel(path)]));
    hidden(folder, "exists", (path) => op("stat", [rel(path)]).then((entry) => entry !== null));
    hidden(folder, "readText", (path) => op("readText", [rel(path)]));
    hidden(folder, "readBytes", (path) => op("readBytes", [rel(path)]).then(fromBase64));
    hidden(folder, "file", (path, options) => op("file", [rel(path), options || {}]).then(pickedFile));
    hidden(folder, "writeText", (path, text) => op("writeText", [rel(path), String(text === undefined || text === null ? "" : text)]));
    hidden(folder, "writeBytes", (path, content) => op("writeBytes", [rel(path), fileContent(content)]));
    hidden(folder, "mkdir", (path) => op("mkdir", [rel(path)]));
    const move = (from, to, options) => op("move", [rel(from), rel(to), options || {}]);
    hidden(folder, "move", move);
    hidden(folder, "rename", move);
    hidden(folder, "copy", (from, to, options) => op("copy", [rel(from), rel(to), options || {}]));
    hidden(folder, "remove", (path, options) => {
      const how = { permanently: !!(options && options.permanently) };
      return Array.isArray(path) ? op("removeMany", [path.map(rel), how]) : op("remove", [rel(path), how]);
    });
    return folder;
  }

  function record(options) {
    const o = options && typeof options === "object" ? options : {};
    const onLevel = typeof o.onLevel === "function" ? o.onLevel : null;
    const onState = typeof o.onState === "function" ? o.onState : null;
    const send = {};
    if (typeof o.maxSeconds === "number") send.maxSeconds = o.maxSeconds;
    return new Promise((resolve, reject) => {
      let recorder = null;
      const setState = (state) => {
        if (!recorder || recorder.state === state) return;
        recorder.state = state;
        if (onState) guard("event", () => onState(state));
      };
      const progress = (v) => {
        if (!v || typeof v !== "object") return;
        if (v.started && !recorder) {
          const id = v.id;
          const control = (name) => call("record.control", [id, name]).then(() => undefined);
          recorder = {
            state: "recording",
            ms: 0,
            pause: () => control("pause"),
            resume: () => control("resume"),
            stop: () => control("stop").then(() => done),
            cancel: () => control("cancel").then(() => done).then(() => undefined),
          };
          hidden(recorder, "done", done);
          resolve(recorder);
          return;
        }
        if (!recorder) return;
        if (typeof v.ms === "number") recorder.ms = v.ms;
        if (typeof v.state === "string") setState(v.state);
        if (typeof v.level === "number" && onLevel) guard("event", () => onLevel(v.level, recorder.ms));
      };
      const done = call("record", [send], progress).then(
        (reply) => {
          setState("stopped");
          return reply ? pickedFile(reply) : null;
        },
        (error) => {
          setState("stopped");
          throw error;
        },
      );
      done.then(
        () => {
          if (!recorder) resolve(null);
        },
        (error) => {
          if (!recorder) reject(error);
        },
      );
      done.catch(() => undefined);
    });
  }

  function transcribe(audio, options) {
    return call("transcribe", [audioContent(audio), options && typeof options === "object" ? options : {}]);
  }
  function audioContent(audio) {
    if (typeof ArrayBuffer === "function" && audio instanceof ArrayBuffer) return { $bytes: toBase64(new Uint8Array(audio)) };
    if (audio && typeof audio === "object" && !(audio instanceof Uint8Array) && typeof audio.$file !== "string" && typeof audio.dataUrl !== "string" && typeof audio.src === "string" && /^(stella:\/\/drive\/|https?:\/\/)/i.test(audio.src)) return audio.src;
    return fileContent(audio);
  }

  return {
    fetch: (url, init) => call("fetch", [String(url), init || {}]).then(response),
    clipboard: {
      writeText: (text) => call("clipboard.writeText", [String(text)]),
      readText: () => call("clipboard.readText", []),
    },
    openUrl: (url) => call("openUrl", [String(url)]),
    notify: (title, options) => call("notify", [String(title), options || {}]),
    haptic: (kind) => call("haptic", [kind || "light"]).catch(() => undefined),
    share: (content) => call("share", [content]),
    pickFile: (options) =>
      call("pickFile", [options || {}, false]).then((reply) => (Array.isArray(reply) ? reply.map(pickedFile).filter(Boolean) : pickedFile(reply))),
    pickFiles: (options) => call("pickFile", [options || {}, true]).then((reply) => (Array.isArray(reply) ? reply : reply ? [reply] : []).map(pickedFile).filter(Boolean)),
    saveFile: (name, content, options) => {
      if (content === undefined && name && typeof name === "object") return call("saveFile", [fileName(name, "file"), fileContent(name), options || {}]);
      return call("saveFile", [String(name), fileContent(content), options || {}]);
    },
    keepFile: (content, options) => {
      const o = options && typeof options === "object" ? options : typeof options === "string" ? { name: options } : {};
      return call("keepFile", [fileContent(content), { ...o, name: o.name ? String(o.name) : fileName(content, "") }]);
    },
    removeFile: (src) => call("removeFile", [src && typeof src === "object" ? src.src : src]),
    sound,
    ask,
    send: (message) => call("send", [message]),
    location: () => call("location", []),
    helper: () => call("helper.url", []),
    pickFolder: () => call("pickFolder", []).then(folderHandle),
    folders: () => call("folders", []).then((list) => (Array.isArray(list) ? list.map(folderHandle).filter(Boolean) : [])),
    record,
    transcribe,
  };
}
