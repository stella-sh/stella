import { socialCallTrackName, type SocialCallMedia, type SocialCallSignal, type SocialCallSignalResult } from "@stella/contracts/backend/social-calls";
import type { CallPageDevices, CallPageLayout, CallPagePerson, CallPagePrefs, FromCallPage, ToCallPage } from "../protocol";
import { AudioEngine, canSetSink } from "./audio";
import { ridFor, sessionFor } from "./layout";
import { CallSession, type LocalTrack, type WantedPull } from "./rtc";
import { Stage } from "./stage";
import { StatsSampler } from "./stats";

type Bridge = { post(data: unknown, origin?: string): void };
const bridge = (window as unknown as { __stellaBridge: Bridge }).__stellaBridge;
const send = (message: FromCallPage) => bridge.post(message);

const CONNECT_TIMEOUT_MS = 15_000;
const DISCONNECTED_GRACE_MS = 5_000;
const SIGNAL_TIMEOUT_MS = 20_000;
const LEVEL_TICK_MS = 50;
const STATS_MS = 5_000;
const FIRST_AUDIO_WAIT_MS = 30_000;
/** A camera that hasn't started by then (a permission prompt nobody can see, a driver that hangs) is reported off. */
const CAMERA_START_MS = 10_000;
/** How long the platform's screen picker may stay unanswered before the share gives up. */
const SCREEN_PICK_MS = 120_000;

type Connect = Extract<ToCallPage, { t: "connect" }>;
type Screen = { video: MediaStreamTrack; audio: MediaStreamTrack | null };

let connect: Connect | null = null;
let session: CallSession | null = null;
let people: CallPagePerson[] = [];
let layout: CallPageLayout = { visible: false, focus: null, dark: true };
let prefs: CallPagePrefs = { muted: false, deafened: false, input: null, output: null, camera: null, voiceProcessing: true, outputVolume: 1, volumes: {} };
let audio: AudioEngine | null = null;
let mic: MediaStreamTrack | null = null;
let micSetting = "";
let micAcquiring: Promise<void> | null = null;
let camera: MediaStreamTrack | null = null;
let cameraWanted = false;
let cameraSetting = "";
let screen: Screen | null = null;
let screenWanted = false;
let connection: string = "closed";
let connectTimer: ReturnType<typeof setTimeout> | null = null;
let graceTimer: ReturnType<typeof setTimeout> | null = null;
let levelTimer: ReturnType<typeof setInterval> | null = null;
let statsTimer: ReturnType<typeof setInterval> | null = null;
let closed = false;
let published: Extract<FromCallPage, { t: "published" }>["tracks"] = {};

const log = (level: "debug" | "warn" | "error", text: string) => send({ t: "log", level, text });
const errorText = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

