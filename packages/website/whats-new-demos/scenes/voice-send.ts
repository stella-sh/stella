// #70: a dictation you send before its words are in shows in the chat at once, already the size its
// message will have, filled with a dithered waveform and "Transcribing…". When the words land they
// take the field's place in the same bubble, so nothing resizes or jumps.
import { voiceDitherPath } from "../../../contracts/voice-dither";
import { dictationWaveformBarCount, dictationWaveformBarLook, DICTATION_WAVEFORM_BAR_MS, DICTATION_WAVEFORM_BAR_WIDTH, DICTATION_WAVEFORM_STRIDE } from "../../../contracts/dictation-waveform";
import { at, CHAT, chatBubble, composer, COMPOSER, demo, div, font, icon, press, springSamples, text, ticker, v, type Bubble } from "../kit";

const WIN = { w: 640, h: 750 };
/** The composer while dictating (Composer.tsx): field 36, its + row 40 and the dictation bar 54, 8 apart, inside a 1pt glass edge. */
const EXPANDED_H = 1 + 36 + 8 + 40 + 8 + 54 + 1;
const EXPANDED_RADIUS = 20;
/** CHAT_GLIDE: the composer shell and the timeline above it resize on Rune's growth spring (0.32 s, no bounce). */
const GLIDE = springSamples(320, 0);
const glideFrames = (from: number, to: number, prop: (n: number) => Keyframe) => GLIDE.offsets.map((offset, i) => ({ offset, ...prop(from + (to - from) * GLIDE.values[i]!) }));
/** The dither field: 3pt blocks at half the bubble text's colour, stepped 20 times a second (VoiceSendBubble.tsx). */
const CELL = 3;
const FPS = 20;
const WAVE_OUT_MS = 110;
const TEXT_IN_MS = 200;

const SPOKEN = "Slow, please. Long lunches, a day trip to Sintra, and somewhere with a view for dinner on Saturday.";

/** A spoken sentence as the recorder hears it: words of a few syllables, short pauses between. */
function speechLevel(bar: number) {
  const hash = (n: number) => {
    const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
    return x - Math.floor(x);
  };
  const cycle = 9;
  const pos = ((bar % cycle) + cycle) % cycle;
  const word = Math.floor(bar / cycle);
  if (pos >= 6 + Math.floor(hash(word) * 2)) return 0;
  const syllable = Math.sin(((pos + 0.5) / 6.5) * Math.PI);
  return Math.min(1, 0.22 + 0.62 * syllable * (0.65 + 0.35 * hash(bar)) + 0.12 * hash(word + 50));
}

