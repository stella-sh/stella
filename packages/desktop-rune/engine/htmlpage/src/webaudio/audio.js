// Installed only for native WebGL pages. A source is compiled when it starts;
// its parameters remain live. Send other graphs to the browser, not a silent node.
(function (N, g) {
  "use strict";
  var rate = 48000, nextId = 1;
  function unsupported(what) {
    N.fail("audio " + what);
    throw new g.DOMException(what, "NotSupportedError");
  }
  function invalid(what) { throw new g.DOMException(what, "InvalidStateError"); }
  function finite(x) { x = +x; if (!Number.isFinite(x)) throw new TypeError("Expected a finite number"); return x; }
  function time(x) { x = finite(x); if (x < 0) throw new RangeError("Negative audio time"); return x; }
  function inherit(C, base) { C.prototype = Object.create(base.prototype); C.prototype.constructor = C; g[C.name] = C; }
  function prop(p, key, get, set) { Object.defineProperty(p, key, { configurable: true, enumerable: true, get: get, set: set }); }
  function rejectMethods(p, names) {
    names.split(" ").forEach(function (name) { p[name] = function () { unsupported(name); }; });
  }
  function handler(p, name) {
    prop(p, "on" + name, function () { return this._h && this._h[name] || null; }, function (fn) {
      (this._h || (this._h = {}))[name] = typeof fn === "function" ? fn : null;
    });
  }
  function emit(o, name) { o.dispatchEvent(new g.Event(name)); }
  function fireLater(o, name) { setTimeout(function () { emit(o, name); }, 0); }

  function AudioParam(context, index, initial) {
    this._context = context; this._index = index; this.defaultValue = this._value = initial;
    this._events = []; this._voice = 0;
  }
  g.AudioParam = AudioParam;
  var AP = AudioParam.prototype;
  AP._event = function (kind, v, at, tau) {
    v = finite(v); at = time(at); tau = time(tau);
    if (kind === 2 && v === 0) throw new RangeError("Zero exponential ramp endpoint");
    if (this._voice) N.audioParam(this._voice, this._index, kind, v, at, tau);
    else {
      if (this._events.length >= 1280) unsupported("automation limit");
      this._events.push(this._index, kind, v, at, tau);
    }
    return this;
  };
  prop(AP, "value", function () {
    var v = this._voice ? N.audioParam(this._voice, this._index, 5, 0, 0, 0) : undefined;
    return v === undefined ? this._value : v;
  }, function (v) { this._value = finite(v); this.setValueAtTime(this._value, this._context.currentTime); });
  AP.setValueAtTime = function (v, at) { return this._event(0, v, at, 0); };
  AP.linearRampToValueAtTime = function (v, at) { return this._event(1, v, at, 0); };
  AP.exponentialRampToValueAtTime = function (v, at) { return this._event(2, v, at, 0); };
  AP.setTargetAtTime = function (v, at, tau) { return this._event(3, v, at, tau); };
  AP.cancelScheduledValues = function (at) { return this._event(4, 0, at, 0); };
  rejectMethods(AP, "setValueCurveAtTime cancelAndHoldAtTime");

  function AudioBuffer(opts) {
    var n = +opts.length;
    if (+opts.sampleRate !== rate || (opts.numberOfChannels !== undefined && +opts.numberOfChannels !== 1) ||
        !Number.isInteger(n) || n <= 0 || n > 4194304) unsupported("buffer format");
    this.length = n; this.sampleRate = rate; this.duration = n / rate; this.numberOfChannels = 1;
    this._pcm = new Float32Array(n);
  }
  g.AudioBuffer = AudioBuffer;
  AudioBuffer.prototype.getChannelData = function (i) {
    if (+i !== 0) throw new g.DOMException("Channel index", "IndexSizeError");
    return this._pcm;
  };
  AudioBuffer.prototype.copyToChannel = function (src, i, offset) {
    offset = offset >>> 0;
    if (offset < this.length) this.getChannelData(i).set(src.subarray(0, this.length - offset), offset);
  };
  AudioBuffer.prototype.copyFromChannel = function (dest, i, offset) {
    offset = offset >>> 0; dest.set(this.getChannelData(i).subarray(offset, offset + dest.length));
  };

  function AudioNode(context) { g.EventTarget.call(this); this.context = context; this._next = null; this._active = false; }
  inherit(AudioNode, g.EventTarget);
  ["channelCount", "channelCountMode", "channelInterpretation"].forEach(function (name) {
    prop(AudioNode.prototype, name, function () { unsupported(name); }, function () { unsupported(name); });
  });
  AudioNode.prototype.connect = function (node, output, input) {
    if (!(node instanceof AudioNode) || this instanceof AudioDestinationNode || node instanceof AudioScheduledSourceNode ||
        output || input || this._active || (this._next && this._next !== node)) unsupported("node routing");
    if (node.context !== this.context) throw new g.DOMException("Different contexts", "InvalidAccessError");
    this._next = node; return node;
  };
  AudioNode.prototype.disconnect = function () { if (this._active) unsupported("live disconnect"); this._next = null; };
  function AudioDestinationNode(context) { AudioNode.call(this, context); }
  inherit(AudioDestinationNode, AudioNode);
  function GainNode(context, opts) {
    AudioNode.call(this, context); this.gain = new AudioParam(context, 0, 1);
    if (opts && opts.gain !== undefined) this.gain.value = opts.gain;
  }
  inherit(GainNode, AudioNode);
  function BiquadFilterNode(context, opts) {
    AudioNode.call(this, context); this.type = "lowpass";
    this.frequency = new AudioParam(context, 2, 350); this.Q = new AudioParam(context, 3, 1);
    if (opts) {
      if (opts.type !== undefined) this.type = opts.type;
      if (opts.frequency !== undefined) this.frequency.value = opts.frequency;
      if (opts.Q !== undefined) this.Q.value = opts.Q;
      if (opts.detune || opts.gain) unsupported("filter options");
    }
  }
  inherit(BiquadFilterNode, AudioNode);
  rejectMethods(BiquadFilterNode.prototype, "getFrequencyResponse");
  function AudioScheduledSourceNode(context) { AudioNode.call(this, context); this._id = nextId++; this._started = false; }
  inherit(AudioScheduledSourceNode, AudioNode);
  handler(AudioScheduledSourceNode.prototype, "ended");
  function OscillatorNode(context, opts) {
    AudioScheduledSourceNode.call(this, context); this.type = "sine"; this.frequency = new AudioParam(context, 1, 440);
    if (opts) {
      if (opts.type !== undefined) this.type = opts.type;
      if (opts.frequency !== undefined) this.frequency.value = opts.frequency;
      if (opts.detune || opts.periodicWave) unsupported("oscillator options");
    }
  }
  inherit(OscillatorNode, AudioScheduledSourceNode);
  rejectMethods(OscillatorNode.prototype, "setPeriodicWave");
  function AudioBufferSourceNode(context, opts) {
    AudioScheduledSourceNode.call(this, context); this.playbackRate = new AudioParam(context, 4, 1);
    this.buffer = opts && opts.buffer || null; this.loop = !!(opts && opts.loop);
    if (opts && opts.playbackRate !== undefined) this.playbackRate.value = opts.playbackRate;
    if (opts && (opts.detune || opts.loopStart || opts.loopEnd)) unsupported("buffer source options");
  }
  inherit(AudioBufferSourceNode, AudioScheduledSourceNode);
  function fixed(C, name) {
    prop(C.prototype, name, function () { return this["_" + name]; }, function (v) {
      if (this._active) unsupported("live " + name); this["_" + name] = v;
    });
  }
  fixed(AudioBufferSourceNode, "loop"); fixed(AudioBufferSourceNode, "buffer");
  ["loopStart", "loopEnd"].forEach(function (name) {
    prop(AudioBufferSourceNode.prototype, name, function () { return 0; }, function (v) { if (+v !== 0) unsupported("partial buffer loop"); });
  });
  fixed(OscillatorNode, "type"); fixed(BiquadFilterNode, "type");
  [AudioBufferSourceNode, OscillatorNode, BiquadFilterNode].forEach(function (C) {
    prop(C.prototype, "detune", function () { unsupported("detune"); });
  });
  prop(BiquadFilterNode.prototype, "gain", function () { unsupported("filter gain"); });
  var waves = [null, "sine", "triangle", "square", "sawtooth"], filters = [null, "bandpass", "lowpass", "highpass"];
  AudioScheduledSourceNode.prototype.start = function (when, offset, duration) {
    if (this._started || this.context._closed) invalid("Cannot start source");
    if (offset || duration !== undefined || this.loopStart || this.loopEnd) unsupported("partial buffer");
    var wave = 0, filter = 0, samples = new Uint8Array(0), params = [], path = [this], next = this._next;
    if (this instanceof OscillatorNode) {
      wave = waves.indexOf(this.type); if (wave < 1) unsupported("waveform"); params.push(this.frequency);
    } else {
      if (!(this.buffer instanceof AudioBuffer)) unsupported("buffer source");
      samples = new Uint8Array(this.buffer._pcm.buffer); params.push(this.playbackRate);
    }
    if (next instanceof BiquadFilterNode) {
      filter = filters.indexOf(next.type); if (filter < 1) unsupported("filter type");
      params.push(next.frequency, next.Q); path.push(next); next = next._next;
    }
    if (next instanceof GainNode) { params.push(next.gain); path.push(next); next = next._next; }
    if (next !== this.context.destination || path.some(function (n) { return n._used; })) unsupported("shared or non-linear processing graph");
    var events = [];
    params.forEach(function (p) { events = events.concat(p._events); });
    N.audioVoice(this._id, wave, !!this.loop, when === undefined ? 0 : time(when), filter, samples, new Uint8Array(new Float64Array(events).buffer));
    this._started = true;
    var self = this;
    path.forEach(function (n) { n._used = n._active = true; });
    params.forEach(function (p) { p._voice = self._id; p._events = []; });
    function check() {
      if (!self.context._closed && N.audioAlive(self._id)) { setTimeout(check, 50); return; }
      path.forEach(function (n) { n._active = false; });
      params.forEach(function (p) { p._voice = 0; });
      if (!self.context._closed) emit(self, "ended");
    }
    setTimeout(check, 50);
  };
  AudioScheduledSourceNode.prototype.stop = function (when) {
    if (!this._started) invalid("Source has not started");
    N.audioStop(this._id, when === undefined ? 0 : time(when));
  };

  function AudioContext(opts) {
    if (!(this instanceof AudioContext)) throw new TypeError("Use new AudioContext()");
    if (opts && ((opts.sampleRate && opts.sampleRate !== rate) || opts.sinkId)) unsupported("context options");
    g.EventTarget.call(this); N.audioContext("create"); this._closed = false;
    this.sampleRate = rate; this.destination = new AudioDestinationNode(this);
  }
  inherit(AudioContext, g.EventTarget); g.webkitAudioContext = AudioContext;
  var AC = AudioContext.prototype;
  handler(AC, "statechange");
  prop(AC, "state", function () { return this._closed ? "closed" : N.audioContext("running") ? "running" : "suspended"; });
  prop(AC, "currentTime", function () { return this._closed ? this._end : N.audioContext("time"); });
  AC.createBuffer = function (channels, length, sampleRate) { return new AudioBuffer({numberOfChannels: channels, length: length, sampleRate: sampleRate}); };
  AC.createBufferSource = function () { return new AudioBufferSourceNode(this); };
  AC.createGain = function () { return new GainNode(this); };
  AC.createOscillator = function () { return new OscillatorNode(this); };
  AC.createBiquadFilter = function () { return new BiquadFilterNode(this); };
  ["resume", "suspend", "close"].forEach(function (op) {
    AC[op] = function () {
      if (this._closed) return Promise.reject(new g.DOMException("Context closed", "InvalidStateError"));
      if (op === "resume" && !N.audioAllowed()) return Promise.reject(new g.DOMException("User gesture required", "NotAllowedError"));
      if (op === "close") { this._end = this.currentTime; this._closed = true; }
      N.audioContext(op); fireLater(this, "statechange"); return Promise.resolve();
    };
  });
  rejectMethods(AC, "createAnalyser createChannelMerger createChannelSplitter createConstantSource createConvolver createDelay createDynamicsCompressor createIIRFilter createMediaElementSource createMediaStreamSource createMediaStreamDestination createMediaStreamTrackSource createPanner createPeriodicWave createScriptProcessor createStereoPanner createWaveShaper decodeAudioData setSinkId");
  prop(AC, "audioWorklet", function () { unsupported("worklet"); });
  g.OfflineAudioContext = function () { unsupported("offline context"); };

  // Use the real page element and EventTarget; the decoder never receives a URL.
  var media = g.HTMLAudioElement.prototype;
  prop(media, "preload", function () { return this.getAttribute("preload") || ""; }, function (v) { this.setAttribute("preload", v); });
  function Audio(src) {
    var el = g.document.createElement("audio"); el.preload = "auto";
    if (src !== undefined) el.src = src; return el;
  }
  Audio.prototype = media; g.Audio = Audio;
  function state(el) {
    return el._media || (el._media = { id: nextId++, volume: 1, muted: el.hasAttribute("muted"), loop: el.hasAttribute("loop"), loaded: false, paused: true, ended: false, time: 0, duration: NaN });
  }
  function command(m, op, v) { return N.audioMedia(m.id, op, v === undefined ? 0 : v); }
  // A playlist may rotate through many short-lived elements. Only elements
  // actually playing need a native decoder; keep paused positions in JS.
  function park(m) {
    if (!m.loaded) return;
    m.time = command(m, "time");
    command(m, "unload"); m.loaded = false;
  }
  function unload(el) {
    var m = state(el); clearTimeout(m.timer);
    if (m.loaded) command(m, "unload");
    m.loaded = m.ended = false; m.paused = true; m.time = 0; m.duration = NaN;
  }
  var setAttr = media.setAttribute, removeAttr = media.removeAttribute;
  media.setAttribute = function (name, value) {
    if (String(name).toLowerCase() === "src") {
      value = String(value);
      if (value && (value.length > 16777216 || !/^data:audio\/(mp4|x-m4a|mpeg|wav);base64,/i.test(value))) unsupported("inline media required");
      unload(this);
    }
    setAttr.call(this, name, value);
  };
  media.removeAttribute = function (name) {
    if (String(name).toLowerCase() === "src") unload(this);
    removeAttr.call(this, name);
  };
  prop(media, "src", function () { return this.getAttribute("src") || ""; }, function (v) { this.setAttribute("src", String(v)); });
  prop(media, "currentSrc", function () { return Number.isFinite(state(this).duration) ? this.src : ""; });
  ["ended", "paused", "duration"].forEach(function (name) { prop(media, name, function () { return state(this)[name]; }); });
  ["ended", "timeupdate", "play", "playing", "pause", "error", "loadedmetadata", "volumechange"].forEach(function (name) { handler(media, name); });
  ["volume", "muted", "loop"].forEach(function (name) {
    prop(media, name, function () { return state(this)[name]; }, function (v) {
      var m = state(this);
      if (name === "volume") { v = finite(v); if (v < 0 || v > 1) throw new g.DOMException("Invalid volume", "IndexSizeError"); }
      else v = !!v;
      m[name] = v;
      if (m.loaded) {
        if (name === "loop") command(m, "loop", +v);
        else command(m, "volume", m.muted ? 0 : m.volume);
      }
      if (name !== "loop") fireLater(this, "volumechange");
    });
  });
  prop(media, "currentTime", function () {
    var m = state(this); return m.loaded ? command(m, "time") : m.time;
  }, function (v) {
    var m = state(this); m.time = time(v); m.ended = false;
    if (m.loaded) command(m, "seek", m.time);
  });
  prop(media, "srcObject", function () { return null; }, function (v) { if (v != null) unsupported("media streams"); });
  rejectMethods(media, "captureStream setSinkId");
  prop(media, "playbackRate", function () { return 1; }, function (v) { if (+v !== 1) unsupported("media playback rate"); });
  media.canPlayType = function (type) { return /^audio\/(mp4|x-m4a|mpeg|wav)(;|$)/i.test(type) ? "maybe" : ""; };
  function load(el, m) {
    var fresh = !Number.isFinite(m.duration);
    m.duration = N.audioLoad(m.id, m.muted ? 0 : m.volume, m.loop, el.src);
    m.loaded = true;
    if (m.time) command(m, "seek", m.time);
    if (fresh) fireLater(el, "loadedmetadata");
  }
  media.load = function () {
    unload(this);
    // Never decode on construction or on speculative loads before activation.
    if (this.hasAttribute("src") && N.audioAllowed()) {
      try { var m = state(this); load(this, m); park(m); } catch (e) { fireLater(this, "error"); }
    }
  };
  media.pause = function () {
    var m = state(this); if (m.paused) return;
    command(m, "pause"); park(m); clearTimeout(m.timer); m.paused = true; fireLater(this, "pause");
  };
  media.play = function () {
    var el = this, m = state(el);
    if (!N.audioAllowed()) return Promise.reject(new g.DOMException("User gesture required", "NotAllowedError"));
    if (!m.paused) return Promise.resolve();
    try {
      if (m.ended) m.time = 0;
      if (!m.loaded) load(el, m);
      command(m, "play");
      m.paused = m.ended = false;
      fireLater(el, "play"); fireLater(el, "playing");
      function update() {
        if (m.paused) return;
        var end;
        try { end = command(m, "ended"); } catch (e) { m.paused = true; emit(el, "error"); return; }
        if (end) { m.paused = m.ended = true; park(m); }
        emit(el, "timeupdate");
        if (m.ended) emit(el, "ended");
        else if (!m.paused) m.timer = setTimeout(update, 200);
      }
      m.timer = setTimeout(update, 200);
      return Promise.resolve();
    } catch (e) { fireLater(el, "error"); return Promise.reject(e); }
  };
})