const signals = new Map<number, { resolve(value: SocialCallSignalResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
let nextSignal = 1;
const signal = (request: SocialCallSignal, sessionId: string) =>
  new Promise<SocialCallSignalResult>((resolve, reject) => {
    const id = nextSignal++;
    const timer = setTimeout(() => {
      signals.delete(id);
      reject(new Error(`signal ${request.op} timed out`));
    }, SIGNAL_TIMEOUT_MS);
    signals.set(id, { resolve, reject, timer });
    send({ t: "signal", id, signal: request, sessionId });
  });

const setConnection = (state: Extract<FromCallPage, { t: "connection" }>["state"], detail?: string) => {
  if (state === connection && !detail) return;
  connection = state;
  send({ t: "connection", state, ...(detail ? { detail } : {}) });
};

const micLive = () => !prefs.muted && !prefs.deafened;
const applyMicEnabled = () => {
  if (mic) mic.enabled = micLive();
};

const stage = new Stage({
  people: () => people,
  layout: () => layout,
  me: () => ({ muted: prefs.muted, deafened: prefs.deafened }),
  local: () => ({ camera, screen: screen?.video ?? null }),
  remote: (key, media) => {
    if (!session) return null;
    for (const pull of session.pulls.values()) if (pull.person === key && pull.media === media && pull.track) return pull.track;
    return null;
  },
  tile: (key, action) => send({ t: "tile", key, action }),
});

const refresh = () => {
  stage.render();
  session?.schedule();
};

const wantedLocal = () => {
  const wanted = new Map<SocialCallMedia, LocalTrack>();
  if (!connect) return wanted;
  const { me, deviceId } = connect;
  const add = (media: SocialCallMedia, track: MediaStreamTrack | null | undefined) => {
    if (track && track.readyState === "live") wanted.set(media, { track, name: socialCallTrackName(me, deviceId, media) });
  };
  add("mic", mic);
  add("camera", camera);
  add("screen", screen?.video);
  add("screenAudio", screen?.audio);
  return wanted;
};

const wantedPulls = () => {
  const wanted = new Map<string, WantedPull>();
  const byKey = new Map<string, CallPagePerson>();
  for (const person of people) {
    if (person.me || person.key === connect?.me) continue;
    byKey.set(person.key, person);
    for (const media of ["mic", "screenAudio"] as const) {
      const trackName = person.tracks[media];
      const sessionId = sessionFor(person, media);
      if (trackName && sessionId) wanted.set(`${sessionId}/${trackName}`, { key: `${sessionId}/${trackName}`, person: person.key, media, sessionId, trackName });
    }
  }
  for (const tile of stage.tiles()) {
    if (tile.kind === "avatar") continue;
    const person = byKey.get(tile.key);
    const trackName = person?.tracks[tile.kind];
    const sessionId = person && sessionFor(person, tile.kind);
    if (!person || !sessionId || !trackName) continue;
    const key = `${sessionId}/${trackName}`;
    wanted.set(key, {
      key,
      person: person.key,
      media: tile.kind,
      sessionId,
      trackName,
      ...(tile.kind === "camera" ? { rid: ridFor(tile, window.devicePixelRatio || 1) } : {}),
    });
  }
  return wanted;
};

const syncAudio = () => {
  if (!audio) return;
  const live = new Set<string>();
  if (session) {
    for (const pull of session.pulls.values()) {
      if ((pull.media !== "mic" && pull.media !== "screenAudio") || !pull.track) continue;
      live.add(pull.key);
      if (!audio.keys().includes(pull.key)) audio.add(pull.key, pull.person, pull.media === "mic", pull.track);
    }
  }
  for (const key of audio.keys()) if (!live.has(key)) audio.remove(key);
};

const clearTimers = () => {
  if (connectTimer) clearTimeout(connectTimer);
  if (graceTimer) clearTimeout(graceTimer);
  connectTimer = graceTimer = null;
};

const stopStats = () => {
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = null;
};

const dropSession = () => {
  clearTimers();
  stopStats();
  session?.close();
  session = null;
  for (const waiter of signals.values()) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error("closed"));
  }
  signals.clear();
  syncAudio();
  stage.render();
};

/** The connection can't be saved: drop it and wait for the host to re-join with a fresh session (`connect`). */
const recover = (reason: string) => {
  if (!session || closed) return;
  log("warn", `call connection lost: ${reason}`);
  dropSession();
  setConnection("reconnecting", reason);
};

const startSession = (message: Connect) => {
  dropSession();
  connect = message;
  audio ??= new AudioEngine();
  audio.setPrefs(prefs);
  const joinAt = performance.now();
  let connectedOnce = false;
  let awaitingAudio = false;
  const current: CallSession = new CallSession(message.sessionId, message.iceServers, {
    signal: (request) => signal(request, message.sessionId),
    wantedLocal,
    wantedPulls,
    pullsChanged: () => {
      if (session !== current) return;
      syncAudio();
      stage.render();
      if (!awaitingAudio && [...current.pulls.values()].some((pull) => pull.media === "mic")) {
        awaitingAudio = true;
        void sampler.firstAudio(FIRST_AUDIO_WAIT_MS, () => session === current).then((at) => {
          if (at !== null && session === current) log("debug", `join→first remote audio ${Math.round(at - joinAt)} ms`);
        });
      }
    },
    published: (tracks) => {
      if (session !== current) return;
      published = tracks;
      send({ t: "published", tracks });
    },
    state: (state) => {
      if (session !== current) return;
      if (state === "connected") {
        clearTimers();
        setConnection("connected");
        if (!connectedOnce) {
          connectedOnce = true;
          log("debug", `join→ICE connected ${Math.round(performance.now() - joinAt)} ms`);
        }
        statsTimer ??= setInterval(() => {
          if (session !== current || current.pc.connectionState !== "connected") return;
          void sampler.sample().then((stats) => {
            if (session === current) send({ t: "stats", ...stats });
          }, () => {});
        }, STATS_MS);
        current.schedule();
      } else if (state === "disconnected") {
        if (graceTimer) return;
        graceTimer = setTimeout(() => {
          graceTimer = null;
          if (session === current && current.pc.connectionState !== "connected") recover("disconnected");
        }, DISCONNECTED_GRACE_MS);
      } else if (state === "failed") {
        recover("ICE failed");
      }
    },
    failed: (reason) => {
      if (session === current) recover(reason);
    },
    warn: (text) => log("warn", text),
  });
  const sampler = new StatsSampler(current.pc, () => current.pulls.values());
  session = current;
  setConnection("connecting");
  connectTimer = setTimeout(() => {
    if (session === current && current.pc.connectionState !== "connected") recover("timed out connecting");
  }, CONNECT_TIMEOUT_MS);
  levelTimer ??= setInterval(tickLevels, LEVEL_TICK_MS);
  if (!mic) void acquireMic();
  current.schedule();
};

