// Installed only for native WebGL pages. Unsupported graphs leave the native path.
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

  function packed(values) { return new Uint8Array(new Float64Array(values).buffer); }
  function AudioParam(node, initial) {
    this._node = node; this._index = node._params.length; node._params.push(this);
    this.defaultValue = this._value = initial; this._events = [];
  }
  g.AudioParam = AudioParam;
  var AP = AudioParam.prototype;
  AP._event = function (kind, v, at, tau) {
    v = finite(v); at = time(at); tau = time(tau);
    if (kind === 2 && v === 0) throw new RangeError("Zero exponential ramp endpoint");
    var node = this._node;
    if (node instanceof AudioBufferSourceNode && this === node.playbackRate && (v < 0 || v > 1024)) unsupported("buffer playback rate");
    if (node._live && !node.context._closed) N.audioParam(node._id, this._index, kind, v, at, tau);
    else {
      var now = node.context.currentTime, events = this._events;
      // A disconnected positional sound may move for minutes before it starts.
      // Keep its last settled position, not the entire animation history.
      while (events.length >= 10 && events[8] <= now && events[6] < 3) events.splice(0, 5);
      if (kind === 4) {
        for (var i = events.length - 5; i >= 0; i -= 5) if (events[i+3] >= at) events.splice(i, 5);
      } else {
        if (events.length >= 1280) unsupported("automation limit");
        if (kind === 0 && at <= now) this._value = v;
        events.push(this._index, kind, v, at, tau);
      }
    }
    return this;
  };
  prop(AP, "value", function () {
    var node = this._node;
    return node._live && !node.context._closed ? N.audioParam(node._id, this._index, 5, 0, 0, 0) : this._value;
  }, function (v) { this._value = finite(v); this.setValueAtTime(this._value, this._node.context.currentTime); });
  AP.setValueAtTime = function (v, at) { return this._event(0, v, at, 0); };
  AP.linearRampToValueAtTime = function (v, at) { return this._event(1, v, at, 0); };
  AP.exponentialRampToValueAtTime = function (v, at) { return this._event(2, v, at, 0); };
  AP.setTargetAtTime = function (v, at, tau) { return this._event(3, v, at, tau); };
  AP.cancelScheduledValues = function (at) { return this._event(4, 0, at, 0); };
  AP.setValueCurveAtTime = function (values, start, duration) {
    start = time(start); duration = time(duration);
    if (!duration || values.length < 2) invalid("Invalid value curve");
    this.setValueAtTime(values[0], start);
    for (var i = 1; i < values.length; i++) this.linearRampToValueAtTime(values[i], start + duration * i / (values.length - 1));
    return this;
  };
  rejectMethods(AP, "cancelAndHoldAtTime");

  function AudioBuffer(opts) {
    var n = +opts.length, channels = opts.numberOfChannels === undefined ? 1 : +opts.numberOfChannels;
    var hz = finite(opts.sampleRate);
    if (hz < 8000 || hz > 96000 || (channels !== 1 && channels !== 2) || !Number.isInteger(n) || n <= 0 || n * channels > 4194304) unsupported("buffer format");
    this.length = n; this.sampleRate = hz; this.duration = n / hz; this.numberOfChannels = channels;
    this._pcm = new Float32Array(n * channels);
    this._channels = [this._pcm.subarray(0, n)];
    if (channels === 2) this._channels.push(this._pcm.subarray(n));
  }
  g.AudioBuffer = AudioBuffer;
  AudioBuffer.prototype.getChannelData = function (i) {
    if (!this._channels[+i]) throw new g.DOMException("Channel index", "IndexSizeError");
    return this._channels[+i];
  };
  AudioBuffer.prototype.copyToChannel = function (src, i, offset) {
    offset = offset >>> 0;
    if (offset < this.length) this.getChannelData(i).set(src.subarray(0, this.length - offset), offset);
  };
  AudioBuffer.prototype.copyFromChannel = function (dest, i, offset) {
    offset = offset >>> 0; dest.set(this.getChannelData(i).subarray(offset, offset + dest.length));
  };

  // Only the nodes reachable from active sources occupy native memory. Send
  // each object once, then publish the complete routing table atomically.
  function route(ctx) {
    if (ctx._closed) return;
    var order = [], edges = [], seen = Object.create(null);
    function visit(node) {
      if (node === ctx.destination || seen[node._id] === 2) return;
      if (seen[node._id] || order.length >= 2048) unsupported("graph cycle or limit");
      seen[node._id] = 1;
      node._outputs.forEach(visit);
      seen[node._id] = 2; order.push(node);
    }
    ctx._sources.forEach(visit); order.reverse();
    order.forEach(function (node, i) { node._at = i + 1; });
    ctx._nodes.forEach(function (node) {
      if (seen[node._id]) return;
      node._params.forEach(function (p) {
        p._events = N.audioTimeline(node._id, p._index);
        p._value = p._events[2];
      });
      node._live = false;
    });
    order.forEach(function (node) {
      if (!node._live) {
        var events = [], raw = new Uint8Array(0);
        node._params.forEach(function (p) { events = events.concat(p._events); p._events = []; });
        if (node instanceof AudioBufferSourceNode) raw = new Uint8Array(node.buffer._pcm.buffer);
        N.audioNode(node._id, node._kind, packed(node._settings()), raw, packed(events));
        node._live = true;
      }
      edges.push(node._id, node._outputs.length);
      node._outputs.forEach(function (to) { edges.push(to === ctx.destination ? 0 : to._at); });
    });
    N.audioRoute(new Uint8Array(new Uint32Array(edges).buffer));
    ctx._nodes = order;
  }
  function AudioNode(context, kind) {
    g.EventTarget.call(this); this.context = context; this._kind = kind; this._id = nextId++;
    this._outputs = []; this._params = []; this._live = false;
    this.numberOfInputs = kind === "source" || kind === "media" ? 0 : 1;
    this.numberOfOutputs = kind === "destination" ? 0 : 1;
  }
  inherit(AudioNode, g.EventTarget);
  AudioNode.prototype._settings = function () { return []; };
  AudioNode.prototype._update = function (values) {
    if (this._live && !this.context._closed) N.audioConfigure(this._id, packed(values || this._settings()));
  };
  ["channelCount", "channelCountMode", "channelInterpretation"].forEach(function (name) {
    prop(AudioNode.prototype, name, function () { unsupported(name); }, function () { unsupported(name); });
  });
  AudioNode.prototype.connect = function (node, output, input) {
    if (!(node instanceof AudioNode) || !this.numberOfOutputs || !node.numberOfInputs || output || input) unsupported("node routing");
    if (node.context !== this.context) throw new g.DOMException("Different contexts", "InvalidAccessError");
    if (this._outputs.indexOf(node) === -1) { this._outputs.push(node); if (this._live) route(this.context); }
    return node;
  };
  AudioNode.prototype.disconnect = function (node, output, input) {
    if (output || input || (typeof node === "number" && node !== 0)) unsupported("disconnect index");
    if (!node) this._outputs = [];
    else {
      var i = this._outputs.indexOf(node);
      if (i < 0) throw new g.DOMException("Not connected", "InvalidAccessError");
      this._outputs.splice(i, 1);
    }
    if (this._live) route(this.context);
  };
  function AudioDestinationNode(context) { AudioNode.call(this, context, "destination"); this.maxChannelCount = 2; }
  inherit(AudioDestinationNode, AudioNode);
  function param(node, name, initial, opts) {
    var p = node[name] = new AudioParam(node, initial);
    if (opts && opts[name] !== undefined) p.value = opts[name];
  }
  function GainNode(context, opts) { AudioNode.call(this, context, "gain"); param(this,"gain",1,opts); }
  inherit(GainNode, AudioNode);
  function StereoPannerNode(context, opts) { AudioNode.call(this, context, "stereo"); param(this,"pan",0,opts); }
  inherit(StereoPannerNode, AudioNode);
  function vec(node, prefix, init, opts) {
    ["X","Y","Z"].forEach(function (axis,i) { param(node, prefix + axis, init[i], opts); });
  }
  function position(x,y,z) { this.positionX.value = x; this.positionY.value = y; this.positionZ.value = z; }
  function AudioListener(context) {
    this.context = context; this._id = 0; this._live = true; this._params = [];
    vec(this,"position",[0,0,0]); vec(this,"forward",[0,0,-1]); vec(this,"up",[0,1,0]);
  }
  g.AudioListener = AudioListener;
  AudioListener.prototype.setPosition = position;
  AudioListener.prototype.setOrientation = function (x,y,z,u,v,w) {
    this.forwardX.value = x; this.forwardY.value = y; this.forwardZ.value = z;
    this.upX.value = u; this.upY.value = v; this.upZ.value = w;
  };
  var spatial = {panningModel:"equalpower",distanceModel:"inverse",refDistance:1,maxDistance:10000,rolloffFactor:1,coneInnerAngle:360,coneOuterAngle:360,coneOuterGain:0};
  function PannerNode(context, opts) {
    AudioNode.call(this, context, "panner"); vec(this,"position",[0,0,0],opts); vec(this,"orientation",[1,0,0],opts);
    for (var key in spatial) this[key] = opts && opts[key] !== undefined ? opts[key] : spatial[key];
  }
  inherit(PannerNode, AudioNode);
  Object.keys(spatial).forEach(function (key) {
    prop(PannerNode.prototype,key,function () { return this["_"+key]; },function (v) {
      if (key === "panningModel" && v !== "equalpower" && v !== "HRTF") unsupported("panning model");
      this["_"+key] = typeof spatial[key] === "number" ? finite(v) : String(v); this._update();
    });
  });
  PannerNode.prototype.setPosition = position;
  PannerNode.prototype.setOrientation = function (x,y,z) { this.orientationX.value = x; this.orientationY.value = y; this.orientationZ.value = z; };
  PannerNode.prototype._settings = function () {
    return [["inverse","linear","exponential"].indexOf(this.distanceModel),this.refDistance,this.maxDistance,this.rolloffFactor,this.coneInnerAngle,this.coneOuterAngle,this.coneOuterGain,+(this.panningModel === "HRTF")];
  };
  var waves = [null, "sine", "triangle", "square", "sawtooth"], filters = [null, "bandpass", "lowpass", "highpass"];
  function types(C, values) {
    prop(C.prototype,"type",function () { return this._type; },function (v) {
      var i = values.indexOf(v); if (i < 1) unsupported("node type"); this._type = v; this._update([i]);
    });
  }
  function BiquadFilterNode(context, opts) {
    AudioNode.call(this, context, "filter"); this.type = opts && opts.type || "lowpass";
    param(this,"frequency",350,opts); param(this,"Q",1,opts); param(this,"detune",0,opts);
    if (opts && opts.gain) unsupported("filter gain");
  }
  inherit(BiquadFilterNode, AudioNode); types(BiquadFilterNode,filters);
  BiquadFilterNode.prototype._settings = function () { return [filters.indexOf(this.type)]; };
  prop(BiquadFilterNode.prototype, "gain", function () { unsupported("filter gain"); });
  rejectMethods(BiquadFilterNode.prototype, "getFrequencyResponse");
  function AudioScheduledSourceNode(context) { AudioNode.call(this, context, "source"); this._started = false; }
  inherit(AudioScheduledSourceNode, AudioNode);
  handler(AudioScheduledSourceNode.prototype, "ended");
  function OscillatorNode(context, opts) {
    AudioScheduledSourceNode.call(this, context); this.type = opts && opts.type || "sine";
    param(this,"frequency",440,opts); param(this,"detune",0,opts);
    if (opts && opts.periodicWave) unsupported("periodic wave");
  }
  inherit(OscillatorNode, AudioScheduledSourceNode); types(OscillatorNode,waves);
  rejectMethods(OscillatorNode.prototype, "setPeriodicWave");
  function AudioBufferSourceNode(context, opts) {
    AudioScheduledSourceNode.call(this, context); param(this,"playbackRate",1,opts); param(this,"detune",0,opts);
    this.buffer = opts && opts.buffer || null; this.loop = !!(opts && opts.loop);
    this.loopStart = opts && opts.loopStart || 0; this.loopEnd = opts && opts.loopEnd || 0;
  }
  inherit(AudioBufferSourceNode, AudioScheduledSourceNode);
  prop(AudioBufferSourceNode.prototype,"loop",function () { return this._loop; },function (v) { this._loop = !!v; this._update([+this._loop]); });
  ["loopStart","loopEnd","buffer"].forEach(function (name) {
    prop(AudioBufferSourceNode.prototype, name, function () { return this["_" + name]; }, function (v) {
      if (this._live) unsupported("live " + name); this["_" + name] = name === "buffer" ? v : finite(v);
    });
  });
  AudioScheduledSourceNode.prototype._settings = function () {
    var b = this.buffer;
    return [b ? 0 : waves.indexOf(this.type),this._when,b ? b.sampleRate : rate,b ? b.numberOfChannels : 1,this._offset,this._duration,+!!this.loop,this.loopStart || 0,this.loopEnd || 0];
  };
  AudioScheduledSourceNode.prototype.start = function (when, offset, duration) {
    if (this._started || this.context._closed) invalid("Cannot start source");
    if (this instanceof AudioBufferSourceNode && !(this.buffer instanceof AudioBuffer)) unsupported("buffer source");
    this._when = when === undefined ? 0 : time(when);
    this._offset = offset === undefined ? 0 : time(offset);
    this._duration = duration === undefined ? -1 : time(duration);
    this._started = true;
    var ctx = this.context;
    // Many sounds started in one go: let go of those already over before the
    // timer comes round to them, so the graph stays the size of what plays.
    if (ctx._sources.length >= 128) sweep(ctx);
    ctx._sources.push(this); route(ctx);
    if (!ctx._sweeping) {
      ctx._sweeping = true;
      setTimeout(function again() {
        ctx._sweeping = false;
        if (ctx._closed) return;
        if (sweep(ctx)) route(ctx);
        if (!ctx._sweeping && ctx._sources.some(scheduled)) { ctx._sweeping = true; setTimeout(again, 50); }
      }, 50);
    }
  };
  function scheduled(node) { return node instanceof AudioScheduledSourceNode; }
  // Drops the sources that have ended and tells them so. The caller routes.
  function sweep(ctx) {
    var ended = ctx._sources.filter(function (node) { return scheduled(node) && !N.audioAlive(node._id); });
    if (!ended.length) return false;
    ctx._sources = ctx._sources.filter(function (node) { return ended.indexOf(node) < 0; });
    ended.forEach(function (node) { fireLater(node, "ended"); });
    return true;
  }
  AudioScheduledSourceNode.prototype.stop = function (when) {
    if (!this._started) invalid("Source has not started");
    if (this._live && !this.context._closed) N.audioStop(this._id, when === undefined ? 0 : time(when));
  };

  function MediaElementAudioSourceNode(context,opts) {
    AudioNode.call(this, context, "media");
    var element = opts.mediaElement;
    if (!(element instanceof g.HTMLAudioElement)) unsupported("media source");
    var m = state(element);
    if (m.route) invalid("Media already connected");
    this.mediaElement = element; m.route = this;
    context._sources.push(this); route(context);
    if (m.loaded) command(m, "route");
  }
  inherit(MediaElementAudioSourceNode,AudioNode);
  MediaElementAudioSourceNode.prototype._settings = function () { return [state(this.mediaElement).id]; };

  // The native analyser keeps a rolling mono waveform even when it is a leaf
  // (e.g. a Three.AudioAnalyser tap). Transform only on a spectrum read.
  function AnalyserNode(context,opts) {
    AudioNode.call(this,context,"analyser"); opts = opts || {};
    this.fftSize = opts.fftSize === undefined ? 2048 : opts.fftSize;
    this.minDecibels = opts.minDecibels === undefined ? -100 : finite(opts.minDecibels);
    this.maxDecibels = opts.maxDecibels === undefined ? -30 : finite(opts.maxDecibels);
    this.smoothingTimeConstant = opts.smoothingTimeConstant === undefined ? 0.8 : finite(opts.smoothingTimeConstant);
  }
  inherit(AnalyserNode,AudioNode);
  var AN = AnalyserNode.prototype;
  prop(AN,"frequencyBinCount",function () { return this.fftSize / 2; });
  prop(AN,"fftSize",function () { return this._wave.length; },function (n) {
    n = finite(n);
    if (n < 32 || n > 32768 || !Number.isInteger(n) || (n & (n - 1))) throw new g.DOMException("Invalid fftSize", "IndexSizeError");
    this._wave = new Float32Array(n); this._imag = new Float32Array(n); this._mag = new Float32Array(n/2); this._stamp = -1;
  });
  AN._read = function () {
    if (this._live && !this.context._closed) N.audioWave(this._id,new Uint8Array(this._wave.buffer));
    else this._wave.fill(0);
  };
  AN.getFloatTimeDomainData = function (out) { this._read(); out.set(this._wave.subarray(0,out.length)); };
  AN.getByteTimeDomainData = function (out) {
    this._read(); for (var i = 0; i < Math.min(out.length,this.fftSize); i++) out[i] = Math.max(0, Math.min(255,128 * (1 + this._wave[i])));
  };
  AN._spectrum = function (out, bytes) {
    var now = this.context.currentTime, n = this.fftSize, mag = this._mag, i, j;
    if (now !== this._stamp) {
      this._stamp = now; this._read();
      var x = this._wave, y = this._imag; y.fill(0);
      for (i = 0; i < n; i++) {
        var a = 2 * Math.PI * i / n;
        x[i] *= 0.42 - 0.5 * Math.cos(a) + 0.08 * Math.cos(2*a);
      }
      for (i = 1,j = 0; i < n; i++) {
        var bit = n >> 1;
        while (j & bit) { j ^= bit; bit >>= 1; } j ^= bit;
        if (i < j) { var tmp = x[i]; x[i] = x[j]; x[j] = tmp; }
      }
      for (var len = 2; len <= n; len *= 2) {
        var half = len / 2;
        for (j = 0; j < half; j++) {
          var theta = -2 * Math.PI * j / len, c = Math.cos(theta), s = Math.sin(theta);
          for (i = j; i < n; i += len) {
            var k = i + half, re = x[k]*c - y[k]*s, im = x[k]*s + y[k]*c;
            x[k] = x[i] - re; y[k] = y[i] - im; x[i] += re; y[i] += im;
          }
        }
      }
      var smooth = Math.max(0,Math.min(1,this.smoothingTimeConstant));
      for (i = 0; i < mag.length; i++) mag[i] = mag[i]*smooth + (1-smooth)*Math.sqrt(x[i]*x[i]+y[i]*y[i])/n;
    }
    for (i = 0; i < Math.min(out.length,mag.length); i++) {
      var db = 20 * Math.log10(mag[i]);
      out[i] = bytes ? Math.max(0, Math.min(255, 255*(db-this.minDecibels)/(this.maxDecibels-this.minDecibels))) : db;
    }
  };
  AN.getByteFrequencyData = function (out) { this._spectrum(out,true); };
  AN.getFloatFrequencyData = function (out) { this._spectrum(out,false); };
  function AudioContext(opts) {
    if (!(this instanceof AudioContext)) throw new TypeError("Use new AudioContext()");
    if (opts && ((opts.sampleRate && opts.sampleRate !== rate) || opts.sinkId)) unsupported("context options");
    g.EventTarget.call(this); N.audioContext("create"); this._closed = false;
    this.sampleRate = rate; this.destination = new AudioDestinationNode(this);
    this._nodes = []; this._sources = []; this.listener = new AudioListener(this);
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
  AC.createStereoPanner = function () { return new StereoPannerNode(this); };
  AC.createPanner = function () { return new PannerNode(this); };
  AC.createAnalyser = function () { return new AnalyserNode(this); };
  AC.createMediaElementSource = function (element) { return new MediaElementAudioSourceNode(this, {mediaElement:element}); };
  AC.decodeAudioData = function (data, success, error) {
    var promise = N.audioDecode(new Uint8Array(data)).then(function (channels) {
      var b = new AudioBuffer({sampleRate:rate,numberOfChannels:channels.length,length:channels[0].byteLength / 4});
      channels.forEach(function (channel,i) { b.copyToChannel(new Float32Array(channel.buffer,channel.byteOffset,channel.byteLength / 4),i); });
      return b;
    });
    if (success || error) promise.then(success,error);
    return promise;
  };
  ["resume", "suspend", "close"].forEach(function (op) {
    AC[op] = function () {
      if (this._closed) return Promise.reject(new g.DOMException("Context closed", "InvalidStateError"));
      if (op === "resume" && !N.audioAllowed()) return Promise.reject(new g.DOMException("User gesture required", "NotAllowedError"));
      if (op === "close") { this._end = this.currentTime; this._closed = true; }
      N.audioContext(op); fireLater(this, "statechange"); return Promise.resolve();
    };
  });
  rejectMethods(AC, "createChannelMerger createChannelSplitter createConstantSource createConvolver createDelay createDynamicsCompressor createIIRFilter createMediaStreamSource createMediaStreamDestination createMediaStreamTrackSource createPeriodicWave createScriptProcessor createWaveShaper setSinkId");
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
    return el._media || (el._media = { id: nextId++, volume: 1, muted: el.hasAttribute("muted"), loop: el.hasAttribute("loop"), loaded: false, paused: true, ended: false, time: 0, duration: NaN, error: null });
  }
  // The element's own error, as in a browser: 3 stopped on damaged audio, 4 can't be read at all.
  function mediaFailed(el, m, code, message) {
    if (m.loaded) park(m);
    clearTimeout(m.timer); m.paused = true; m.error = { code: code, message: message };
    fireLater(el, "error");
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
    m.loaded = m.ended = false; m.paused = true; m.time = 0; m.duration = NaN; m.error = null;
  }
  var setAttr = media.setAttribute, removeAttr = media.removeAttribute;
  media.setAttribute = function (name, value) {
    if (String(name).toLowerCase() === "src") {
      value = String(value);
      if (value && !/^stella-asset:\d+$/.test(value) && (value.length > 16777216 || !/^data:audio\/(mp4|x-m4a|mpeg|wav|((ogg|opus|webm)(;\s*codecs="?opus"?)?));base64,/i.test(value))) unsupported("inline media required");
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
  ["ended", "paused", "duration", "error"].forEach(function (name) { prop(media, name, function () { return state(this)[name]; }); });
  prop(media,"readyState",function () { return Number.isFinite(state(this).duration) ? 4 : 0; });
  ["ended", "timeupdate", "play", "playing", "pause", "error", "loadedmetadata", "loadeddata", "canplay", "canplaythrough", "volumechange"].forEach(function (name) { handler(media, name); });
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
  media.canPlayType = function (type) {
    if (/^audio\/(ogg|opus|webm)\s*(;|$)/i.test(type)) return !/codecs/i.test(type) ? "maybe" : /codecs="?opus"?\s*$/i.test(type) ? "probably" : "";
    return /^audio\/(mp4|x-m4a|mpeg|wav)(;|$)/i.test(type) ? "maybe" : "";
  };
  function load(el, m) {
    var fresh = !Number.isFinite(m.duration);
    m.duration = N.audioLoad(m.id, m.muted ? 0 : m.volume, m.loop, el.src, !!m.route);
    m.loaded = true;
    if (m.time) command(m, "seek", m.time);
    if (fresh) ["loadedmetadata", "loadeddata", "canplay", "canplaythrough"].forEach(function (event) { fireLater(el,event); });
  }
  media.load = function () {
    unload(this);
    // Never decode on construction or on speculative loads before activation.
    if (this.hasAttribute("src") && N.audioAllowed()) {
      var m = state(this);
      try { load(this, m); park(m); } catch (e) { mediaFailed(this, m, 4, e.message); }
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
      if (command(m, "play") === null) throw new g.DOMException("damaged audio file", "NotSupportedError");
      m.paused = m.ended = false; m.error = null;
      fireLater(el, "play"); fireLater(el, "playing");
      function update() {
        if (m.paused) return;
        var end = command(m, "ended");
        if (end === null) { mediaFailed(el, m, 3, "damaged audio file"); return; }
        if (end) { m.paused = m.ended = true; park(m); }
        emit(el, "timeupdate");
        if (m.ended) emit(el, "ended");
        else if (!m.paused) m.timer = setTimeout(update, 200);
      }
      m.timer = setTimeout(update, 200);
      return Promise.resolve();
    } catch (e) { mediaFailed(el, m, 4, e.message); return Promise.reject(e); }
  };
})