demo({
  world: WIN,
  camera: { x: 0, y: 350, w: 640, h: 400 },
  focus: { y: 545 },
  build(scene) {
    const { root } = scene;
    const c = composer(root);
    const plus = c.pill.firstElementChild as HTMLElement;
    const shell = { x: c.box.x, w: c.box.w, bottom: c.box.y + c.box.h };

    // The chat, laid out where it rests once the voice message is in: the message just above the
    // message box, the conversation above it.
    const voiceProbe = chatBubble(root, "user", SPOKEN, 0, 560);
    const vh = voiceProbe.h;
    const voiceW = voiceProbe.el.offsetWidth;
    voiceProbe.el.remove();
    const voiceY = c.box.y - 24 - vh;
    const answer = chatBubble(root, "assistant", "Happy to. Do you want it packed with sights, or slow, with long lunches?", 0, 470);
    answer.el.style.top = `${voiceY - 14 - answer.h}px`;
    const ask = chatBubble(root, "user", "Plan a weekend in Lisbon for the two of us in March", 0, 440);
    ask.el.style.top = `${voiceY - 14 - answer.h - 14 - ask.h}px`;
    const above: Bubble[] = [ask, answer];

    // While dictating, the conversation sits above the taller message box. Once sent, the box is a
    // pill again and the new message takes its place at the end: the chat glides by the difference.
    const lift = EXPANDED_H - COMPOSER.h - (vh + 14);
    for (const b of above) b.el.style.translate = `0 ${-lift}px`;

    // The voice message: the bubble at its message's size, the field and its label over the text it
    // will hold (laid out but not drawn until the words are in).
    const voice = div({
      ...at(0, voiceY),
      right: `${scene.win.w - CHAT.x - CHAT.w}px`,
      left: "auto",
      width: voiceW,
      height: vh,
      boxSizing: "border-box",
      padding: "7.5px 14px",
      borderRadius: vh > 38 ? 20 : 19,
      background: v("user"),
      color: v("user-text"),
      ...font(15, 400, 23),
      opacity: "0",
      zIndex: "7",
    });
    const words = div({ opacity: "0" });
    words.textContent = SPOKEN;
    const fieldW = voiceW - 28;
    const fieldH = vh - 15;
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("width", String(fieldW));
    svg.setAttribute("height", String(fieldH));
    svg.setAttribute("viewBox", `0 0 ${fieldW} ${fieldH}`);
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("fill", "currentColor");
    path.setAttribute("opacity", "0.5");
    svg.append(path);
    const label = text("Transcribing…", { ...font(12, 500, 16), opacity: "0.88" });
    const field = div({ ...at(14, 7.5, fieldW, fieldH), display: "grid", placeItems: "center" }, div({ position: "absolute", inset: "0" }, svg), label);
    voice.append(words, field);
    root.append(voice);
    const labelW = label.offsetWidth;
    const clear = labelW + 20 <= fieldW ? { x: (fieldW - labelW) / 2, y: (fieldH - 16) / 2, w: labelW, h: 16 } : null;
    if (!clear) label.style.visibility = "hidden";

    // The message box while dictating: the field and its + above, then the recording bar under a
    // rule: the live waveform, the time, and cancel, stop-and-transcribe, and send.
    const top = shell.bottom - EXPANDED_H;
    Object.assign(c.pill.style, { top: `${top}px`, height: `${EXPANDED_H}px`, borderRadius: `${EXPANDED_RADIUS}px` });
    const fieldPos = { x: 1 + 16, y: 1 + 10 };
    const plusPos = { x: 1 + 8, y: 1 + 36 + 8 + 2 };
    c.input.style.translate = `${fieldPos.x - 53}px ${fieldPos.y - 12}px`;
    plus.style.translate = `${plusPos.x - 9}px ${plusPos.y - 7}px`;
    for (const el of [c.mic, c.send]) el.style.opacity = "0";

    const control = (child: Node) => div({ width: 32, height: 32, borderRadius: 16, flex: "none", display: "flex", alignItems: "center", justifyContent: "center", background: `color-mix(in oklab, ${v("text-base")} 7%, transparent)`, position: "relative" }, child);
    const send = control(icon("ArrowUp", 16, v("text-strong"), 2.5));
    const wave = `color-mix(in oklab, ${v("text-base")} 70%, transparent)`;
    const time = text("0:04", { ...font(12), fontFeatureSettings: "'tnum' 1", color: wave, padding: "0 4px", flex: "none" });
    const barsBox = div({ position: "relative", flex: "1 1 0", minWidth: "0", height: 32, overflow: "hidden" });
    const recording = div(
      { ...at(1, 1 + 36 + 8 + 40 + 8), right: "1px", height: 54, boxSizing: "border-box", borderTop: `1px solid color-mix(in oklab, ${v("border")} 50%, transparent)`, padding: "8px 12px 9px", display: "flex", alignItems: "center", gap: 8 },
      barsBox,
      time,
      control(icon("X", 16, `color-mix(in oklab, ${v("text-base")} 75%, transparent)`)),
      control(icon("Check", 18, v("text-strong"))),
      send,
    );
    c.pill.append(recording);

    // The waveform: 3pt capsules every 6pt, a new one each 70 ms, older ones shrinking and fading
    // toward the left edge (dictation-waveform.ts, drawn as DictationRecordingBar draws it).
    const barsW = barsBox.offsetWidth;
    const dpr = Math.max(2, Math.ceil(window.devicePixelRatio || 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(barsW * dpr);
    canvas.height = 32 * dpr;
    Object.assign(canvas.style, { width: `${barsW}px`, height: "32px", display: "block" });
    barsBox.append(canvas);
    const ink = canvas.getContext("2d")!;
    const waveColor = getComputedStyle(time).color;

    // The recording is a few seconds in when the demo starts.
    const startedMs = 4300;
    const drawWave = (ms: number) => {
      const recorded = startedMs + ms;
      const head = Math.floor(recorded / DICTATION_WAVEFORM_BAR_MS);
      const progress = (recorded % DICTATION_WAVEFORM_BAR_MS) / DICTATION_WAVEFORM_BAR_MS;
      const w = DICTATION_WAVEFORM_BAR_WIDTH;
      ink.setTransform(dpr, 0, 0, dpr, 0, 0);
      ink.clearRect(0, 0, barsW, 32);
      ink.fillStyle = waveColor;
      for (let age = 0; age < dictationWaveformBarCount(barsW); age++) {
        const offset = (age + progress) * DICTATION_WAVEFORM_STRIDE;
        const x = barsW - offset - w;
        if (x + w <= 0) break;
        const look = dictationWaveformBarLook(speechLevel(head - age), offset, barsW, 32 * 0.94);
        ink.globalAlpha = look.opacity;
        ink.beginPath();
        ink.roundRect(x, (32 - look.height) / 2, w, look.height, w / 2);
        ink.fill();
      }
      ink.globalAlpha = 1;
      time.textContent = `0:${String(Math.floor(recorded / 1000)).padStart(2, "0")}`;
    };
    const drawField = (ms: number) => {
      const t = Math.round((ms / 1000) * FPS) / FPS;
      path.setAttribute("d", voiceDitherPath(fieldW, fieldH, t, CELL, clear));
    };
    // Drawn now, so the first frame (and the loop's incoming run) already shows the recording.
    drawWave(0);
    return { c, plus, above, voice, words, field, send, recording, shell, fieldPos, plusPos, drawWave, drawField };
  },
  async play({ clock }, r) {
    ticker(clock, 2300, r.drawWave);
    r.drawField(0);
    await clock.wait(1900);

    // Send: the recording stops and the message goes as it is, while it's being transcribed.
    press(clock, r.send);
    await clock.wait(130);
    r.recording.style.display = "none";
    clock.animate(r.c.pill, glideFrames(EXPANDED_H, COMPOSER.h, (h) => ({ top: `${r.shell.bottom - h}px`, height: `${h}px`, borderRadius: `${Math.min(COMPOSER.h / 2, EXPANDED_RADIUS + ((COMPOSER.h / 2 - EXPANDED_RADIUS) * (EXPANDED_H - h)) / (EXPANDED_H - COMPOSER.h))}px` })), { duration: GLIDE.total });
    clock.animate(r.c.input, glideFrames(1, 0, (p) => ({ translate: `${(r.fieldPos.x - 53) * p}px ${(r.fieldPos.y - 12) * p}px` })), { duration: GLIDE.total });
    clock.animate(r.plus, glideFrames(1, 0, (p) => ({ translate: `${(r.plusPos.x - 9) * p}px ${(r.plusPos.y - 7) * p}px` })), { duration: GLIDE.total });
    clock.animate(r.c.mic, [{ opacity: 0 }, { opacity: 1 }], { duration: 200, delay: 80, easing: "ease-out" });
    clock.animate(r.c.send, [{ opacity: 0 }, { opacity: 0.55 }], { duration: 200, delay: 80, easing: "ease-out" });
    for (const b of r.above) {
      const lift = -parseFloat(b.el.style.translate.split(" ")[1] ?? "0");
      clock.animate(b.el, glideFrames(lift, 0, (n) => ({ translate: `0 ${-n}px` })), { duration: GLIDE.total });
    }
    // The voice message is in the chat at once, at the size its words will take (VoiceSendBubble:
    // no entrance of its own, so nothing grows or reflows when they arrive).
    // It's the list's newest row, so it settles with the rows above as the message box shrinks.
    r.voice.style.opacity = "1";
    const listLift = -parseFloat(r.above[0]?.el.style.translate.split(" ")[1] ?? "0");
    clock.animate(r.voice, glideFrames(listLift, 0, (n) => ({ translate: `0 ${-n}px` })), { duration: GLIDE.total });
    ticker(clock, 1700, r.drawField, 400);
    // Held still, the demo shows the message while its words are on their way.
    if (clock.reduced) return;
    await clock.wait(1600);

    // The words are in: the field fades out where it is, then the text fades in. Same bubble.
    clock.animate(r.field, [{ opacity: 1 }, { opacity: 0 }], { duration: WAVE_OUT_MS, easing: "linear" });
    await clock.wait(WAVE_OUT_MS);
    clock.animate(r.words, [{ opacity: 0 }, { opacity: 1 }], { duration: TEXT_IN_MS, easing: "ease-out" });
    await clock.wait(TEXT_IN_MS + 300);
  },
});