const micConstraints = (deviceId: string | null): MediaTrackConstraints => ({
  ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  echoCancellation: prefs.voiceProcessing,
  noiseSuppression: prefs.voiceProcessing,
  autoGainControl: prefs.voiceProcessing,
  channelCount: { ideal: 1 },
});

let micReported: string | null = null;
/** Tells the controller when the microphone comes or goes, so nobody thinks they're heard when they aren't. */
const reportMic = (track: MediaStreamTrack | null, error: unknown) => {
  const name = (error as { name?: string } | null)?.name;
  const reason = track ? undefined : name === "NotFoundError" || name === "OverconstrainedError" || error === null ? "missing" : name === "NotAllowedError" || name === "SecurityError" ? "denied" : "failed";
  const key = reason ?? "ok";
  if (key === micReported) return;
  micReported = key;
  send(track ? { t: "mic", ok: true } : { t: "mic", ok: false, reason: reason as "missing" | "denied" | "failed" });
};

const acquireMic = async (): Promise<void> => {
  if (micAcquiring) return micAcquiring;
  micAcquiring = (async () => {
    for (;;) {
      const setting = `${prefs.input ?? ""}|${prefs.voiceProcessing}`;
      let track: MediaStreamTrack | null = null;
      let failure: unknown = null;
      try {
        track = (await navigator.mediaDevices.getUserMedia({ audio: micConstraints(prefs.input) })).getAudioTracks()[0] ?? null;
      } catch (error) {
        failure = error;
        if (prefs.input) {
          log("warn", `microphone ${prefs.input}: ${errorText(error)}; using the default`);
          track = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(null) }).then(
            (s) => s.getAudioTracks()[0] ?? null,
            (second: unknown) => {
              failure = second;
              return null;
            },
          );
        } else log("error", `microphone: ${errorText(error)}`);
      }
      if (closed) {
        track?.stop();
        return;
      }
      if (setting !== `${prefs.input ?? ""}|${prefs.voiceProcessing}`) {
        track?.stop();
        continue;
      }
      const previous = mic;
      mic = track;
      micSetting = setting;
      applyMicEnabled();
      track?.addEventListener("ended", () => {
        if (mic !== track || closed) return;
        log("warn", "microphone ended");
        mic = null;
        reportMic(null, null);
        audio?.setMic(null);
        session?.schedule();
        setTimeout(() => void acquireMic(), 500);
      });
      audio?.setMic(track);
      session?.schedule();
      previous?.stop();
      reportMic(track, failure);
      void refreshDevices();
      return;
    }
  })().finally(() => {
    micAcquiring = null;
  });
  return micAcquiring;
};

const cameraConstraints = (deviceId: string | null): MediaTrackConstraints => ({
  ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 30, max: 30 },
});

/**
 * getUserMedia that gives up `ms` after `clockStarts` (at once by default: a permission prompt the
 * person hasn't answered yet holds it back); a stream that arrives later is stopped.
 */
const mediaWithin = (request: Promise<MediaStream>, ms: number, clockStarts: Promise<void> = Promise.resolve()) =>
  new Promise<MediaStream>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void clockStarts.then(() => {
      if (settled) return;
      timer = setTimeout(() => {
        settled = true;
        reject(new DOMException("The camera didn't start in time.", "TimeoutError"));
      }, ms);
    });
    request.then(
      (stream) => {
        if (settled) return void stream.getTracks().forEach((track) => track.stop());
        settled = true;
        clearTimeout(timer);
        resolve(stream);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });

/** Resolves once the browser's question about this device has an answer (or nothing asks). */
const permissionAnswered = async (name: "camera" | "microphone") => {
  try {
    const status = await navigator.permissions.query({ name: name as PermissionName });
    if (status.state !== "prompt") return;
    await new Promise<void>((resolve) => {
      const changed = () => {
        if (status.state === "prompt") return;
        status.removeEventListener("change", changed);
        resolve();
      };
      status.addEventListener("change", changed);
    });
  } catch {
    // No Permissions API: the clock starts at once.
  }
};

/** The browser will ask before it gives this device (WebView2 draws that prompt inside the page's own box). */
const willPrompt = async (name: "camera" | "microphone") => {
  try {
    return (await navigator.permissions.query({ name: name as PermissionName })).state === "prompt";
  } catch {
    return false;
  }
};

let cameraAttempt = 0;
const startCamera = async () => {
  cameraWanted = true;
  const attempt = ++cameraAttempt;
  const setting = prefs.camera ?? "";
  const prompting = await willPrompt("camera");
  if (prompting) send({ t: "prompt", media: "camera", on: true });
  let track: MediaStreamTrack | null = null;
  const started = performance.now();
  try {
    try {
      const request = navigator.mediaDevices.getUserMedia({ video: cameraConstraints(prefs.camera) });
      // While the permission prompt waits on the person, the camera isn't late: its clock starts at their answer
      // (a dismissed prompt rejects the request; the dimmed window behind it turns the camera off).
      const answered = prompting ? Promise.race([permissionAnswered("camera"), request.then(() => undefined, () => undefined)]) : undefined;
      track = (await mediaWithin(request, CAMERA_START_MS, answered)).getVideoTracks()[0] ?? null;
    } catch (error) {
      const timedOut = (error as Error)?.name === "TimeoutError";
      if (prefs.camera && !timedOut) {
        const left = Math.max(1_000, CAMERA_START_MS - (performance.now() - started));
        track = await mediaWithin(navigator.mediaDevices.getUserMedia({ video: cameraConstraints(null) }), left).then((s) => s.getVideoTracks()[0] ?? null, () => null);
      }
      if (!track) {
        log("warn", `camera: ${errorText(error)}`);
        if (cameraWanted && attempt === cameraAttempt) {
          send({ t: "ended", media: "camera", reason: errorText(error), starting: true });
          cameraWanted = false;
        }
        return;
      }
    }
  } finally {
    if (prompting) send({ t: "prompt", media: "camera", on: false });
  }
  if (!track) return;
  if (!cameraWanted || closed || attempt !== cameraAttempt) {
    track.stop();
    return;
  }
  track.contentHint = "motion";
  const previous = camera;
  camera = track;
  cameraSetting = setting;
  track.addEventListener("ended", () => {
    if (camera !== track) return;
    camera = null;
    cameraWanted = false;
    send({ t: "ended", media: "camera", reason: "The camera stopped." });
    refresh();
  });
  previous?.stop();
  refresh();
  void refreshDevices();
};

const stopCamera = () => {
  cameraWanted = false;
  camera?.stop();
  camera = null;
  refresh();
};

const startScreen = async () => {
  if (screenWanted) {
    if (screen && published.screen) send({ t: "published", tracks: published });
    return;
  }
  screenWanted = true;
  try {
    // The platform's picker answers or the share gives up (a picker that never opens must not leave Share stuck).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const request = navigator.mediaDevices.getDisplayMedia({
      video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 30, max: 30 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true } as MediaTrackConstraints,
      systemAudio: "include",
      surfaceSwitching: "include",
      selfBrowserSurface: "exclude",
      monitorTypeSurfaces: "include",
    } as DisplayMediaStreamOptions);
    const stream = await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void request.then((late) => late.getTracks().forEach((track) => track.stop()), () => {});
          reject(new DOMException("The screen picker didn't open.", "TimeoutError"));
        }, SCREEN_PICK_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    const video = stream.getVideoTracks()[0];
    const sound = stream.getAudioTracks()[0] ?? null;
    if (!video || !screenWanted || closed) {
      for (const track of stream.getTracks()) track.stop();
      if (!video && screenWanted) send({ t: "ended", media: "screen", reason: "Nothing was shared." });
      screenWanted = false;
      return;
    }
    video.contentHint = "detail";
    const current: Screen = { video, audio: sound };
    screen = current;
    video.addEventListener("ended", () => {
      if (screen !== current) return;
      stopScreen();
      send({ t: "ended", media: "screen", reason: "The share was stopped." });
    });
    refresh();
  } catch (error) {
    screenWanted = false;
    const cancelled = (error as Error)?.name === "NotAllowedError";
    send({ t: "ended", media: "screen", reason: cancelled ? "cancelled" : errorText(error), ...(cancelled ? {} : { starting: true }) });
  }
};

const stopScreen = () => {
  if (screenWanted && !screen) send({ t: "ended", media: "screen", reason: "cancelled" });
  screenWanted = false;
  screen?.video.stop();
  screen?.audio?.stop();
  screen = null;
  refresh();
};

let lastDevices = "";
const refreshDevices = async () => {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const devices: CallPageDevices = { inputs: [], outputs: [], cameras: [] };
  const bucket = { audioinput: devices.inputs, audiooutput: devices.outputs, videoinput: devices.cameras } as const;
  for (const device of list) {
    if (!device.deviceId || device.deviceId === "default" || device.deviceId === "communications") continue;
    bucket[device.kind as keyof typeof bucket]?.push({ id: device.deviceId, label: device.label });
  }
  const key = JSON.stringify(devices);
  if (key !== lastDevices) {
    lastDevices = key;
    send({ t: "devices", devices });
    // A microphone plugged in after joining without one: pick it up.
    if (!mic && !closed && session && devices.inputs.length && micAcquiring === null) void acquireMic();
  }
  if (prefs.input && !devices.inputs.some((d) => d.id === prefs.input) && mic) log("warn", "the chosen microphone is gone");
};

const applyPrefs = (next: CallPagePrefs) => {
  prefs = next;
  applyMicEnabled();
  audio?.setPrefs(prefs);
  if (connect && (mic || micAcquiring) && `${prefs.input ?? ""}|${prefs.voiceProcessing}` !== micSetting) void acquireMic();
  if (cameraWanted && camera && (prefs.camera ?? "") !== cameraSetting) void startCamera();
  stage.render();
};

let levelTick = 0;
let lastLevels = "";
let lastLevelsAt = 0;
const tickLevels = () => {
  if (!audio || !connect) return;
  const { level, speaking } = audio.sample(connect.me, micLive() && !!mic);
  stage.setSpeaking(speaking);
  if (++levelTick % 2) return;
  const me = Math.round(level * 50) / 50;
  const list = [...speaking].sort();
  const key = `${me}|${list.join(",")}`;
  const now = performance.now();
  if (key === lastLevels && now - lastLevelsAt < 1_000) return;
  lastLevels = key;
  lastLevelsAt = now;
  send({ t: "levels", me, speaking: list });
};

const teardown = () => {
  closed = true;
  dropSession();
  if (levelTimer) clearInterval(levelTimer);
  levelTimer = null;
  mic?.stop();
  camera?.stop();
  screen?.video.stop();
  screen?.audio?.stop();
  mic = camera = null;
  screen = null;
  cameraWanted = screenWanted = false;
  audio?.close();
  audio = null;
  stage.close();
  setConnection("closed");
};

const receive = (message: ToCallPage) => {
  switch (message.t) {
    case "connect":
      closed = false;
      startSession(message);
      stage.render();
      return;
    case "people":
      people = message.people;
      return refresh();
    case "prefs":
      return applyPrefs(message.prefs);
    case "layout":
      layout = message.layout;
      return refresh();
    case "camera":
      if (message.on) void startCamera();
      else stopCamera();
      return;
    case "screen":
      if (message.on) void startScreen();
      else stopScreen();
      return;
    case "signalRet": {
      const waiter = signals.get(message.id);
      if (!waiter) return;
      signals.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.ok) waiter.resolve(message.value ?? {});
      else waiter.reject(new Error(message.error ?? "signal failed"));
      return;
    }
    case "close":
      return teardown();
  }
};

window.addEventListener("message", (event) => {
  const message = event.data as ToCallPage | undefined;
  if (message && typeof message === "object" && "t" in message) receive(message);
});

let resizeTimer: ReturnType<typeof setTimeout> | null = null;
window.addEventListener("resize", () => {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(refresh, 150);
});
window.addEventListener("pointerdown", () => void audio?.resume(), { capture: true });
navigator.mediaDevices?.addEventListener?.("devicechange", () => void refreshDevices());
window.addEventListener("error", (event) => log("error", String(event.message)));
window.addEventListener("unhandledrejection", (event) => log("error", errorText(event.reason)));

send({
  t: "hello",
  caps: {
    rtc: typeof RTCPeerConnection !== "undefined",
    displayMedia: typeof navigator.mediaDevices?.getDisplayMedia === "function",
    setSinkId: typeof AudioContext !== "undefined" && canSetSink(),
    userAgent: navigator.userAgent,
  },
});
void refreshDevices();